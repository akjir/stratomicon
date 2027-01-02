// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Central authoritative write pipeline ([`MutationCoordinator`]) governing every vault content
//! mutation inside `stratomicon-core`.
//!
//! Every structured `.nom` write, deliberate raw `.nom` or raw-text edit, structural file/folder
//! operation, and external file reconciliation executes through the fixed five-stage sequence in
//! [`MutationCoordinator::run_five_stage_pipeline`]:
//!
//! 1. **Prepare & Validate** (read-only over `FileStore`, `IndexService`, and `CompiledRegistry`).
//! 2. **Revision Check** (`OptimisticRevisionGuard` enforcing `expected_revision` / `MustNotExist`
//!    per [`MutationKind`]).
//! 3. **Persist (`FileStore`)** (pre-Stage-3 recovery-ledger bracket + pre-commit SHA-256
//!    verification + atomic disk write/rename/delete authoritative commit point; no-op for external
//!    reconciliation).
//! 4. **Index Update (`IndexService`)** (`SQLite` synchronization preserving the Stage 3 commit
//!    point on failure by keeping affected paths in the durable recovery ledger and transitioning
//!    `IndexHealthStatus` to `Dirty` or `Degraded`).
//! 5. **Event & Log Publication (`EventBus` / `LogStore`)** (always runs after Stage 3 commits,
//!    emitting both the regular domain event and `CoreEvent::IndexHealthChanged` when health changes).

use std::time::Instant;

use stratomicon_library::NomUtcTimestamp;
use stratomicon_ruleset::CompiledRegistry;

use crate::error::CoreError;
use crate::events::{CoreEvent, EventBus};
use crate::history::{HistoryCaptureInput, HistoryRetentionPolicy, HistoryStore};
use crate::index_health::IndexHealthSnapshot;
use crate::logging::{format_duration_ms, LogLevel, LogSource, LogStore, LogSubsystem};
use crate::services::telemetry::EventLogSink;
use crate::storage::files::FileStore;
use crate::storage::index::{is_structural_sqlite_error, IndexService, PendingCommitToken};
use crate::storage::vault::OpenVault;

use super::types::{
    IndexHealthObserver, MutationKind, MutationOrigin, OptimisticRevisionGuard, PersistedStage,
    PreparedStage, RevisionCheck, RevisionGuard, Stage4Outcome, VaultIndexHealthObserver,
    WithIndexStatus,
};

/// Single authoritative write coordinator for all vault file, entity, folder, and reconciliation
/// mutations inside `stratomicon-core`.
pub(crate) struct MutationCoordinator<
    'a,
    R: RevisionGuard = OptimisticRevisionGuard,
    H: IndexHealthObserver = VaultIndexHealthObserver,
> {
    events: &'a mut EventBus,
    files: &'a FileStore,
    history: &'a mut HistoryStore,
    history_policy: HistoryRetentionPolicy,
    index: &'a mut IndexService,
    index_observer: H,
    logger: &'a mut LogStore,
    now_utc: NomUtcTimestamp,
    origin: MutationOrigin,
    revision_guard: R,
    rulesets: &'a CompiledRegistry,
    vault_epoch: u64,
}

impl<'a> MutationCoordinator<'a, OptimisticRevisionGuard, VaultIndexHealthObserver> {
    /// Creates a coordinator backed by the strict [`OptimisticRevisionGuard`] and productive
    /// [`VaultIndexHealthObserver`] recovery-ledger tracker.
    #[must_use]
    pub(crate) fn new(
        open_vault: &'a mut OpenVault,
        rulesets: &'a CompiledRegistry,
        events: &'a mut EventBus,
        logger: &'a mut LogStore,
        vault_epoch: u64,
        origin: MutationOrigin,
    ) -> Self {
        let (files, index, history) = open_vault.parts_mut();
        Self {
            events,
            files,
            history,
            history_policy: HistoryRetentionPolicy::default(),
            index,
            index_observer: VaultIndexHealthObserver,
            logger,
            now_utc: NomUtcTimestamp::now(),
            origin,
            revision_guard: OptimisticRevisionGuard,
            rulesets,
            vault_epoch,
        }
    }

    /// Attaches the active vault's resolved [`HistoryRetentionPolicy`] to this coordinator.
    #[must_use]
    pub(crate) fn with_history_policy(mut self, policy: HistoryRetentionPolicy) -> Self {
        self.history_policy = policy;
        self
    }

    /// Sets the explicit UTC timestamp used for `NOM Sync 1.0.0` mutation stamps and history.
    #[must_use]
    pub(crate) const fn with_now_utc(mut self, now_utc: NomUtcTimestamp) -> Self {
        self.now_utc = now_utc;
        self
    }

    /// Installs explicit Stage 2 [`RevisionGuard`] and Stage 3/4 [`IndexHealthObserver`] hooks.
    #[cfg(test)]
    #[must_use]
    pub(crate) fn with_hooks<R: RevisionGuard, H: IndexHealthObserver>(
        self,
        revision_guard: R,
        index_observer: H,
    ) -> MutationCoordinator<'a, R, H> {
        MutationCoordinator {
            events: self.events,
            files: self.files,
            history: self.history,
            history_policy: self.history_policy,
            index: self.index,
            index_observer,
            logger: self.logger,
            now_utc: self.now_utc,
            origin: self.origin,
            revision_guard,
            rulesets: self.rulesets,
            vault_epoch: self.vault_epoch,
        }
    }
}

impl<'a, R: RevisionGuard, H: IndexHealthObserver> MutationCoordinator<'a, R, H> {
    /// Borrows the encapsulated [`FileStore`] for read-only routing and identity checks prior to dispatch.
    #[must_use]
    pub(super) const fn files(&self) -> &FileStore {
        self.files
    }

    /// Borrows the encapsulated [`HistoryStore`] for read-only snapshot lookup before restore.
    #[must_use]
    pub(super) const fn history(&self) -> &HistoryStore {
        self.history
    }

    /// Borrows the active [`HistoryRetentionPolicy`] configured for this coordinator.
    #[must_use]
    pub(super) const fn history_policy(&self) -> &HistoryRetentionPolicy {
        &self.history_policy
    }

    /// Borrows the read-only [`IndexService`] for routing lookups prior to pipeline dispatch.
    #[must_use]
    pub(super) const fn index(&self) -> &IndexService {
        self.index
    }

    /// Returns the UTC timestamp injected into this coordinator for `NOM Sync 1.0.0` mutations.
    #[must_use]
    pub(super) const fn now_utc(&self) -> NomUtcTimestamp {
        self.now_utc
    }

    /// Returns the classified [`MutationOrigin`] tagging this coordinator instance.
    #[must_use]
    pub(super) const fn origin(&self) -> MutationOrigin {
        self.origin
    }

    /// Borrows the compiled [`CompiledRegistry`] active for this coordinator.
    #[must_use]
    pub(super) const fn rulesets(&self) -> &'a CompiledRegistry {
        self.rulesets
    }

    /// Executes Stages 1 and 2 only (Prepare/Validate -> Revision Check) without invoking Stage 3
    /// (`FileStore` writes), Stage 4 (`IndexService` updates), recovery ledger markers, or Stage 5
    /// (`EventBus` / `LogStore`). Used for `dry_run` preview operations.
    pub(super) fn run_dry_run_stages_one_and_two<Prepared, Output, PrepareFn, FinalizeFn>(
        &self,
        kind: MutationKind,
        revision_check: &RevisionCheck,
        prepare: PrepareFn,
        finalize: FinalizeFn,
    ) -> Result<Output, CoreError>
    where
        PrepareFn: FnOnce(
            &FileStore,
            &IndexService,
            &CompiledRegistry,
        ) -> Result<PreparedStage<Prepared>, CoreError>,
        FinalizeFn: FnOnce(&IndexService, &CompiledRegistry, Prepared) -> Result<Output, CoreError>,
    {
        // Stage 1: Prepare & Validate (read-only; zero disk, index, or event side effects).
        let prepared = prepare(self.files, self.index, self.rulesets)?;

        // Stage 2: Revision Check (strict optimistic-concurrency verification).
        self.revision_guard.verify(
            kind,
            self.origin,
            &prepared.target_path,
            revision_check,
            &prepared.observed_revision,
        )?;

        finalize(self.index, self.rulesets, prepared.payload)
    }

    /// Executes one mutation through the fixed five-stage pipeline:
    /// Prepare/Validate -> Revision Check -> `FileStore` Persist (Commit Point) -> `IndexService` Update -> `EventBus` Publish.
    ///
    /// Borrow constraints enforce stage isolation at compile time: Stage 1 receives only shared
    /// `&IndexService`, Stage 2 verifies `revision_check` via [`RevisionGuard`], pre-Stage-3
    /// brackets affected paths in the durable recovery ledger, Stage 3 receives only `&FileStore`
    /// (aborting cleanly if it fails), Stage 4 updates `SQLite` without rolling back or masking a
    /// committed Stage 3 disk write, and Stage 5 publishes regular domain events plus
    /// [`CoreEvent::IndexHealthChanged`] whenever observable index health transitions.
    pub(super) fn run_five_stage_pipeline<
        Prepared,
        Persisted,
        Output,
        PrepareFn,
        PersistFn,
        IndexFn,
        PublishFn,
    >(
        &mut self,
        kind: MutationKind,
        revision_check: &RevisionCheck,
        prepare: PrepareFn,
        persist: PersistFn,
        update_index: IndexFn,
        publish: PublishFn,
    ) -> Result<Output, CoreError>
    where
        Output: WithIndexStatus,
        PrepareFn: FnOnce(
            &FileStore,
            &IndexService,
            &CompiledRegistry,
        ) -> Result<PreparedStage<Prepared>, CoreError>,
        PersistFn: FnOnce(&FileStore, Prepared) -> Result<PersistedStage<Persisted>, CoreError>,
        IndexFn: FnOnce(
            &FileStore,
            &mut IndexService,
            &CompiledRegistry,
            Persisted,
        ) -> Stage4Outcome<Output>,
        PublishFn: FnOnce(&mut EventLogSink<'_>, &Output),
    {
        let trace_pipeline_start = self
            .logger
            .filter_gate()
            .allows_core(LogLevel::Trace)
            .then(Instant::now);

        // Stage 1: Prepare & Validate (read-only; zero disk, index, or event side effects).
        let prepared = match prepare(self.files, self.index, self.rulesets) {
            Ok(prepared) => prepared,
            Err(stage1_error) => {
                let mut sink = EventLogSink::new(
                    self.events,
                    self.logger,
                    self.vault_epoch,
                    self.origin.event_source(),
                );
                log_mutation_stage_failure(
                    &mut sink,
                    &MutationStageFailure {
                        error: &stage1_error,
                        event_name: "mutation.rejected",
                        kind,
                        level: LogLevel::Warn,
                        origin: self.origin,
                        stage: "prepare",
                        target_path: None,
                    },
                );
                return Err(stage1_error);
            }
        };

        let trace_after_prepare = trace_pipeline_start.map(|_| Instant::now());

        // Stage 2: Revision Check (strict optimistic-concurrency verification before disk writes).
        if let Err(stage2_error) = self.revision_guard.verify(
            kind,
            self.origin,
            &prepared.target_path,
            revision_check,
            &prepared.observed_revision,
        ) {
            let event_name = if matches!(stage2_error, CoreError::RevisionConflict { .. }) {
                "mutation.occ_conflict"
            } else {
                "mutation.rejected"
            };
            let mut sink = EventLogSink::new(
                self.events,
                self.logger,
                self.vault_epoch,
                self.origin.event_source(),
            );
            log_mutation_stage_failure(
                &mut sink,
                &MutationStageFailure {
                    error: &stage2_error,
                    event_name,
                    kind,
                    level: LogLevel::Warn,
                    origin: self.origin,
                    stage: "revision_check",
                    target_path: Some(&prepared.target_path),
                },
            );
            return Err(stage2_error);
        }

        let trace_after_revision = trace_pipeline_start.map(|_| Instant::now());

        // Crash-safe pre-Stage-3 bracket: durably mark affected paths before disk commit.
        let pending_token =
            if kind != MutationKind::ExternalReconciliation && !prepared.dirty_scope.is_empty() {
                self.index_observer.on_before_disk_commit(
                    self.index.health_tracker_mut(),
                    kind,
                    &prepared.dirty_scope,
                )
            } else {
                PendingCommitToken::default()
            };

        // Stage 3: Persist via FileStore (authoritative commit point).
        let (committed_to_disk, persisted_payload, resulting_revision) =
            match persist(self.files, prepared.payload) {
                Ok(PersistedStage::Completed {
                    committed_to_disk,
                    payload,
                    resulting_revision,
                }) => (committed_to_disk, payload, resulting_revision),
                Ok(PersistedStage::AbortedWithDirtyLeftovers(stage3_error)) => {
                    let changed = self.index_observer.on_index_update_failed(
                        self.index.health_tracker_mut(),
                        kind,
                        &prepared.target_path,
                        pending_token,
                        &stage3_error,
                    );
                    self.index.sync_read_pool_state();
                    let mut sink = EventLogSink::new(
                        self.events,
                        self.logger,
                        self.vault_epoch,
                        self.origin.event_source(),
                    );
                    log_mutation_stage_failure(
                        &mut sink,
                        &MutationStageFailure {
                            error: &stage3_error,
                            event_name: "mutation.persist_failed",
                            kind,
                            level: LogLevel::Error,
                            origin: self.origin,
                            stage: "persist",
                            target_path: Some(&prepared.target_path),
                        },
                    );
                    if let Some(health) = changed {
                        sink.emit(CoreEvent::IndexHealthChanged { health });
                    }
                    return Err(stage3_error);
                }
                Err(stage3_error) => {
                    self.index_observer
                        .on_disk_commit_aborted(self.index.health_tracker_mut(), pending_token);
                    let mut sink = EventLogSink::new(
                        self.events,
                        self.logger,
                        self.vault_epoch,
                        self.origin.event_source(),
                    );
                    log_mutation_stage_failure(
                        &mut sink,
                        &MutationStageFailure {
                            error: &stage3_error,
                            event_name: "mutation.persist_failed",
                            kind,
                            level: LogLevel::Error,
                            origin: self.origin,
                            stage: "persist",
                            target_path: Some(&prepared.target_path),
                        },
                    );
                    return Err(stage3_error);
                }
            };
        if committed_to_disk {
            self.index_observer
                .on_disk_committed(kind, &prepared.target_path);
        }
        let trace_after_persist = trace_pipeline_start.map(|_| Instant::now());

        // Post-Stage-3 local version history capture (strictly fault-isolated from disk commit).
        let (captured_history_entry_id, history_capture_error) = if committed_to_disk {
            if let Some(capture) = prepared.history_capture {
                let capture_input = HistoryCaptureInput {
                    bytes: capture.bytes,
                    change_group_id: capture.change_group_id,
                    entity_id: capture.entity_id,
                    operation: capture.operation,
                    origin: self.origin.history_origin(),
                    path: capture.path,
                    previous_revision: capture.previous_revision,
                    resulting_revision,
                };
                match self.history.record_snapshot_at(
                    capture_input,
                    &self.history_policy,
                    self.now_utc,
                ) {
                    Ok(Some(meta)) => (Some(meta.entry_id), None),
                    Ok(None) => (None, None),
                    Err(error) => (None, Some(error)),
                }
            } else {
                (None, None)
            }
        } else {
            (None, None)
        };

        let trace_after_history = trace_pipeline_start.map(|_| Instant::now());

        // Stage 4: Update SQLite via IndexService (never masks a committed Stage 3 disk write).
        let (mut output, health_change, stage4_error) =
            match update_index(self.files, self.index, self.rulesets, persisted_payload) {
                Stage4Outcome::Synced(output) => {
                    let changed = if kind == MutationKind::ExternalReconciliation {
                        let heal_scope = prepared
                            .heal_scope
                            .as_ref()
                            .unwrap_or(&prepared.dirty_scope);
                        self.index_observer.on_external_reconcile_synced(
                            self.index.health_tracker_mut(),
                            &prepared.target_path,
                            heal_scope,
                        )
                    } else {
                        self.index_observer.on_index_updated(
                            self.index.health_tracker_mut(),
                            kind,
                            &prepared.target_path,
                            pending_token,
                        )
                    };
                    self.index.sync_read_pool_state();
                    (output, changed, None)
                }
                Stage4Outcome::CommittedWithIndexError { error, output } => {
                    let affects_index =
                        !pending_token.is_empty() || is_structural_sqlite_error(&error);
                    let changed = if affects_index {
                        self.index_observer.on_index_update_failed(
                            self.index.health_tracker_mut(),
                            kind,
                            &prepared.target_path,
                            pending_token,
                            &error,
                        )
                    } else {
                        None
                    };
                    self.index.sync_read_pool_state();
                    let logged_error = affects_index.then_some(error);
                    (output, changed, logged_error)
                }
                Stage4Outcome::Failed(error) => {
                    let token = if pending_token.is_empty() && !prepared.dirty_scope.is_empty() {
                        self.index_observer.on_before_disk_commit(
                            self.index.health_tracker_mut(),
                            kind,
                            &prepared.dirty_scope,
                        )
                    } else {
                        pending_token
                    };
                    let affects_index = !token.is_empty() || is_structural_sqlite_error(&error);
                    if affects_index {
                        let changed = self.index_observer.on_index_update_failed(
                            self.index.health_tracker_mut(),
                            kind,
                            &prepared.target_path,
                            token,
                            &error,
                        );
                        self.index.sync_read_pool_state();
                        let snapshot = changed
                            .clone()
                            .unwrap_or_else(|| self.index.health_snapshot());
                        let mut sink = EventLogSink::new(
                            self.events,
                            self.logger,
                            self.vault_epoch,
                            self.origin.event_source(),
                        );
                        log_stage4_index_failure(
                            &mut sink,
                            &prepared.target_path,
                            kind,
                            &error,
                            &snapshot,
                        );
                        if let Some(health) = changed {
                            sink.emit(CoreEvent::IndexHealthChanged { health });
                        }
                    }
                    return Err(error);
                }
            };

        let trace_after_index = trace_pipeline_start.map(|_| Instant::now());
        output.set_history_entry_id(captured_history_entry_id);
        output.set_index_status(self.index.health_status());

        // Stage 5: Publish structured logs, domain events, and any index-health transition.
        let mut sink = EventLogSink::new(
            self.events,
            self.logger,
            self.vault_epoch,
            self.origin.event_source(),
        );
        if let (
            Some(started),
            Some(after_prepare),
            Some(after_revision),
            Some(after_persist),
            Some(after_history),
            Some(after_index),
        ) = (
            trace_pipeline_start,
            trace_after_prepare,
            trace_after_revision,
            trace_after_persist,
            trace_after_history,
            trace_after_index,
        ) {
            let prepare_us =
                u64::try_from(after_prepare.saturating_duration_since(started).as_micros())
                    .unwrap_or(u64::MAX);
            let revision_check_us = u64::try_from(
                after_revision
                    .saturating_duration_since(after_prepare)
                    .as_micros(),
            )
            .unwrap_or(u64::MAX);
            let persist_us = u64::try_from(
                after_persist
                    .saturating_duration_since(after_revision)
                    .as_micros(),
            )
            .unwrap_or(u64::MAX);
            let history_us = u64::try_from(
                after_history
                    .saturating_duration_since(after_persist)
                    .as_micros(),
            )
            .unwrap_or(u64::MAX);
            let index_us = u64::try_from(
                after_index
                    .saturating_duration_since(after_history)
                    .as_micros(),
            )
            .unwrap_or(u64::MAX);
            let total_us =
                u64::try_from(after_index.saturating_duration_since(started).as_micros())
                    .unwrap_or(u64::MAX);
            sink.record_log_lazy(
                LogLevel::Trace,
                &LogSource::CoreSubsystem(LogSubsystem::Core),
                "mutation.pipeline",
                None,
                |fields| {
                    fields.insert(
                        "committed_to_disk".to_owned(),
                        committed_to_disk.to_string(),
                    );
                    fields.insert("duration_ms".to_owned(), format_duration_ms(total_us));
                    fields.insert("duration_us".to_owned(), total_us.to_string());
                    fields.insert("history_us".to_owned(), history_us.to_string());
                    fields.insert("index_us".to_owned(), index_us.to_string());
                    fields.insert("kind".to_owned(), kind.as_str().to_owned());
                    fields.insert("origin".to_owned(), self.origin.as_str().to_owned());
                    fields.insert("persist_us".to_owned(), persist_us.to_string());
                    fields.insert("prepare_us".to_owned(), prepare_us.to_string());
                    fields.insert(
                        "revision_check_us".to_owned(),
                        revision_check_us.to_string(),
                    );
                },
            );
        }
        if let Some(error) = history_capture_error.as_ref() {
            log_history_capture_failure(&mut sink, &prepared.target_path, error);
        }
        if let Some(error) = stage4_error.as_ref() {
            let snapshot = self.index.health_snapshot();
            log_stage4_index_failure(&mut sink, &prepared.target_path, kind, error, &snapshot);
        }
        publish(&mut sink, &output);
        if let Some(health) = health_change {
            sink.emit(CoreEvent::IndexHealthChanged { health });
        }
        Ok(output)
    }
}

/// Logs a sanitized warning when local version history capture or pruning fails after Stage 3 commit.
fn log_history_capture_failure(sink: &mut EventLogSink<'_>, target_path: &str, error: &CoreError) {
    sink.record_log_lazy(
        LogLevel::Warn,
        &LogSource::CoreSubsystem(LogSubsystem::Core),
        "history.capture_failed",
        Some(error.public_message()),
        |fields| {
            fields.insert("target".to_owned(), target_path.to_owned());
            fields.insert("error_code".to_owned(), error.code().to_owned());
        },
    );
}

/// Borrowed context describing a Stage 1, Stage 2, or Stage 3 mutation pipeline failure.
struct MutationStageFailure<'a> {
    error: &'a CoreError,
    event_name: &'a str,
    kind: MutationKind,
    level: LogLevel,
    origin: MutationOrigin,
    stage: &'a str,
    target_path: Option<&'a str>,
}

/// Logs a sanitized warning or error when Stage 1, Stage 2, or Stage 3 aborts a mutation.
fn log_mutation_stage_failure(sink: &mut EventLogSink<'_>, failure: &MutationStageFailure<'_>) {
    sink.record_log_lazy(
        failure.level,
        &LogSource::CoreSubsystem(LogSubsystem::Core),
        failure.event_name,
        Some(failure.error.public_message()),
        |fields| {
            fields.insert("stage".to_owned(), failure.stage.to_owned());
            fields.insert("kind".to_owned(), failure.kind.as_str().to_owned());
            fields.insert("origin".to_owned(), failure.origin.as_str().to_owned());
            fields.insert("error_code".to_owned(), failure.error.code().to_owned());
            if let Some(target) = failure.target_path {
                fields.insert("target".to_owned(), target.to_owned());
            }
        },
    );
}

/// Logs a sanitized structured error entry when Stage 4 `SQLite` indexing fails after Stage 3 commit.
fn log_stage4_index_failure(
    sink: &mut EventLogSink<'_>,
    target_path: &str,
    kind: MutationKind,
    error: &CoreError,
    health: &IndexHealthSnapshot,
) {
    sink.record_log_lazy(
        LogLevel::Error,
        &LogSource::CoreSubsystem(LogSubsystem::Index),
        "index.stage4_update_failed",
        Some(error.public_message()),
        |fields| {
            fields.insert("target".to_owned(), target_path.to_owned());
            fields.insert("kind".to_owned(), kind.as_str().to_owned());
            fields.insert("error_code".to_owned(), error.code().to_owned());
            fields.insert("index_status".to_owned(), health.status.as_str().to_owned());
            fields.insert(
                "dirty_count".to_owned(),
                (health.dirty_paths.len() + health.dirty_prefixes.len()).to_string(),
            );
        },
    );
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;
    use std::fs;
    use std::path::PathBuf;
    use std::rc::Rc;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    use stratomicon_library::nom_base::{
        parse_nom_base_str, ArgumentToken, BlockMember, BlockNode, FieldNode,
    };
    use stratomicon_library::NomUtcTimestamp;
    use stratomicon_plugin::{PluginRegistry, PluginTrustPolicy};
    use stratomicon_ruleset::{compile, CompiledRegistry, RulesetInput, RulesetOrigin};

    use crate::error::CoreError;
    use crate::events::{
        CoreEvent, CoreEventEnvelope, EventBus, EventReplay, ExternalFileReconcileOutcome,
        MutationSource, VaultFileChangeKind,
    };
    use crate::history::{
        HistoryCaptureInput, HistoryOrigin, HistoryRestoreRequest, HistoryRetentionPolicy,
    };
    use crate::index_health::{
        DirtyLedgerScope, IndexHealthSnapshot, IndexHealthStatus, INDEX_RECOVERY_LEDGER_FILE_NAME,
    };
    use crate::logging::LogStore;
    use crate::nom::{CreateEntityRequest, RawNomSaveResult};
    use crate::revision::Revision;
    use crate::settings::NomFormatOptions;
    use crate::storage::files::FileStore;
    use crate::storage::index::{IndexHealthTracker, PendingCommitToken};
    use crate::storage::vault::OpenVault;

    use super::super::types::{
        IndexHealthObserver, MutationKind, MutationOrigin, ObservedRevision,
        OptimisticRevisionGuard, PersistedStage, PreparedStage, RevisionCheck, RevisionGuard,
        Stage4Outcome, VaultIndexHealthObserver,
    };
    use super::MutationCoordinator;

    const STRICT_RULESET_NOM: &str = r"NOM 1.0.0

ruleset 9mUtRs0001 2026-12-06T00:00:00Z {
    ruleset_spec 0.5.0
    version 0.1.0
    namespace core

    entity_rule ent-doc 2026-12-06T00:00:00Z {
        directive document
        blocks open
        field status {
            name status
            cardinality 1 1
            arg 1 {
                type enum
                values draft active
                default draft
            }
        }
    }
}
";

    static TEST_VAULT_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    fn unique_temp_vault(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let sequence = TEST_VAULT_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "stratomicon-mutation-unit-{label}-{}-{nanos}-{sequence}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).expect("temp vault dir");
        dir
    }

    fn strict_registry() -> CompiledRegistry {
        let file_node = parse_nom_base_str(STRICT_RULESET_NOM).expect("parse strict ruleset");
        compile(&[RulesetInput {
            file_node: &file_node,
            origin: RulesetOrigin::Core,
            verified_namespace: "core",
        }])
        .expect("compile strict ruleset")
    }

    fn events_since(bus: &EventBus, last_seq: u64) -> Result<Vec<CoreEventEnvelope>, &'static str> {
        match bus.events_since(last_seq) {
            EventReplay::Events(items) => Ok(items),
            EventReplay::ResyncRequired { reason, .. } => Err(reason),
        }
    }

    struct RecordingRevisionGuard {
        reject_with: Option<fn() -> CoreError>,
        trace: Rc<RefCell<Vec<String>>>,
    }

    impl RevisionGuard for RecordingRevisionGuard {
        fn verify(
            &self,
            kind: MutationKind,
            origin: MutationOrigin,
            target_path: &str,
            check: &RevisionCheck,
            observed: &ObservedRevision,
        ) -> Result<(), CoreError> {
            self.trace.borrow_mut().push(format!(
                "stage2:{kind:?}:{origin:?}:{}",
                observed.state_label()
            ));
            if let Some(make_error) = self.reject_with {
                return Err(make_error());
            }
            OptimisticRevisionGuard.verify(kind, origin, target_path, check, observed)
        }
    }

    struct ConcurrentDiskWriterGuard {
        external_content: String,
        target_disk_path: PathBuf,
    }

    impl RevisionGuard for ConcurrentDiskWriterGuard {
        fn verify(
            &self,
            kind: MutationKind,
            origin: MutationOrigin,
            target_path: &str,
            check: &RevisionCheck,
            observed: &ObservedRevision,
        ) -> Result<(), CoreError> {
            OptimisticRevisionGuard.verify(kind, origin, target_path, check, observed)?;
            fs::write(&self.target_disk_path, &self.external_content)
                .expect("simulate external writer between Stage 2 and Stage 3");
            Ok(())
        }
    }

    struct RecordingIndexObserver {
        trace: Rc<RefCell<Vec<String>>>,
    }

    impl IndexHealthObserver for RecordingIndexObserver {
        fn on_before_disk_commit(
            &mut self,
            tracker: &mut IndexHealthTracker,
            kind: MutationKind,
            scope: &DirtyLedgerScope,
        ) -> PendingCommitToken {
            VaultIndexHealthObserver.on_before_disk_commit(tracker, kind, scope)
        }

        fn on_disk_commit_aborted(
            &mut self,
            tracker: &mut IndexHealthTracker,
            token: PendingCommitToken,
        ) {
            VaultIndexHealthObserver.on_disk_commit_aborted(tracker, token);
        }

        fn on_disk_committed(&mut self, kind: MutationKind, target_path: &str) {
            self.trace
                .borrow_mut()
                .push(format!("stage3:disk_committed:{kind:?}:{target_path}"));
        }

        fn on_external_reconcile_synced(
            &mut self,
            tracker: &mut IndexHealthTracker,
            target_path: &str,
            scope: &DirtyLedgerScope,
        ) -> Option<IndexHealthSnapshot> {
            self.trace.borrow_mut().push(format!(
                "stage4:index_updated:ExternalReconciliation:{target_path}"
            ));
            VaultIndexHealthObserver.on_external_reconcile_synced(tracker, target_path, scope)
        }

        fn on_index_update_failed(
            &mut self,
            tracker: &mut IndexHealthTracker,
            kind: MutationKind,
            target_path: &str,
            token: PendingCommitToken,
            error: &CoreError,
        ) -> Option<IndexHealthSnapshot> {
            self.trace.borrow_mut().push(format!(
                "stage4:index_failed:{kind:?}:{target_path}:{}",
                error.code()
            ));
            VaultIndexHealthObserver.on_index_update_failed(
                tracker,
                kind,
                target_path,
                token,
                error,
            )
        }

        fn on_index_updated(
            &mut self,
            tracker: &mut IndexHealthTracker,
            kind: MutationKind,
            target_path: &str,
            token: PendingCommitToken,
        ) -> Option<IndexHealthSnapshot> {
            self.trace
                .borrow_mut()
                .push(format!("stage4:index_updated:{kind:?}:{target_path}"));
            VaultIndexHealthObserver.on_index_updated(tracker, kind, target_path, token)
        }
    }

    #[test]
    fn five_stage_pipeline_executes_in_strict_order_for_structured_create_and_save() {
        let vault_dir = unique_temp_vault("strict-order");
        let rulesets = CompiledRegistry::empty();
        let (mut open_vault, _) =
            OpenVault::open(vault_dir.to_str().expect("utf8"), &[], &rulesets).expect("open vault");
        let mut events = EventBus::new();
        let mut logger = LogStore::new();
        let trace = Rc::new(RefCell::new(Vec::new()));

        let created = {
            let mut coordinator = MutationCoordinator::new(
                &mut open_vault,
                &rulesets,
                &mut events,
                &mut logger,
                1,
                MutationOrigin::Mcp,
            )
            .with_hooks(
                RecordingRevisionGuard {
                    reject_with: None,
                    trace: Rc::clone(&trace),
                },
                RecordingIndexObserver {
                    trace: Rc::clone(&trace),
                },
            );
            coordinator
                .create_entity(
                    &CreateEntityRequest {
                        attributes: std::collections::BTreeMap::new(),
                        blocks: Vec::new(),
                        directive: "document".into(),
                        fields: Vec::new(),
                        relative_path: Some("notes/alpha.nom".into()),
                        title: "alpha".into(),
                    },
                    4,
                    30,
                )
                .expect("create entity")
        };

        assert_eq!(
            trace.borrow().as_slice(),
            &[
                "stage2:StructuredNom:Mcp:absent",
                "stage3:disk_committed:StructuredNom:notes/alpha.nom",
                "stage4:index_updated:StructuredNom:notes/alpha.nom",
            ]
        );
        assert_eq!(events.content_revision(), 1);
        let emitted = events_since(&events, 0).expect("replay events");
        assert_eq!(emitted.len(), 1);
        assert_eq!(emitted[0].source, MutationSource::Mcp);
        assert!(matches!(
            &emitted[0].event,
            CoreEvent::EntityCreated {
                relative_path,
                revision: Some(rev),
                ..
            } if relative_path == "notes/alpha.nom" && rev == &created.revision
        ));

        trace.borrow_mut().clear();
        let created_revision = Revision::parse(&created.revision).expect("created revision");
        let mut updated_file = created.file;
        updated_file.entity.blocks.push(BlockNode {
            attributes: std::collections::BTreeMap::new(),
            children: vec![BlockMember::Field(FieldNode {
                argument_spans: Vec::new(),
                arguments: vec![ArgumentToken::QuotedString("Updated body".into())],
                name: "content".into(),
                span: None,
            })],
            directive: "text".into(),
            id: "b1txt0".into(),
            modified: Some(updated_file.entity.modified),
            span: None,
        });

        let saved = {
            let mut coordinator = MutationCoordinator::new(
                &mut open_vault,
                &rulesets,
                &mut events,
                &mut logger,
                1,
                MutationOrigin::InternalApi(MutationSource::Ui),
            )
            .with_hooks(
                RecordingRevisionGuard {
                    reject_with: None,
                    trace: Rc::clone(&trace),
                },
                RecordingIndexObserver {
                    trace: Rc::clone(&trace),
                },
            );
            coordinator
                .save_entity(&updated_file, &created_revision, 4, 30)
                .expect("save entity")
        };

        assert_eq!(saved.file.entity.blocks.len(), 1);
        assert_eq!(
            trace.borrow().as_slice(),
            &[
                "stage2:StructuredNom:InternalApi(Ui):present",
                "stage3:disk_committed:StructuredNom:notes/alpha.nom",
                "stage4:index_updated:StructuredNom:notes/alpha.nom",
            ]
        );
        assert_eq!(events.content_revision(), 2);
        let after_save = events_since(&events, 1).expect("replay save events");
        assert_eq!(after_save.len(), 1);
        assert_eq!(after_save[0].source, MutationSource::Ui);
        assert!(matches!(
            &after_save[0].event,
            CoreEvent::EntityUpdated { relative_path, .. } if relative_path == "notes/alpha.nom"
        ));

        let _ = fs::remove_dir_all(&vault_dir);
    }

    #[test]
    fn stage_two_revision_rejection_aborts_before_disk_index_and_events() {
        let vault_dir = unique_temp_vault("stage2-reject");
        let rulesets = CompiledRegistry::empty();
        let (mut open_vault, _) =
            OpenVault::open(vault_dir.to_str().expect("utf8"), &[], &rulesets).expect("open vault");
        let mut events = EventBus::new();
        let mut logger = LogStore::new();

        let created = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::InternalApi(MutationSource::Core),
        )
        .create_entity(
            &CreateEntityRequest {
                attributes: std::collections::BTreeMap::new(),
                blocks: Vec::new(),
                directive: "document".into(),
                fields: Vec::new(),
                relative_path: Some("existing.nom".into()),
                title: "existing".into(),
            },
            4,
            30,
        )
        .expect("seed existing entity");

        let disk_before =
            fs::read_to_string(vault_dir.join("existing.nom")).expect("read initial file");
        let seq_before = events.current_seq();
        let rev_before = events.content_revision();
        let trace = Rc::new(RefCell::new(Vec::new()));

        let created_revision = Revision::parse(&created.revision).expect("created revision");
        let mut modified = created.file;
        modified.entity.blocks.push(BlockNode {
            attributes: std::collections::BTreeMap::new(),
            children: vec![BlockMember::Field(FieldNode {
                argument_spans: Vec::new(),
                arguments: vec![ArgumentToken::QuotedString("Must not persist".into())],
                name: "content".into(),
                span: None,
            })],
            directive: "text".into(),
            id: "b1blk0".into(),
            modified: Some(modified.entity.modified),
            span: None,
        });

        let save_result = {
            let mut coordinator = MutationCoordinator::new(
                &mut open_vault,
                &rulesets,
                &mut events,
                &mut logger,
                1,
                MutationOrigin::Mcp,
            )
            .with_hooks(
                RecordingRevisionGuard {
                    reject_with: Some(|| CoreError::StaleVaultEpoch),
                    trace: Rc::clone(&trace),
                },
                RecordingIndexObserver {
                    trace: Rc::clone(&trace),
                },
            );
            coordinator.save_entity(&modified, &created_revision, 4, 30)
        };
        assert!(matches!(save_result, Err(CoreError::StaleVaultEpoch)));
        assert_eq!(
            trace.borrow().as_slice(),
            &["stage2:StructuredNom:Mcp:present"]
        );
        assert_eq!(
            fs::read_to_string(vault_dir.join("existing.nom")).expect("read file after reject"),
            disk_before
        );
        assert_eq!(
            open_vault.index().get_stats().expect("stats").block_count,
            0
        );
        assert_eq!(events.current_seq(), seq_before);
        assert_eq!(events.content_revision(), rev_before);

        // Rejecting Stage 2 on create into nested non-existent directory must not create parent dirs.
        trace.borrow_mut().clear();
        let nested_create = {
            let mut coordinator = MutationCoordinator::new(
                &mut open_vault,
                &rulesets,
                &mut events,
                &mut logger,
                1,
                MutationOrigin::InternalApi(MutationSource::Ui),
            )
            .with_hooks(
                RecordingRevisionGuard {
                    reject_with: Some(|| CoreError::StaleVaultEpoch),
                    trace: Rc::clone(&trace),
                },
                RecordingIndexObserver {
                    trace: Rc::clone(&trace),
                },
            );
            coordinator.create_entity(
                &CreateEntityRequest {
                    attributes: std::collections::BTreeMap::new(),
                    blocks: Vec::new(),
                    directive: "document".into(),
                    fields: Vec::new(),
                    relative_path: Some("uncreated/nested/blocked.nom".into()),
                    title: "blocked".into(),
                },
                4,
                30,
            )
        };
        assert!(matches!(nested_create, Err(CoreError::StaleVaultEpoch)));
        assert!(
            !vault_dir.join("uncreated").exists(),
            "Stage 1 must not create parent folders prior to Stage 3 persistence"
        );
        assert_eq!(events.current_seq(), seq_before);

        let _ = fs::remove_dir_all(&vault_dir);
    }

    #[test]
    fn stage_one_validation_failure_leaves_disk_index_hooks_and_events_untouched() {
        let vault_dir = unique_temp_vault("stage1-fail");
        let rulesets = strict_registry();
        let (mut open_vault, _) =
            OpenVault::open(vault_dir.to_str().expect("utf8"), &[], &rulesets).expect("open vault");
        let mut events = EventBus::new();
        let mut logger = LogStore::new();
        let trace = Rc::new(RefCell::new(Vec::new()));

        let invalid_create = {
            let mut coordinator = MutationCoordinator::new(
                &mut open_vault,
                &rulesets,
                &mut events,
                &mut logger,
                1,
                MutationOrigin::InternalApi(MutationSource::Api),
            )
            .with_hooks(
                RecordingRevisionGuard {
                    reject_with: None,
                    trace: Rc::clone(&trace),
                },
                RecordingIndexObserver {
                    trace: Rc::clone(&trace),
                },
            );
            coordinator.create_entity(
                &CreateEntityRequest {
                    attributes: std::collections::BTreeMap::new(),
                    blocks: Vec::new(),
                    directive: "document".into(),
                    fields: Vec::new(),
                    relative_path: Some("missing-dir/rejected.nom".into()),
                    title: "rejected".into(),
                },
                4,
                30,
            )
        };

        assert!(matches!(
            invalid_create,
            Err(CoreError::SchemaValidationFailed { .. })
        ));
        assert!(
            trace.borrow().is_empty(),
            "Stage 1 failure must abort before Stages 2, 3, 4, and 5"
        );
        assert!(!vault_dir.join("missing-dir").exists());
        assert_eq!(
            open_vault.index().get_stats().expect("stats").entity_count,
            0
        );
        assert_eq!(events.current_seq(), 0);

        let _ = fs::remove_dir_all(&vault_dir);
    }

    #[test]
    fn external_reconciliation_skips_disk_commit_and_updates_index_and_events() {
        let vault_dir = unique_temp_vault("external-reconcile");
        let rulesets = CompiledRegistry::empty();
        let (mut open_vault, _) =
            OpenVault::open(vault_dir.to_str().expect("utf8"), &[], &rulesets).expect("open vault");
        let mut events = EventBus::new();
        let mut logger = LogStore::new();
        let trace = Rc::new(RefCell::new(Vec::new()));

        let raw_external = "NOM 1.0.0\n\ndocument 8eXtRnAl01 2026-12-06T00:00:00Z {\n}\n";
        let file_path = vault_dir.join("external.nom");
        fs::write(&file_path, raw_external).expect("write external file");

        let outcome = {
            let mut coordinator = MutationCoordinator::new(
                &mut open_vault,
                &rulesets,
                &mut events,
                &mut logger,
                1,
                MutationOrigin::external_reconciliation(MutationSource::FileWatcher),
            )
            .with_hooks(
                RecordingRevisionGuard {
                    reject_with: None,
                    trace: Rc::clone(&trace),
                },
                RecordingIndexObserver {
                    trace: Rc::clone(&trace),
                },
            );
            coordinator
                .reconcile_external_file_change("external.nom")
                .expect("reconcile external file")
        };

        assert_eq!(
            outcome,
            ExternalFileReconcileOutcome::EntityCreated {
                entity_directive: "document".to_owned(),
                entity_id: "8eXtRnAl01".to_owned(),
                relative_path: "external.nom".to_owned(),
            }
        );
        assert_eq!(
            trace.borrow().as_slice(),
            &[
                "stage2:ExternalReconciliation:ExternalReconciliation(FileWatcher):present",
                "stage4:index_updated:ExternalReconciliation:external.nom",
            ]
        );
        assert_eq!(
            fs::read_to_string(&file_path).expect("read external file"),
            raw_external
        );
        assert_eq!(
            open_vault.index().get_stats().expect("stats").entity_count,
            1
        );
        let emitted = events_since(&events, 0).expect("replay events");
        assert_eq!(emitted.len(), 1);
        assert_eq!(emitted[0].source, MutationSource::FileWatcher);
        assert!(matches!(
            &emitted[0].event,
            CoreEvent::EntityCreated { entity_id, .. } if entity_id == "8eXtRnAl01"
        ));

        let _ = fs::remove_dir_all(&vault_dir);
    }

    #[test]
    fn raw_nom_and_raw_text_modes_enforce_distinct_rules_through_coordinator() {
        let vault_dir = unique_temp_vault("raw-modes");
        let rulesets = strict_registry();
        let (mut open_vault, _) =
            OpenVault::open(vault_dir.to_str().expect("utf8"), &[], &rulesets).expect("open vault");
        let mut events = EventBus::new();
        let mut logger = LogStore::new();
        let trace = Rc::new(RefCell::new(Vec::new()));

        let created = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::InternalApi(MutationSource::Core),
        )
        .create_entity(
            &CreateEntityRequest {
                attributes: std::collections::BTreeMap::new(),
                blocks: Vec::new(),
                directive: "document".into(),
                fields: vec![FieldNode {
                    argument_spans: Vec::new(),
                    arguments: vec![ArgumentToken::BareWord("active".into())],
                    name: "status".into(),
                    span: None,
                }],
                relative_path: Some("note.nom".into()),
                title: "note".into(),
            },
            4,
            30,
        )
        .expect("create valid strict document");

        // Deliberate raw `.nom` edit omitting required Layer 2 `status` succeeds non-blockingly.
        let created_rev = Revision::parse(&created.revision).expect("created revision");
        let raw_missing_status = format!(
            "NOM 1.0.0\n\ndocument {} 2026-12-06T00:00:00Z {{\n}}\n",
            created.file.entity.id
        );
        let raw_valid = {
            let mut coordinator = MutationCoordinator::new(
                &mut open_vault,
                &rulesets,
                &mut events,
                &mut logger,
                1,
                MutationOrigin::InternalApi(MutationSource::Ui),
            )
            .with_hooks(
                RecordingRevisionGuard {
                    reject_with: None,
                    trace: Rc::clone(&trace),
                },
                RecordingIndexObserver {
                    trace: Rc::clone(&trace),
                },
            );
            coordinator
                .save_raw_nom_file(
                    "note.nom",
                    &raw_missing_status,
                    &created_rev,
                    NomFormatOptions::default(),
                )
                .expect("raw nom save must tolerate Layer 2 errors")
        };
        let RawNomSaveResult::Valid { detail } = &raw_valid else {
            assert!(
                matches!(raw_valid, RawNomSaveResult::Valid { .. }),
                "expected valid raw nom save"
            );
            return;
        };
        let raw_valid_rev = Revision::parse(&detail.revision).expect("raw valid revision");
        assert_eq!(
            trace.borrow().as_slice(),
            &[
                "stage2:RawNomEdit:InternalApi(Ui):present",
                "stage3:disk_committed:RawNomEdit:note.nom",
                "stage4:index_updated:RawNomEdit:note.nom",
            ]
        );

        // Deliberate raw `.nom` edit with Layer 1 syntax error saves verbatim and clears stale index row.
        let broken_raw = "NOM 1.0.0\n\ndocument broken {\n";
        let raw_invalid = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::InternalApi(MutationSource::Ui),
        )
        .save_raw_nom_file(
            "note.nom",
            broken_raw,
            &raw_valid_rev,
            NomFormatOptions::default(),
        )
        .expect("raw nom save tolerates syntax errors");
        assert!(matches!(raw_invalid, RawNomSaveResult::Invalid { .. }));
        assert_eq!(
            fs::read_to_string(vault_dir.join("note.nom")).expect("read broken nom"),
            broken_raw
        );
        assert_eq!(
            open_vault.index().get_stats().expect("stats").entity_count,
            0
        );
        let latest_invalid_event =
            events_since(&events, events.current_seq() - 1).expect("replay invalid raw event");
        assert!(matches!(
            &latest_invalid_event[0].event,
            CoreEvent::VaultFileChanged {
                change_kind: VaultFileChangeKind::Modified,
                relative_path,
                revision: Some(_),
            } if relative_path == "note.nom"
        ));

        // Raw text edit persists non-.nom verbatim without reformatting and rejects `.nom`.
        trace.borrow_mut().clear();
        let raw_text_path = vault_dir.join("plain.txt");
        fs::write(&raw_text_path, "initial\n").expect("seed raw text");
        let raw_text_rev = Revision::from_bytes(b"initial\n");
        let verbatim = "  keep   spacing\tverbatim  ";
        let saved_txt = {
            let mut coordinator = MutationCoordinator::new(
                &mut open_vault,
                &rulesets,
                &mut events,
                &mut logger,
                1,
                MutationOrigin::InternalApi(MutationSource::Ui),
            )
            .with_hooks(
                RecordingRevisionGuard {
                    reject_with: None,
                    trace: Rc::clone(&trace),
                },
                RecordingIndexObserver {
                    trace: Rc::clone(&trace),
                },
            );
            coordinator
                .save_raw_text_file(
                    "plain.txt",
                    verbatim,
                    &raw_text_rev,
                    PluginRegistry::new(PluginTrustPolicy::default()).sync_rules_for("plain.txt"),
                )
                .expect("save raw text")
        };
        assert_eq!(saved_txt.content, verbatim);
        assert_eq!(
            saved_txt.revision,
            Revision::from_bytes(verbatim.as_bytes()).as_str()
        );
        assert_eq!(
            fs::read_to_string(&raw_text_path).expect("read plain.txt"),
            verbatim
        );
        assert_eq!(
            trace.borrow().as_slice(),
            &[
                "stage2:RawTextEdit:InternalApi(Ui):present",
                "stage3:disk_committed:RawTextEdit:plain.txt",
                "stage4:index_updated:RawTextEdit:plain.txt",
            ]
        );

        trace.borrow_mut().clear();
        let reject_nom_as_raw_text = {
            let mut coordinator = MutationCoordinator::new(
                &mut open_vault,
                &rulesets,
                &mut events,
                &mut logger,
                1,
                MutationOrigin::InternalApi(MutationSource::Ui),
            )
            .with_hooks(
                RecordingRevisionGuard {
                    reject_with: None,
                    trace: Rc::clone(&trace),
                },
                RecordingIndexObserver {
                    trace: Rc::clone(&trace),
                },
            );
            coordinator.save_raw_text_file(
                "note.nom",
                "overwrite",
                &raw_text_rev,
                PluginRegistry::new(PluginTrustPolicy::default()).sync_rules_for("note.nom"),
            )
        };
        assert!(matches!(
            reject_nom_as_raw_text,
            Err(CoreError::InvalidRawTextPath)
        ));
        assert!(trace.borrow().is_empty());

        let _ = fs::remove_dir_all(&vault_dir);
    }

    #[test]
    fn stage_three_pre_commit_toctou_verification_rejects_external_race_and_cleans_temp_file() {
        let vault_dir = unique_temp_vault("stage3-toctou");
        let rulesets = CompiledRegistry::empty();
        let (mut open_vault, _) =
            OpenVault::open(vault_dir.to_str().expect("utf8"), &[], &rulesets).expect("open vault");
        let mut events = EventBus::new();
        let mut logger = LogStore::new();

        let created = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::InternalApi(MutationSource::Ui),
        )
        .create_entity(
            &CreateEntityRequest {
                attributes: std::collections::BTreeMap::new(),
                blocks: Vec::new(),
                directive: "document".into(),
                fields: Vec::new(),
                relative_path: Some("race.nom".into()),
                title: "race".into(),
            },
            4,
            30,
        )
        .expect("create entity");
        let expected_rev = Revision::parse(&created.revision).expect("created revision");
        let external_nom = format!(
            "NOM 1.0.0\n\ndocument {} 2026-12-06T00:00:01Z {{\n    text ext001 2026-12-06T00:00:01Z {{\n        content \"external change\"\n    }}\n}}\n",
            created.file.entity.id
        );
        let expected_external_rev = Revision::from_bytes(external_nom.as_bytes());
        let seq_before = events.current_seq();
        let trace = Rc::new(RefCell::new(Vec::new()));

        let mut edited = created.file;
        edited.entity.blocks.push(BlockNode {
            attributes: std::collections::BTreeMap::new(),
            children: vec![BlockMember::Field(FieldNode {
                argument_spans: Vec::new(),
                arguments: vec![ArgumentToken::QuotedString("stale editor change".into())],
                name: "content".into(),
                span: None,
            })],
            directive: "text".into(),
            id: "ed0001".into(),
            modified: Some(edited.entity.modified),
            span: None,
        });

        let result = {
            let mut coordinator = MutationCoordinator::new(
                &mut open_vault,
                &rulesets,
                &mut events,
                &mut logger,
                1,
                MutationOrigin::InternalApi(MutationSource::Ui),
            )
            .with_hooks(
                ConcurrentDiskWriterGuard {
                    external_content: external_nom.clone(),
                    target_disk_path: vault_dir.join("race.nom"),
                },
                RecordingIndexObserver {
                    trace: Rc::clone(&trace),
                },
            );
            coordinator.save_entity(&edited, &expected_rev, 4, 30)
        };

        assert!(matches!(
            result,
            Err(CoreError::RevisionConflict {
                current_revision: Some(ref current),
                ref expected_revision,
                ref target,
            }) if target == "race.nom"
                && expected_revision == expected_rev.as_str()
                && current == expected_external_rev.as_str()
        ));
        assert!(
            trace.borrow().is_empty(),
            "Stage 3 pre-commit rejection must not notify disk_committed or index_updated"
        );
        assert_eq!(events.current_seq(), seq_before);
        assert_eq!(
            fs::read_to_string(vault_dir.join("race.nom")).expect("read external race file"),
            external_nom
        );
        let leftover_temp_files: Vec<_> = fs::read_dir(&vault_dir)
            .expect("list vault dir")
            .filter_map(Result::ok)
            .filter(|entry| {
                entry
                    .file_name()
                    .to_str()
                    .is_some_and(|name| name.starts_with(".stratomicon-nom-tmp"))
            })
            .collect();
        assert!(
            leftover_temp_files.is_empty(),
            "Stage 3 pre-commit failure must remove staged temporary files"
        );

        let _ = fs::remove_dir_all(&vault_dir);
    }

    #[test]
    fn external_reconcile_move_replace_and_swap_preserve_all_entities() {
        let vault_dir = unique_temp_vault("reconcile-move-replace-swap");
        let rulesets = CompiledRegistry::empty();
        let (mut open_vault, _) =
            OpenVault::open(vault_dir.to_str().expect("utf8"), &[], &rulesets).expect("open vault");
        let mut events = EventBus::new();
        let mut logger = LogStore::new();

        let raw_a = "NOM 1.0.0\n\ndocument 1eNtItYa01 2026-12-06T00:00:00Z {\n}\n";
        let raw_b = "NOM 1.0.0\n\ndocument 2eNtItYb02 2026-12-06T00:00:01Z {\n}\n";
        fs::write(vault_dir.join("a.nom"), raw_a).expect("write a.nom");
        MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::external_reconciliation(MutationSource::FileWatcher),
        )
        .reconcile_external_file_change("a.nom")
        .expect("reconcile initial a.nom");
        assert_eq!(
            open_vault
                .index()
                .find_relative_path("1eNtItYa01")
                .expect("lookup a")
                .map(|path| path.as_str().to_owned()),
            Some("a.nom".to_owned())
        );

        // Move a.nom -> b.nom and place a distinct entity at a.nom, reconciling b.nom first.
        fs::rename(vault_dir.join("a.nom"), vault_dir.join("b.nom")).expect("rename a -> b");
        fs::write(vault_dir.join("a.nom"), raw_b).expect("write replacement at a.nom");
        MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::external_reconciliation(MutationSource::FileWatcher),
        )
        .reconcile_external_file_change("b.nom")
        .expect("reconcile moved b.nom");
        MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::external_reconciliation(MutationSource::FileWatcher),
        )
        .reconcile_external_file_change("a.nom")
        .expect("reconcile replaced a.nom");

        assert_eq!(
            open_vault.index().health_status(),
            IndexHealthStatus::Current
        );
        assert_eq!(
            open_vault
                .index()
                .find_relative_path("1eNtItYa01")
                .expect("lookup moved entity")
                .map(|path| path.as_str().to_owned()),
            Some("b.nom".to_owned()),
            "moved entity must survive move-and-replace reconciliation"
        );
        assert_eq!(
            open_vault
                .index()
                .find_relative_path("2eNtItYb02")
                .expect("lookup replacement entity")
                .map(|path| path.as_str().to_owned()),
            Some("a.nom".to_owned())
        );

        // Swap a.nom and b.nom on disk and reconcile both.
        fs::write(vault_dir.join("a.nom"), raw_a).expect("swap a");
        fs::write(vault_dir.join("b.nom"), raw_b).expect("swap b");
        MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::external_reconciliation(MutationSource::FileWatcher),
        )
        .reconcile_external_file_change("a.nom")
        .expect("reconcile swapped a.nom");
        MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::external_reconciliation(MutationSource::FileWatcher),
        )
        .reconcile_external_file_change("b.nom")
        .expect("reconcile swapped b.nom");

        assert_eq!(
            open_vault
                .index()
                .find_relative_path("1eNtItYa01")
                .expect("lookup swapped a")
                .map(|path| path.as_str().to_owned()),
            Some("a.nom".to_owned())
        );
        assert_eq!(
            open_vault
                .index()
                .find_relative_path("2eNtItYb02")
                .expect("lookup swapped b")
                .map(|path| path.as_str().to_owned()),
            Some("b.nom".to_owned())
        );

        // Genuine duplicate ID while old file still holds same entity ID must still be rejected.
        fs::write(vault_dir.join("dup.nom"), raw_a).expect("write genuine duplicate");
        let duplicate_outcome = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::external_reconciliation(MutationSource::FileWatcher),
        )
        .reconcile_external_file_change("dup.nom")
        .expect("reconcile genuine duplicate");
        assert!(matches!(
            duplicate_outcome,
            ExternalFileReconcileOutcome::FileChanged {
                change_kind: VaultFileChangeKind::Modified,
                ref relative_path,
            } if relative_path == "dup.nom"
        ));
        assert_eq!(
            open_vault
                .index()
                .find_relative_path("1eNtItYa01")
                .expect("original must remain indexed")
                .map(|path| path.as_str().to_owned()),
            Some("a.nom".to_owned())
        );

        let _ = fs::remove_dir_all(&vault_dir);
    }

    #[test]
    fn stage4_non_structural_failure_with_empty_dirty_scope_must_not_create_phantom_dirty_state() {
        let vault_dir = unique_temp_vault("phantom-dirty-empty-scope");
        let rulesets = CompiledRegistry::empty();
        let (mut open_vault, _) =
            OpenVault::open(vault_dir.to_str().expect("utf8"), &[], &rulesets).expect("open vault");
        let mut events = EventBus::new();
        let mut logger = LogStore::new();
        let seq_before = events.current_seq();

        let check = RevisionCheck::MustNotExist;
        let failed_result: Result<Vec<String>, CoreError> = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::InternalApi(MutationSource::Ui),
        )
        .run_five_stage_pipeline(
            MutationKind::StructuralPathOperation,
            &check,
            |_files, _index, _rulesets| {
                Ok(PreparedStage::new(
                    "new-dir".to_owned(),
                    ObservedRevision::absent(),
                    (),
                ))
            },
            |_files, ()| Ok(PersistedStage::committed(())),
            |_files, _index, _rulesets, ()| {
                Stage4Outcome::Failed(CoreError::Io(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "unreadable sibling folder",
                )))
            },
            |_sink, _output| {},
        );
        assert!(matches!(failed_result, Err(CoreError::Io(_))));

        let health = open_vault.index().health_snapshot();
        assert_eq!(
            health.status,
            IndexHealthStatus::Current,
            "empty dirty scope non-structural Stage 4 failure must not poison Current to Dirty"
        );
        assert!(!health.recovery_required);
        assert_eq!(events.current_seq(), seq_before);

        // Same invariant for CommittedWithIndexError with empty dirty scope and non-structural error.
        let committed_result: Result<Vec<String>, CoreError> = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::InternalApi(MutationSource::Ui),
        )
        .run_five_stage_pipeline(
            MutationKind::StructuralPathOperation,
            &check,
            |_files, _index, _rulesets| {
                Ok(PreparedStage::new(
                    "plain.txt".to_owned(),
                    ObservedRevision::absent(),
                    (),
                ))
            },
            |_files, ()| Ok(PersistedStage::committed(())),
            |_files, _index, _rulesets, ()| Stage4Outcome::CommittedWithIndexError {
                error: CoreError::Io(std::io::Error::other("non-structural read error")),
                output: Vec::new(),
            },
            |_sink, _output| {},
        );
        assert!(committed_result.is_ok());
        let health_after = open_vault.index().health_snapshot();
        assert_eq!(health_after.status, IndexHealthStatus::Current);
        assert!(!health_after.recovery_required);

        let _ = fs::remove_dir_all(&vault_dir);
    }

    #[test]
    fn external_reconcile_of_clean_file_while_dirty_skips_ledger_writes_and_heals_deleted_dirty() {
        let vault_dir = unique_temp_vault("reconcile-dirty-ledger-hygiene");
        let rulesets = CompiledRegistry::empty();
        let (mut open_vault, _) =
            OpenVault::open(vault_dir.to_str().expect("utf8"), &[], &rulesets).expect("open vault");
        let mut events = EventBus::new();
        let mut logger = LogStore::new();

        // Mark one dirty path (`pending_deleted.nom`, absent on disk).
        {
            let tracker = open_vault.index_mut().health_tracker_mut();
            let token = tracker.mark_pending_commit(&DirtyLedgerScope::SinglePath(
                "pending_deleted.nom".to_owned(),
            ));
            let _ = tracker.record_commit_index_failure(token, false, "transient".to_owned());
        }
        assert_eq!(open_vault.index().health_status(), IndexHealthStatus::Dirty);

        // Block index-recovery.json with a directory so ANY unnecessary ledger write escalates to Degraded.
        let ledger_file = open_vault.db_dir().join(INDEX_RECOVERY_LEDGER_FILE_NAME);
        fs::remove_file(&ledger_file).expect("remove ledger file");
        fs::create_dir_all(&ledger_file).expect("replace ledger file with blocker dir");

        // Reconcile an unrelated clean external .nom file -> must NOT touch ledger or escalate to Degraded.
        fs::write(
            vault_dir.join("unrelated_clean.nom"),
            "NOM 1.0.0\n\ndocument 9cLeAn0001 2026-12-06T00:00:00Z {\n}\n",
        )
        .expect("write unrelated clean nom");
        MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::external_reconciliation(MutationSource::FileWatcher),
        )
        .reconcile_external_file_change("unrelated_clean.nom")
        .expect("reconcile unrelated clean nom");

        let after_clean = open_vault.index().health_snapshot();
        assert_eq!(
            after_clean.status,
            IndexHealthStatus::Dirty,
            "reconciling unrelated clean file must not touch recovery ledger or escalate to Degraded"
        );
        assert!(!after_clean.full_rebuild_required);
        assert_eq!(
            after_clean.dirty_paths,
            vec!["pending_deleted.nom".to_owned()]
        );

        // Restore ledger path and reconcile the missing dirty unindexed path -> must self-heal to Current.
        fs::remove_dir_all(&ledger_file).expect("remove blocker dir");
        let deleted_outcome = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::external_reconciliation(MutationSource::FileWatcher),
        )
        .reconcile_external_file_change("pending_deleted.nom")
        .expect("reconcile deleted dirty nom");
        assert_eq!(deleted_outcome, ExternalFileReconcileOutcome::Unchanged);
        let after_heal = open_vault.index().health_snapshot();
        assert_eq!(
            after_heal.status,
            IndexHealthStatus::Current,
            "reconciling a deleted dirty unindexed .nom path must self-heal Dirty -> Current"
        );
        assert_eq!(after_heal.dirty_paths, Vec::<String>::new());

        let _ = fs::remove_dir_all(&vault_dir);
    }

    #[test]
    fn external_reconcile_replacing_entity_id_at_same_path_emits_entity_deleted() {
        let vault_dir = unique_temp_vault("reconcile-replace-id-event");
        let rulesets = CompiledRegistry::empty();
        let (mut open_vault, _) =
            OpenVault::open(vault_dir.to_str().expect("utf8"), &[], &rulesets).expect("open vault");
        let mut events = EventBus::new();
        let mut logger = LogStore::new();

        fs::write(
            vault_dir.join("note.nom"),
            "NOM 1.0.0\n\ndocument 1oLdId0001 2026-12-06T00:00:00Z {\n}\n",
        )
        .expect("write initial note.nom");
        MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::external_reconciliation(MutationSource::FileWatcher),
        )
        .reconcile_external_file_change("note.nom")
        .expect("reconcile initial");
        let seq_before = events.current_seq();

        // Externally overwrite note.nom with a different entity ID.
        fs::write(
            vault_dir.join("note.nom"),
            "NOM 1.0.0\n\nrecord 2nEwId0002 2026-12-06T00:00:01Z {\n}\n",
        )
        .expect("overwrite note.nom with new entity id");
        MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::external_reconciliation(MutationSource::FileWatcher),
        )
        .reconcile_external_file_change("note.nom")
        .expect("reconcile replaced id");

        assert_eq!(
            open_vault
                .index()
                .find_relative_path("1oLdId0001")
                .expect("lookup evicted id"),
            None
        );
        assert_eq!(
            open_vault
                .index()
                .find_relative_path("2nEwId0002")
                .expect("lookup new id")
                .map(|path| path.as_str().to_owned()),
            Some("note.nom".to_owned())
        );

        let emitted = events_since(&events, seq_before).expect("replay events");
        assert!(
            emitted.iter().any(|envelope| matches!(
                &envelope.event,
                CoreEvent::EntityDeleted {
                    entity_id,
                    relative_path,
                } if entity_id == "1oLdId0001" && relative_path == "note.nom"
            )),
            "replacing entity ID at same path must emit EntityDeleted for evicted ID: {emitted:?}"
        );
        assert!(emitted.iter().any(|envelope| matches!(
            &envelope.event,
            CoreEvent::EntityCreated {
                entity_id,
                relative_path,
                ..
            } if entity_id == "2nEwId0002" && relative_path == "note.nom"
        )));

        let _ = fs::remove_dir_all(&vault_dir);
    }

    #[cfg(unix)]
    #[test]
    fn case_aliased_same_inode_delete_move_and_sync_write_keep_sqlite_synced() {
        let vault_dir = unique_temp_vault("same-inode-case-alias");
        let rulesets = CompiledRegistry::empty();
        let (mut open_vault, _) =
            OpenVault::open(vault_dir.to_str().expect("utf8"), &[], &rulesets).expect("open vault");
        open_vault.files().set_simulate_case_insensitive_mount(true);
        let mut events = EventBus::new();
        let mut logger = LogStore::new();

        // 1. apply_sync_write through case-aliased path pointing to the same physical inode
        // (simulating Android FUSE/vfat case-insensitive resolution) must replace E1 with E2
        // without creating duplicate SQLite rows for one physical file.
        let created_sync = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::InternalApi(MutationSource::Ui),
        )
        .create_entity(
            &CreateEntityRequest {
                attributes: std::collections::BTreeMap::new(),
                blocks: Vec::new(),
                directive: "document".into(),
                fields: Vec::new(),
                relative_path: Some("Notes/SyncDoc.nom".into()),
                title: "SyncDoc".into(),
            },
            4,
            30,
        )
        .expect("create SyncDoc");
        let sync_original_id = created_sync.file.entity.id.clone();
        let sync_live_rev = Revision::parse(&created_sync.revision).expect("parse rev");
        fs::create_dir_all(vault_dir.join("notes")).expect("create lowercase notes dir");
        fs::hard_link(
            vault_dir.join("Notes/SyncDoc.nom"),
            vault_dir.join("notes/syncdoc.nom"),
        )
        .expect("hard-link same inode alias");

        let replacement_nom =
            "NOM 1.0.0\n\ndocument 2sYnCrEp02 2026-12-06T00:00:02Z {\n}\n".as_bytes();
        let sync_outcome = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::Sync,
        )
        .apply_sync_write("notes/syncdoc.nom", replacement_nom, Some(&sync_live_rev))
        .expect("sync write via aliased path");
        assert_eq!(sync_outcome.relative_path, "Notes/SyncDoc.nom");
        assert_eq!(
            open_vault
                .index()
                .find_relative_path(&sync_original_id)
                .expect("lookup old sync id"),
            None,
            "evicted entity must not remain as a duplicate row in SQLite"
        );
        assert_eq!(
            open_vault
                .index()
                .find_relative_path("2sYnCrEp02")
                .expect("lookup new sync id")
                .map(|path| path.as_str().to_owned()),
            Some("Notes/SyncDoc.nom".to_owned())
        );

        // 2. delete_vault_file via same-inode alias must delete the indexed entity from SQLite.
        let created_del = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::InternalApi(MutationSource::Ui),
        )
        .create_entity(
            &CreateEntityRequest {
                attributes: std::collections::BTreeMap::new(),
                blocks: Vec::new(),
                directive: "document".into(),
                fields: Vec::new(),
                relative_path: Some("Notes/DeleteDoc.nom".into()),
                title: "DeleteDoc".into(),
            },
            4,
            30,
        )
        .expect("create DeleteDoc");
        let delete_id = created_del.file.entity.id.clone();
        fs::hard_link(
            vault_dir.join("Notes/DeleteDoc.nom"),
            vault_dir.join("notes/deletedoc.nom"),
        )
        .expect("hard-link delete alias");

        let _ = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::InternalApi(MutationSource::Ui),
        )
        .delete_vault_file("notes/deletedoc.nom", None)
        .expect("delete via aliased path");
        assert_eq!(
            open_vault
                .index()
                .find_relative_path(&delete_id)
                .expect("lookup deleted id"),
            None,
            "delete_vault_file via same-inode alias must remove entity from SQLite"
        );

        // 3. move_vault_file via same-inode alias must delegate to move_entity and update SQLite.
        let created_move = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::InternalApi(MutationSource::Ui),
        )
        .create_entity(
            &CreateEntityRequest {
                attributes: std::collections::BTreeMap::new(),
                blocks: Vec::new(),
                directive: "document".into(),
                fields: Vec::new(),
                relative_path: Some("Notes/MoveDoc.nom".into()),
                title: "MoveDoc".into(),
            },
            4,
            30,
        )
        .expect("create MoveDoc");
        let move_id = created_move.file.entity.id.clone();
        fs::hard_link(
            vault_dir.join("Notes/MoveDoc.nom"),
            vault_dir.join("notes/movedoc.nom"),
        )
        .expect("hard-link move alias");

        let moved = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::InternalApi(MutationSource::Ui),
        )
        .move_vault_file("notes/movedoc.nom", "notes/moved_target.nom", None)
        .expect("move via aliased path");
        assert_eq!(moved.entity_id.as_deref(), Some(move_id.as_str()));
        assert_eq!(
            open_vault
                .index()
                .find_relative_path(&move_id)
                .expect("lookup moved id")
                .map(|path| path.as_str().to_owned()),
            Some("notes/moved_target.nom".to_owned()),
            "move_vault_file via same-inode alias must update SQLite entity path"
        );

        let _ = fs::remove_dir_all(&vault_dir);
    }

    #[test]
    fn external_reconcile_move_replace_preserves_still_live_dirty_old_path() {
        let vault_directory = unique_temp_vault("reconcile-dirty-old-path");
        let rulesets = CompiledRegistry::empty();
        let (mut open_vault, _) =
            OpenVault::open(vault_directory.to_str().expect("utf8"), &[], &rulesets)
                .expect("open vault");
        let mut events = EventBus::new();
        let mut logger = LogStore::new();

        let raw_alpha = "NOM 1.0.0\n\ndocument 1eNtItYa01 2026-12-06T00:00:00Z {\n}\n";
        let raw_beta = "NOM 1.0.0\n\ndocument 2eNtItYb02 2026-12-06T00:00:01Z {\n}\n";
        fs::write(vault_directory.join("a.nom"), raw_alpha).expect("write a.nom");
        MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::external_reconciliation(MutationSource::FileWatcher),
        )
        .reconcile_external_file_change("a.nom")
        .expect("index initial a.nom");

        // Move a.nom -> b.nom, write distinct entity E2 at a.nom, and mark a.nom dirty.
        fs::rename(vault_directory.join("a.nom"), vault_directory.join("b.nom"))
            .expect("move a -> b");
        fs::write(vault_directory.join("a.nom"), raw_beta).expect("write E2 at a.nom");
        {
            let tracker = open_vault.index_mut().health_tracker_mut();
            let token =
                tracker.mark_pending_commit(&DirtyLedgerScope::SinglePath("a.nom".to_owned()));
            let _ = tracker.record_commit_index_failure(token, false, "SQLite busy.".to_owned());
        }
        assert_eq!(open_vault.index().health_status(), IndexHealthStatus::Dirty);

        // Reconciling b.nom does not index E2 at a.nom, so a.nom must stay dirty.
        MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::external_reconciliation(MutationSource::FileWatcher),
        )
        .reconcile_external_file_change("b.nom")
        .expect("reconcile b.nom");

        assert_eq!(
            open_vault.index().health_status(),
            IndexHealthStatus::Dirty,
            "still-live dirty old_path must keep Dirty status until repaired"
        );
        assert!(
            open_vault
                .index()
                .health_snapshot()
                .dirty_paths
                .contains(&"a.nom".to_owned()),
            "a.nom must remain in dirty_paths"
        );

        let _ = open_vault
            .index_mut()
            .repair_index(&rulesets, false, |_| {})
            .expect("repair must recover a.nom");
        assert_eq!(
            open_vault
                .index()
                .find_relative_path("2eNtItYb02")
                .expect("lookup E2")
                .map(|path| path.as_str().to_owned()),
            Some("a.nom".to_owned())
        );
        let _ = fs::remove_dir_all(&vault_directory);
    }

    #[test]
    fn validate_layer1_for_path_stale_dirty_index_avoids_false_duplicate_and_entity_loss() {
        let vault_directory = unique_temp_vault("validate-layer1-stale-dirty");
        let rulesets = CompiledRegistry::empty();
        let (mut open_vault, _) =
            OpenVault::open(vault_directory.to_str().expect("utf8"), &[], &rulesets)
                .expect("open vault");
        let mut events = EventBus::new();
        let mut logger = LogStore::new();

        let created = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::InternalApi(MutationSource::Ui),
        )
        .create_entity(
            &CreateEntityRequest {
                attributes: std::collections::BTreeMap::new(),
                blocks: Vec::new(),
                directive: "document".into(),
                fields: Vec::new(),
                relative_path: Some("a.nom".into()),
                title: "a".into(),
            },
            4,
            30,
        )
        .expect("create a.nom");
        let entity_id = created.file.entity.id.clone();

        // Simulate move_entity a.nom -> b.nom whose Stage 3 committed on disk while Stage 4 failed.
        fs::rename(vault_directory.join("a.nom"), vault_directory.join("b.nom"))
            .expect("move a -> b on disk");
        {
            let tracker = open_vault.index_mut().health_tracker_mut();
            let token = tracker.mark_pending_commit(&DirtyLedgerScope::PairPaths(
                "a.nom".to_owned(),
                "b.nom".to_owned(),
            ));
            let _ = tracker.record_commit_index_failure(token, false, "SQLite busy.".to_owned());
        }

        let target_revision = Revision::parse(&created.revision).expect("parse revision");
        let updated_raw =
            format!("NOM 1.0.0\n\ndocument {entity_id} 2026-12-06T00:00:05Z {{\n}}\n");
        let save_result = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::InternalApi(MutationSource::Ui),
        )
        .save_raw_nom_file(
            "b.nom",
            &updated_raw,
            &target_revision,
            NomFormatOptions::default(),
        )
        .expect("raw save must succeed");

        assert!(
            matches!(save_result, RawNomSaveResult::Valid { .. }),
            "valid entity at b.nom must not be rejected as duplicate of deleted a.nom"
        );
        let _ = open_vault
            .index_mut()
            .repair_index(&rulesets, false, |_| {})
            .expect("repair dirty index");
        assert_eq!(
            open_vault.index().health_status(),
            IndexHealthStatus::Current
        );
        assert_eq!(
            open_vault
                .index()
                .find_relative_path(&entity_id)
                .expect("lookup entity")
                .map(|path| path.as_str().to_owned()),
            Some("b.nom".to_owned())
        );
        let _ = fs::remove_dir_all(&vault_directory);
    }

    #[cfg(unix)]
    #[test]
    fn external_reconcile_permission_denied_preserves_entity_and_dirty_ledger() {
        use std::os::unix::fs::PermissionsExt;

        let vault_directory = unique_temp_vault("reconcile-eperm");
        let rulesets = CompiledRegistry::empty();
        let (mut open_vault, _) =
            OpenVault::open(vault_directory.to_str().expect("utf8"), &[], &rulesets)
                .expect("open vault");
        let mut events = EventBus::new();
        let mut logger = LogStore::new();

        let created = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::InternalApi(MutationSource::Ui),
        )
        .create_entity(
            &CreateEntityRequest {
                attributes: std::collections::BTreeMap::new(),
                blocks: Vec::new(),
                directive: "document".into(),
                fields: Vec::new(),
                relative_path: Some("locked.nom".into()),
                title: "locked".into(),
            },
            4,
            30,
        )
        .expect("create locked.nom");
        let entity_id = created.file.entity.id.clone();

        {
            let tracker = open_vault.index_mut().health_tracker_mut();
            let token =
                tracker.mark_pending_commit(&DirtyLedgerScope::SinglePath("locked.nom".to_owned()));
            let _ = tracker.record_commit_index_failure(token, false, "transient".to_owned());
        }
        let disk_path = vault_directory.join("locked.nom");
        fs::set_permissions(&disk_path, fs::Permissions::from_mode(0o000)).expect("chmod 000");
        // Skip only when running as root (CAP_DAC_OVERRIDE bypasses mode 000 reads).
        if fs::read(&disk_path).is_err() {
            let outcome = MutationCoordinator::new(
                &mut open_vault,
                &rulesets,
                &mut events,
                &mut logger,
                1,
                MutationOrigin::external_reconciliation(MutationSource::FileWatcher),
            )
            .reconcile_external_file_change("locked.nom");

            assert!(
                matches!(outcome, Err(CoreError::Io(_))),
                "transient read permission error must fail Stage 1 rather than evict entity: {outcome:?}"
            );
            assert_eq!(
                open_vault
                    .index()
                    .find_relative_path(&entity_id)
                    .expect("lookup entity")
                    .map(|path| path.as_str().to_owned()),
                Some("locked.nom".to_owned())
            );
            assert_eq!(open_vault.index().health_status(), IndexHealthStatus::Dirty);
        }
        let _ = fs::set_permissions(&disk_path, fs::Permissions::from_mode(0o600));
        let _ = fs::remove_dir_all(&vault_directory);
    }

    #[cfg(unix)]
    #[test]
    fn external_reconcile_via_same_inode_case_alias_avoids_duplicate_or_ghost_entities() {
        let vault_directory = unique_temp_vault("reconcile-same-inode-alias");
        let rulesets = CompiledRegistry::empty();
        let (mut open_vault, _) =
            OpenVault::open(vault_directory.to_str().expect("utf8"), &[], &rulesets)
                .expect("open vault");
        open_vault.files().set_simulate_case_insensitive_mount(true);
        let mut events = EventBus::new();
        let mut logger = LogStore::new();

        let created = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::InternalApi(MutationSource::Ui),
        )
        .create_entity(
            &CreateEntityRequest {
                attributes: std::collections::BTreeMap::new(),
                blocks: Vec::new(),
                directive: "document".into(),
                fields: Vec::new(),
                relative_path: Some("Notes/Alpha.nom".into()),
                title: "Alpha".into(),
            },
            4,
            30,
        )
        .expect("create Notes/Alpha.nom");
        let original_id = created.file.entity.id.clone();

        fs::create_dir_all(vault_directory.join("notes")).expect("create notes directory");
        fs::hard_link(
            vault_directory.join("Notes/Alpha.nom"),
            vault_directory.join("notes/alpha.nom"),
        )
        .expect("hard-link same-inode case alias");

        // 1. In-place edit preserving original_id via aliased path must not emit EntityMoved or alter casing.
        let edited_same_id = format!(
            "NOM 1.0.0\n\ndocument {original_id} 2026-12-06T00:00:01Z {{\n    summary \"edited\"\n}}\n"
        );
        fs::write(vault_directory.join("Notes/Alpha.nom"), &edited_same_id)
            .expect("edit same id in place");
        let same_outcome = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::external_reconciliation(MutationSource::FileWatcher),
        )
        .reconcile_external_file_change("notes/alpha.nom")
        .expect("reconcile same-id edit via alias");
        assert!(
            matches!(
                same_outcome,
                ExternalFileReconcileOutcome::EntityUpdated {
                    ref entity_id,
                    ref relative_path,
                } if entity_id == &original_id && relative_path == "Notes/Alpha.nom"
            ),
            "same-ID edit via alias must emit EntityUpdated with canonical casing, got {same_outcome:?}"
        );

        // 2. Overwrite physical file in-place with a new entity ID and reconcile via case-aliased path.
        let sequence_before = events.current_seq();
        fs::write(
            vault_directory.join("Notes/Alpha.nom"),
            "NOM 1.0.0\n\ndocument 2nEwId0002 2026-12-06T00:00:02Z {\n}\n",
        )
        .expect("overwrite in place");

        MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::external_reconciliation(MutationSource::FileWatcher),
        )
        .reconcile_external_file_change("notes/alpha.nom")
        .expect("reconcile via case alias");

        assert_eq!(
            open_vault
                .index()
                .find_relative_path(&original_id)
                .expect("lookup old id"),
            None,
            "evicted entity must be removed when same physical file is overwritten with new ID"
        );
        assert_eq!(
            open_vault.index().get_stats().expect("stats").entity_count,
            1
        );
        let emitted = events_since(&events, sequence_before).expect("replay events");
        assert!(
            emitted.iter().any(|envelope| matches!(
                &envelope.event,
                CoreEvent::EntityDeleted { entity_id, .. } if entity_id == &original_id
            )),
            "evicted entity must receive EntityDeleted event: {emitted:?}"
        );

        // 3. Overwrite with invalid syntax and reconcile via alias must evict 2nEwId0002.
        fs::write(vault_directory.join("Notes/Alpha.nom"), "BROKEN_SYNTAX")
            .expect("corrupt in place");
        MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::external_reconciliation(MutationSource::FileWatcher),
        )
        .reconcile_external_file_change("notes/alpha.nom")
        .expect("reconcile broken via alias");
        assert_eq!(
            open_vault
                .index()
                .find_relative_path("2nEwId0002")
                .expect("lookup invalidated id"),
            None,
            "invalidating same physical file via alias must evict indexed entity"
        );

        let _ = fs::remove_dir_all(&vault_directory);
    }

    #[cfg(unix)]
    #[test]
    fn resolve_live_nom_identity_path_handles_corrupt_or_replaced_same_inode_alias() {
        let vault_directory = unique_temp_vault("resolve-alias-corrupt");
        let rulesets = CompiledRegistry::empty();
        let (mut open_vault, _) =
            OpenVault::open(vault_directory.to_str().expect("utf8"), &[], &rulesets)
                .expect("open vault");
        open_vault.files().set_simulate_case_insensitive_mount(true);
        let mut events = EventBus::new();
        let mut logger = LogStore::new();

        let created = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::InternalApi(MutationSource::Ui),
        )
        .create_entity(
            &CreateEntityRequest {
                attributes: std::collections::BTreeMap::new(),
                blocks: Vec::new(),
                directive: "document".into(),
                fields: Vec::new(),
                relative_path: Some("Notes/DeleteDoc.nom".into()),
                title: "DeleteDoc".into(),
            },
            4,
            30,
        )
        .expect("create DeleteDoc");
        let deleted_id = created.file.entity.id.clone();

        fs::create_dir_all(vault_directory.join("notes")).expect("create notes dir");
        fs::hard_link(
            vault_directory.join("Notes/DeleteDoc.nom"),
            vault_directory.join("notes/deletedoc.nom"),
        )
        .expect("hard-link same-inode case alias");

        // Corrupt file contents in-place (preserving inode) before deleting via case-aliased path.
        fs::write(vault_directory.join("Notes/DeleteDoc.nom"), "BROKEN_SYNTAX")
            .expect("corrupt in place");

        let _ = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::InternalApi(MutationSource::Ui),
        )
        .delete_vault_file("notes/deletedoc.nom", None)
        .expect("delete via aliased path");

        assert_eq!(
            open_vault
                .index()
                .find_relative_path(&deleted_id)
                .expect("lookup deleted id"),
            None,
            "delete_vault_file via same-inode alias must remove indexed entity when file is corrupt"
        );

        // Also verify apply_sync_write and move_vault_file handle replaced-ID / corrupt aliases.
        let created_sync = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::InternalApi(MutationSource::Ui),
        )
        .create_entity(
            &CreateEntityRequest {
                attributes: std::collections::BTreeMap::new(),
                blocks: Vec::new(),
                directive: "document".into(),
                fields: Vec::new(),
                relative_path: Some("Notes/SyncCorrupt.nom".into()),
                title: "SyncCorrupt".into(),
            },
            4,
            30,
        )
        .expect("create SyncCorrupt");
        let sync_old_id = created_sync.file.entity.id.clone();
        fs::hard_link(
            vault_directory.join("Notes/SyncCorrupt.nom"),
            vault_directory.join("notes/synccorrupt.nom"),
        )
        .expect("hard-link sync corrupt alias");
        let unindexed_bytes = b"NOM 1.0.0\n\ndocument 9uNiNdEx09 2026-12-06T00:00:04Z {\n}\n";
        fs::write(
            vault_directory.join("Notes/SyncCorrupt.nom"),
            unindexed_bytes,
        )
        .expect("overwrite with unindexed entity id");
        let unindexed_revision = Revision::from_bytes(unindexed_bytes);
        let replacement_bytes = b"NOM 1.0.0\n\ndocument 3sYnCrEp03 2026-12-06T00:00:05Z {\n}\n";
        let sync_outcome = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::Sync,
        )
        .apply_sync_write(
            "notes/synccorrupt.nom",
            replacement_bytes,
            Some(&unindexed_revision),
        )
        .expect("sync write over unindexed-ID alias");
        assert_eq!(sync_outcome.relative_path, "Notes/SyncCorrupt.nom");
        assert_eq!(
            open_vault
                .index()
                .find_relative_path(&sync_old_id)
                .expect("lookup evicted sync id"),
            None
        );

        let created_move = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::InternalApi(MutationSource::Ui),
        )
        .create_entity(
            &CreateEntityRequest {
                attributes: std::collections::BTreeMap::new(),
                blocks: Vec::new(),
                directive: "document".into(),
                fields: Vec::new(),
                relative_path: Some("Notes/MoveCorrupt.nom".into()),
                title: "MoveCorrupt".into(),
            },
            4,
            30,
        )
        .expect("create MoveCorrupt");
        let move_old_id = created_move.file.entity.id.clone();
        fs::hard_link(
            vault_directory.join("Notes/MoveCorrupt.nom"),
            vault_directory.join("notes/movecorrupt.nom"),
        )
        .expect("hard-link move corrupt alias");
        fs::write(
            vault_directory.join("Notes/MoveCorrupt.nom"),
            "BROKEN_SYNTAX",
        )
        .expect("corrupt before move");
        let move_attempt = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::InternalApi(MutationSource::Ui),
        )
        .move_vault_file("notes/movecorrupt.nom", "notes/moved_corrupt.nom", None);
        assert!(
            move_attempt.is_err(),
            "delegating corrupt indexed entity to move_entity rejects instead of orphaning SQLite row"
        );
        assert_eq!(
            open_vault
                .index()
                .find_relative_path(&move_old_id)
                .expect("lookup still-indexed move id")
                .map(|path| path.as_str().to_owned()),
            Some("Notes/MoveCorrupt.nom".to_owned())
        );
        let _ = fs::remove_dir_all(&vault_directory);
    }

    #[cfg(unix)]
    #[test]
    fn save_raw_nom_file_via_same_inode_case_alias_keeps_sqlite_disk_and_history_synced() {
        let vault_directory = unique_temp_vault("save-raw-case-alias");
        let rulesets = CompiledRegistry::empty();
        let (mut open_vault, _) =
            OpenVault::open(vault_directory.to_str().expect("utf8"), &[], &rulesets)
                .expect("open vault");
        open_vault.files().set_simulate_case_insensitive_mount(true);
        let mut events = EventBus::new();
        let mut logger = LogStore::new();
        let policy = HistoryRetentionPolicy {
            enabled: true,
            excluded_paths: vec!["Notes".to_owned()],
            ..HistoryRetentionPolicy::default()
        };

        let created = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::InternalApi(MutationSource::Ui),
        )
        .with_history_policy(policy.clone())
        .create_entity(
            &CreateEntityRequest {
                attributes: std::collections::BTreeMap::new(),
                blocks: Vec::new(),
                directive: "document".into(),
                fields: Vec::new(),
                relative_path: Some("Notes/RawDoc.nom".into()),
                title: "RawDoc".into(),
            },
            4,
            30,
        )
        .expect("create RawDoc");
        let original_id = created.file.entity.id.clone();
        let live_revision = Revision::parse(&created.revision).expect("parse revision");

        fs::create_dir_all(vault_directory.join("notes")).expect("create notes dir");
        fs::hard_link(
            vault_directory.join("Notes/RawDoc.nom"),
            vault_directory.join("notes/rawdoc.nom"),
        )
        .expect("hard-link same inode alias");

        // 1. Valid edit preserving original_id via aliased path must not fail with duplicate_entity_id.
        let updated_same_id = format!(
            "NOM 1.0.0\n\ndocument {original_id} 2026-12-06T00:00:02Z {{\n    summary \"edited\"\n}}\n"
        );
        let saved_same = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::InternalApi(MutationSource::Ui),
        )
        .with_history_policy(policy.clone())
        .save_raw_nom_file(
            "notes/rawdoc.nom",
            &updated_same_id,
            &live_revision,
            NomFormatOptions::default(),
        )
        .expect("save raw via alias");
        let revision_after_same = match saved_same {
            RawNomSaveResult::Valid { detail } => {
                assert_eq!(detail.relative_path, "Notes/RawDoc.nom");
                Some(Revision::parse(&detail.revision).expect("parse revision 2"))
            }
            RawNomSaveResult::Invalid { .. } => None,
        }
        .expect("same-ID edit via case alias must return Valid");
        assert!(
            fs::read_to_string(vault_directory.join("Notes/RawDoc.nom"))
                .expect("read canonical file")
                .contains("edited"),
            "canonical disk path Notes/RawDoc.nom must receive the saved bytes"
        );
        let (history_entries, _, _) = open_vault
            .history()
            .list_entries(None, None, None, 10)
            .expect("list history");
        assert!(
            history_entries.is_empty(),
            "excluded canonical folder Notes must not capture history via lowercase alias"
        );

        // 2. Re-link alias to new inode and replace entity ID via aliased path -> must evict original_id.
        let _ = fs::remove_file(vault_directory.join("notes/rawdoc.nom"));
        fs::hard_link(
            vault_directory.join("Notes/RawDoc.nom"),
            vault_directory.join("notes/rawdoc.nom"),
        )
        .expect("re-link alias");
        let replacement = "NOM 1.0.0\n\ndocument 2rAwRePl02 2026-12-06T00:00:03Z {\n}\n";
        let saved_replacement = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::InternalApi(MutationSource::Ui),
        )
        .with_history_policy(policy.clone())
        .save_raw_nom_file(
            "notes/rawdoc.nom",
            replacement,
            &revision_after_same,
            NomFormatOptions::default(),
        )
        .expect("replace id via alias");
        let revision_after_replace = match saved_replacement {
            RawNomSaveResult::Valid { detail } => {
                Some(Revision::parse(&detail.revision).expect("parse revision 3"))
            }
            RawNomSaveResult::Invalid { .. } => None,
        }
        .expect("expected Valid replacement");
        assert_eq!(
            open_vault
                .index()
                .find_relative_path(&original_id)
                .expect("lookup old id"),
            None,
            "evicted entity must not remain as a duplicate row in SQLite"
        );
        assert_eq!(
            fs::read_to_string(vault_directory.join("Notes/RawDoc.nom"))
                .expect("read canonical file after replace"),
            replacement
        );

        // 3. Re-link alias and save syntax-invalid text via alias -> must evict 2rAwRePl02 (no ghost row).
        let _ = fs::remove_file(vault_directory.join("notes/rawdoc.nom"));
        fs::hard_link(
            vault_directory.join("Notes/RawDoc.nom"),
            vault_directory.join("notes/rawdoc.nom"),
        )
        .expect("re-link alias for invalid save");
        let invalid_save = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::InternalApi(MutationSource::Ui),
        )
        .with_history_policy(policy)
        .save_raw_nom_file(
            "notes/rawdoc.nom",
            "BROKEN_SYNTAX\n",
            &revision_after_replace,
            NomFormatOptions::default(),
        )
        .expect("save broken syntax via alias");
        assert!(matches!(invalid_save, RawNomSaveResult::Invalid { .. }));
        assert_eq!(
            open_vault
                .index()
                .find_relative_path("2rAwRePl02")
                .expect("lookup evicted id after invalid save"),
            None,
            "syntax-invalid save via alias must evict indexed entity from SQLite"
        );
        let _ = fs::remove_dir_all(&vault_directory);
    }

    #[cfg(unix)]
    #[test]
    fn restore_document_version_via_same_inode_case_alias_evicts_replaced_entity_from_sqlite() {
        let vault_directory = unique_temp_vault("restore-case-alias");
        let rulesets = CompiledRegistry::empty();
        let (mut open_vault, _) =
            OpenVault::open(vault_directory.to_str().expect("utf8"), &[], &rulesets)
                .expect("open vault");
        open_vault.files().set_simulate_case_insensitive_mount(true);
        let mut events = EventBus::new();
        let mut logger = LogStore::new();
        let policy = HistoryRetentionPolicy {
            enabled: true,
            ..HistoryRetentionPolicy::default()
        };

        let entity_one = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::InternalApi(MutationSource::Ui),
        )
        .with_history_policy(policy.clone())
        .create_entity(
            &CreateEntityRequest {
                attributes: std::collections::BTreeMap::new(),
                blocks: Vec::new(),
                directive: "document".into(),
                fields: Vec::new(),
                relative_path: Some("notes/casedoc.nom".into()),
                title: "casedoc".into(),
            },
            4,
            30,
        )
        .expect("create E1");
        let _ = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::InternalApi(MutationSource::Ui),
        )
        .with_history_policy(policy.clone())
        .delete_entity(&entity_one.file.entity.id, None)
        .expect("delete E1 capturing H1");
        let (entries, _, _) = open_vault
            .history()
            .list_entries(Some(&entity_one.file.entity.id), None, None, 10)
            .expect("list E1 history");
        let history_entry_id = entries[0].entry_id.clone();

        let entity_two = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::InternalApi(MutationSource::Ui),
        )
        .with_history_policy(policy.clone())
        .create_entity(
            &CreateEntityRequest {
                attributes: std::collections::BTreeMap::new(),
                blocks: Vec::new(),
                directive: "document".into(),
                fields: Vec::new(),
                relative_path: Some("Notes/CaseDoc.nom".into()),
                title: "CaseDoc".into(),
            },
            4,
            30,
        )
        .expect("create E2");
        fs::hard_link(
            vault_directory.join("Notes/CaseDoc.nom"),
            vault_directory.join("notes/casedoc.nom"),
        )
        .expect("hard-link same inode alias");

        let restored = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::restore(MutationSource::Ui),
        )
        .with_history_policy(policy)
        .restore_document_version(&HistoryRestoreRequest {
            entry_id: history_entry_id,
            expected_revision: Some(entity_two.revision),
        })
        .expect("restore H1 onto case-aliased Notes/CaseDoc.nom");
        assert_eq!(restored.relative_path, "Notes/CaseDoc.nom");
        assert_eq!(
            open_vault
                .index()
                .find_relative_path(&entity_two.file.entity.id)
                .expect("lookup evicted E2"),
            None,
            "evicted E2 must not remain as a duplicate row in SQLite"
        );
        assert_eq!(
            fs::read_to_string(vault_directory.join("Notes/CaseDoc.nom"))
                .expect("read canonical disk path"),
            entity_one.raw_nom,
            "canonical disk path Notes/CaseDoc.nom must receive restored bytes"
        );
        let _ = fs::remove_dir_all(&vault_directory);
    }

    #[test]
    fn save_raw_nom_file_and_restore_replacing_entity_id_emit_entity_deleted_and_created() {
        let vault_directory = unique_temp_vault("replace-id-events");
        let rulesets = CompiledRegistry::empty();
        let (mut open_vault, _) =
            OpenVault::open(vault_directory.to_str().expect("utf8"), &[], &rulesets)
                .expect("open vault");
        let mut events = EventBus::new();
        let mut logger = LogStore::new();
        let policy = HistoryRetentionPolicy {
            enabled: true,
            ..HistoryRetentionPolicy::default()
        };

        let created = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::InternalApi(MutationSource::Ui),
        )
        .with_history_policy(policy.clone())
        .create_entity(
            &CreateEntityRequest {
                attributes: std::collections::BTreeMap::new(),
                blocks: Vec::new(),
                directive: "document".into(),
                fields: Vec::new(),
                relative_path: Some("note.nom".into()),
                title: "note".into(),
            },
            4,
            30,
        )
        .expect("create E1");
        let entity_one_id = created.file.entity.id.clone();
        let revision_one = Revision::parse(&created.revision).expect("parse revision 1");
        let sequence_before_raw = events.current_seq();

        // 1. Replace E1 with E2 at note.nom via save_raw_nom_file.
        let raw_entity_two = "NOM 1.0.0\n\ndocument 2nEwId0002 2026-12-06T00:00:01Z {\n}\n";
        let saved_entity_two = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::InternalApi(MutationSource::Ui),
        )
        .with_history_policy(policy.clone())
        .save_raw_nom_file(
            "note.nom",
            raw_entity_two,
            &revision_one,
            NomFormatOptions::default(),
        )
        .expect("replace E1 with E2");
        let revision_two = match saved_entity_two {
            RawNomSaveResult::Valid { detail } => Some(detail.revision),
            RawNomSaveResult::Invalid { .. } => None,
        }
        .expect("expected Valid raw save");

        let raw_events =
            events_since(&events, sequence_before_raw).expect("replay raw save events");
        assert!(
            raw_events.iter().any(|envelope| matches!(
                &envelope.event,
                CoreEvent::EntityDeleted {
                    entity_id,
                    relative_path,
                } if entity_id == &entity_one_id && relative_path == "note.nom"
            )),
            "save_raw_nom_file replacing entity ID must emit EntityDeleted for evicted ID: {raw_events:?}"
        );
        assert!(
            raw_events.iter().any(|envelope| matches!(
                &envelope.event,
                CoreEvent::EntityCreated {
                    entity_id,
                    relative_path,
                    ..
                } if entity_id == "2nEwId0002" && relative_path == "note.nom"
            )),
            "save_raw_nom_file replacing entity ID must emit EntityCreated for new ID: {raw_events:?}"
        );

        // 2. Restore E1 snapshot onto note.nom (currently holding E2) via restore_document_version.
        let (entries, _, _) = open_vault
            .history()
            .list_entries(Some(&entity_one_id), None, None, 10)
            .expect("list history");
        let sequence_before_restore = events.current_seq();
        let _ = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::restore(MutationSource::Ui),
        )
        .with_history_policy(policy)
        .restore_document_version(&HistoryRestoreRequest {
            entry_id: entries[0].entry_id.clone(),
            expected_revision: Some(revision_two),
        })
        .expect("restore E1 over E2");

        let restore_events =
            events_since(&events, sequence_before_restore).expect("replay restore events");
        assert!(
            restore_events.iter().any(|envelope| matches!(
                &envelope.event,
                CoreEvent::EntityDeleted {
                    entity_id,
                    relative_path,
                } if entity_id == "2nEwId0002" && relative_path == "note.nom"
            )),
            "restore_document_version replacing entity ID must emit EntityDeleted for evicted ID: {restore_events:?}"
        );
        assert!(
            restore_events.iter().any(|envelope| matches!(
                &envelope.event,
                CoreEvent::EntityCreated {
                    entity_id,
                    relative_path,
                    ..
                } if entity_id == &entity_one_id && relative_path == "note.nom"
            )),
            "restore_document_version replacing entity ID must emit EntityCreated for restored ID: {restore_events:?}"
        );
        let _ = fs::remove_dir_all(&vault_directory);
    }

    #[cfg(unix)]
    #[test]
    fn apply_sync_write_via_same_inode_alias_updates_canonical_indexed_path_on_disk() {
        let vault_directory = unique_temp_vault("sync-write-alias-disk");
        let rulesets = CompiledRegistry::empty();
        let (mut open_vault, _) =
            OpenVault::open(vault_directory.to_str().expect("utf8"), &[], &rulesets)
                .expect("open vault");
        open_vault.files().set_simulate_case_insensitive_mount(true);
        let mut events = EventBus::new();
        let mut logger = LogStore::new();

        let created_sync = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::InternalApi(MutationSource::Ui),
        )
        .create_entity(
            &CreateEntityRequest {
                attributes: std::collections::BTreeMap::new(),
                blocks: Vec::new(),
                directive: "document".into(),
                fields: Vec::new(),
                relative_path: Some("Notes/SyncDoc.nom".into()),
                title: "SyncDoc".into(),
            },
            4,
            30,
        )
        .expect("create SyncDoc");
        let sync_live_revision = Revision::parse(&created_sync.revision).expect("parse revision");
        fs::create_dir_all(vault_directory.join("notes")).expect("create lowercase notes dir");
        fs::hard_link(
            vault_directory.join("Notes/SyncDoc.nom"),
            vault_directory.join("notes/syncdoc.nom"),
        )
        .expect("hard-link same inode alias");

        let replacement_bytes = b"NOM 1.0.0\n\ndocument 2sYnCrEp02 2026-12-06T00:00:02Z {\n}\n";
        let sync_outcome = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::Sync,
        )
        .apply_sync_write(
            "notes/syncdoc.nom",
            replacement_bytes,
            Some(&sync_live_revision),
        )
        .expect("sync write via aliased path");
        assert_eq!(sync_outcome.relative_path, "Notes/SyncDoc.nom");
        assert_eq!(
            fs::read(vault_directory.join("Notes/SyncDoc.nom")).expect("read canonical file"),
            replacement_bytes,
            "Stage 3 must commit bytes to canonical indexed Notes/SyncDoc.nom on disk"
        );
        let _ = fs::remove_dir_all(&vault_directory);
    }

    #[test]
    fn apply_sync_write_replacing_entity_id_at_same_path_emits_entity_deleted_and_created() {
        let vault_directory = unique_temp_vault("sync-write-replace-events");
        let rulesets = CompiledRegistry::empty();
        let (mut open_vault, _) =
            OpenVault::open(vault_directory.to_str().expect("utf8"), &[], &rulesets)
                .expect("open vault");
        let mut events = EventBus::new();
        let mut logger = LogStore::new();

        let created = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::InternalApi(MutationSource::Ui),
        )
        .create_entity(
            &CreateEntityRequest {
                attributes: std::collections::BTreeMap::new(),
                blocks: Vec::new(),
                directive: "document".into(),
                fields: Vec::new(),
                relative_path: Some("notes/doc.nom".into()),
                title: "doc".into(),
            },
            4,
            30,
        )
        .expect("create E1");
        let original_id = created.file.entity.id.clone();
        let revision_one = Revision::parse(&created.revision).expect("parse revision 1");
        let sequence_before = events.current_seq();

        let replacement_bytes = b"NOM 1.0.0\n\ndocument 2nEwId0002 2026-12-06T00:00:02Z {\n}\n";
        let _ = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::Sync,
        )
        .apply_sync_write("notes/doc.nom", replacement_bytes, Some(&revision_one))
        .expect("sync write replacing entity id");

        let emitted = events_since(&events, sequence_before).expect("replay sync write events");
        assert!(
            emitted.iter().any(|envelope| matches!(
                &envelope.event,
                CoreEvent::EntityDeleted {
                    entity_id,
                    relative_path,
                } if entity_id == &original_id && relative_path == "notes/doc.nom"
            )),
            "apply_sync_write replacing entity ID must emit EntityDeleted for evicted ID: {emitted:?}"
        );
        assert!(
            emitted.iter().any(|envelope| matches!(
                &envelope.event,
                CoreEvent::EntityCreated {
                    entity_id,
                    relative_path,
                    ..
                } if entity_id == "2nEwId0002" && relative_path == "notes/doc.nom"
            )),
            "apply_sync_write replacing entity ID must emit EntityCreated for new ID: {emitted:?}"
        );
        let _ = fs::remove_dir_all(&vault_directory);
    }

    #[cfg(unix)]
    #[test]
    fn delete_vault_file_does_not_delete_wrong_file_for_hard_link_in_case_differing_parent() {
        let vault_directory = unique_temp_vault("case-parent-hardlink-delete");
        let rulesets = CompiledRegistry::empty();
        let (mut open_vault, _) =
            OpenVault::open(vault_directory.to_str().expect("utf8"), &[], &rulesets)
                .expect("open vault");
        let mut events = EventBus::new();
        let mut logger = LogStore::new();

        let created = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::InternalApi(MutationSource::Ui),
        )
        .create_entity(
            &CreateEntityRequest {
                attributes: std::collections::BTreeMap::new(),
                blocks: Vec::new(),
                directive: "document".into(),
                fields: Vec::new(),
                relative_path: Some("notes/shared.nom".into()),
                title: "shared".into(),
            },
            4,
            30,
        )
        .expect("create notes/shared.nom");

        fs::create_dir_all(vault_directory.join("Notes")).expect("create Notes dir");
        fs::hard_link(
            vault_directory.join("notes/shared.nom"),
            vault_directory.join("Notes/shared.nom"),
        )
        .expect("hard link across case-differing parent directories");

        let _ = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::InternalApi(MutationSource::Ui),
        )
        .delete_vault_file("Notes/shared.nom", None)
        .expect("delete Notes/shared.nom");

        assert!(
            !vault_directory.join("Notes/shared.nom").exists(),
            "requested target Notes/shared.nom must be deleted"
        );
        assert!(
            vault_directory.join("notes/shared.nom").is_file(),
            "distinct indexed file notes/shared.nom must remain untouched on disk"
        );
        assert_eq!(
            open_vault
                .index()
                .find_relative_path(&created.file.entity.id)
                .expect("lookup indexed entity")
                .map(|path| path.as_str().to_owned()),
            Some("notes/shared.nom".to_owned()),
            "distinct indexed entity notes/shared.nom must remain indexed in SQLite"
        );

        let _ = fs::remove_dir_all(&vault_directory);
    }

    #[test]
    fn apply_sync_write_succeeds_when_sqlite_has_stale_dirty_row_for_moved_or_deleted_entity() {
        let vault_directory = unique_temp_vault("sync-write-stale-dirty");
        let rulesets = CompiledRegistry::empty();
        let (mut open_vault, _) =
            OpenVault::open(vault_directory.to_str().expect("utf8"), &[], &rulesets)
                .expect("open vault");
        let mut events = EventBus::new();
        let mut logger = LogStore::new();

        // Scenario 1: Local external move (or Stage 4 failure) left SQLite pointing at stale a.nom
        // while only b.nom exists on disk.
        let created_moved = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::InternalApi(MutationSource::Ui),
        )
        .create_entity(
            &CreateEntityRequest {
                attributes: std::collections::BTreeMap::new(),
                blocks: Vec::new(),
                directive: "document".into(),
                fields: Vec::new(),
                relative_path: Some("a.nom".into()),
                title: "a".into(),
            },
            4,
            30,
        )
        .expect("create a.nom");
        let moved_id = created_moved.file.entity.id.clone();
        let moved_live_rev = Revision::parse(&created_moved.revision).expect("parse rev");
        fs::rename(vault_directory.join("a.nom"), vault_directory.join("b.nom"))
            .expect("rename a.nom -> b.nom on disk");

        let merged = format!("NOM 1.0.0\n\ndocument {moved_id} 2026-12-06T00:00:05Z {{\n}}\n");
        let move_outcome = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::Sync,
        )
        .apply_sync_write("b.nom", merged.as_bytes(), Some(&moved_live_rev))
        .expect("sync write to sole live path b.nom must not fail with false DuplicateEntityId");
        assert_eq!(move_outcome.relative_path, "b.nom");
        assert_eq!(
            open_vault
                .index()
                .find_relative_path(&moved_id)
                .expect("lookup moved_id")
                .map(|path| path.as_str().to_owned()),
            Some("b.nom".to_owned())
        );

        // Scenario 2: Local external delete left SQLite pointing at stale c.nom while remote
        // relocated the same entity ID to d.nom.
        let created_deleted = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::InternalApi(MutationSource::Ui),
        )
        .create_entity(
            &CreateEntityRequest {
                attributes: std::collections::BTreeMap::new(),
                blocks: Vec::new(),
                directive: "document".into(),
                fields: Vec::new(),
                relative_path: Some("c.nom".into()),
                title: "c".into(),
            },
            4,
            30,
        )
        .expect("create c.nom");
        let deleted_id = created_deleted.file.entity.id.clone();
        fs::remove_file(vault_directory.join("c.nom")).expect("delete c.nom externally");

        let remote_relocated =
            format!("NOM 1.0.0\n\ndocument {deleted_id} 2026-12-06T00:00:06Z {{\n}}\n");
        let create_outcome = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::Sync,
        )
        .apply_sync_write("d.nom", remote_relocated.as_bytes(), None)
        .expect("sync create at d.nom must not fail with false DuplicateEntityId");
        assert_eq!(create_outcome.relative_path, "d.nom");
        assert_eq!(
            open_vault
                .index()
                .find_relative_path(&deleted_id)
                .expect("lookup deleted_id")
                .map(|path| path.as_str().to_owned()),
            Some("d.nom".to_owned())
        );

        // Scenario 3: Genuine live duplicate on disk must still be rejected.
        let duplicate_payload =
            format!("NOM 1.0.0\n\ndocument {deleted_id} 2026-12-06T00:00:07Z {{\n}}\n");
        let duplicate_result = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::Sync,
        )
        .apply_sync_write("e.nom", duplicate_payload.as_bytes(), None);
        assert!(
            matches!(duplicate_result, Err(CoreError::DuplicateEntityId)),
            "live duplicate entity on disk must still return DuplicateEntityId: {duplicate_result:?}"
        );

        let _ = fs::remove_dir_all(&vault_directory);
    }

    #[test]
    fn restore_document_version_succeeds_when_sqlite_has_stale_row_for_parsed_entity_id() {
        let vault_directory = unique_temp_vault("restore-stale-row");
        let rulesets = CompiledRegistry::empty();
        let (mut open_vault, _) =
            OpenVault::open(vault_directory.to_str().expect("utf8"), &[], &rulesets)
                .expect("open vault");
        let mut events = EventBus::new();
        let mut logger = LogStore::new();
        let policy = HistoryRetentionPolicy {
            enabled: true,
            ..HistoryRetentionPolicy::default()
        };

        let created = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::InternalApi(MutationSource::Ui),
        )
        .create_entity(
            &CreateEntityRequest {
                attributes: std::collections::BTreeMap::new(),
                blocks: Vec::new(),
                directive: "document".into(),
                fields: Vec::new(),
                relative_path: Some("ghost.nom".into()),
                title: "ghost".into(),
            },
            4,
            30,
        )
        .expect("create ghost.nom");
        let parsed_id = created.file.entity.id.clone();

        // Capture snapshot whose metadata entity_id differs from the parsed .nom entity ID.
        let snapshot_bytes =
            format!("NOM 1.0.0\n\ndocument {parsed_id} 2026-12-06T00:00:08Z {{\n}}\n").into_bytes();
        let snapshot_revision = Revision::from_bytes(&snapshot_bytes).into_string();
        let captured = {
            let (_files, _index, history) = open_vault.parts_mut();
            history
                .record_snapshot_at(
                    HistoryCaptureInput {
                        bytes: snapshot_bytes,
                        change_group_id: None,
                        entity_id: Some("9mEtAoThEr".to_owned()),
                        operation: "save_raw_nom".to_owned(),
                        origin: HistoryOrigin::User,
                        path: "restored.nom".to_owned(),
                        previous_revision: snapshot_revision,
                        resulting_revision: None,
                    },
                    &policy,
                    NomUtcTimestamp::parse_strict("2026-12-06T00:00:08Z").expect("timestamp"),
                )
                .expect("record snapshot")
                .expect("captured entry")
        };

        // While ghost.nom still exists live on disk, restoring parsed_id to restored.nom must reject.
        let live_conflict = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::restore(MutationSource::Ui),
        )
        .with_history_policy(policy.clone())
        .restore_document_version(&HistoryRestoreRequest {
            entry_id: captured.entry_id.clone(),
            expected_revision: None,
        });
        assert!(
            matches!(live_conflict, Err(CoreError::DuplicateEntityId)),
            "live duplicate on disk must still reject history restore: {live_conflict:?}"
        );

        // Remove ghost.nom on disk without reconciling SQLite so SQLite holds a stale row.
        fs::remove_file(vault_directory.join("ghost.nom")).expect("remove ghost.nom externally");
        let restored = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::restore(MutationSource::Ui),
        )
        .with_history_policy(policy)
        .restore_document_version(&HistoryRestoreRequest {
            entry_id: captured.entry_id,
            expected_revision: None,
        })
        .expect("restore must ignore stale SQLite row when ghost.nom is absent on disk");
        assert_eq!(restored.relative_path, "restored.nom");
        assert_eq!(
            open_vault
                .index()
                .find_relative_path(&parsed_id)
                .expect("lookup parsed_id")
                .map(|path| path.as_str().to_owned()),
            Some("restored.nom".to_owned())
        );

        let _ = fs::remove_dir_all(&vault_directory);
    }

    #[test]
    fn create_entity_into_case_differing_existing_parent_folder_stays_synced_on_case_insensitive_fs(
    ) {
        let vault_directory = unique_temp_vault("case-parent-create-delete");
        let rulesets = CompiledRegistry::empty();
        let (mut open_vault, _) =
            OpenVault::open(vault_directory.to_str().expect("utf8"), &[], &rulesets)
                .expect("open vault");
        let mut events = EventBus::new();
        let mut logger = LogStore::new();

        let _ = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::InternalApi(MutationSource::Ui),
        )
        .create_folder("Notes")
        .expect("create Notes");

        let created = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::InternalApi(MutationSource::Ui),
        )
        .create_entity(
            &CreateEntityRequest {
                attributes: std::collections::BTreeMap::new(),
                blocks: Vec::new(),
                directive: "document".into(),
                fields: Vec::new(),
                relative_path: Some("notes/alpha.nom".into()),
                title: "alpha".into(),
            },
            4,
            30,
        )
        .expect("create entity under case-differing parent");

        if vault_directory.join("Notes/alpha.nom").exists()
            && !FileStore::is_same_physical_file(
                &vault_directory.join("Notes"),
                &vault_directory.join("other_nonexistent"),
            )
        {
            assert_eq!(created.relative_path, "Notes/alpha.nom");
            let deleted = MutationCoordinator::new(
                &mut open_vault,
                &rulesets,
                &mut events,
                &mut logger,
                1,
                MutationOrigin::InternalApi(MutationSource::Ui),
            )
            .delete_folder("Notes", true)
            .expect("delete Notes recursively");
            assert_eq!(deleted.deleted_entity_count, 1);
            assert_eq!(
                open_vault
                    .index()
                    .find_relative_path(&created.file.entity.id)
                    .expect("lookup deleted entity"),
                None
            );
        }

        let _ = fs::remove_dir_all(&vault_directory);
    }

    #[cfg(unix)]
    #[test]
    fn mutation_paths_canonicalize_existing_parent_folder_casing_under_case_insensitive_fs() {
        use std::os::unix::fs::symlink;

        use stratomicon_plugin::{ResolvedSyncRules, SyncRuleSpec};

        let vault_directory = unique_temp_vault("case-parent-all-mutations");
        let rulesets = CompiledRegistry::empty();
        let (mut open_vault, _) =
            OpenVault::open(vault_directory.to_str().expect("utf8"), &[], &rulesets)
                .expect("open vault");
        open_vault
            .files()
            .set_simulate_case_insensitive_parent_lookup(true);
        let mut events = EventBus::new();
        let mut logger = LogStore::new();
        let policy = HistoryRetentionPolicy {
            enabled: true,
            ..HistoryRetentionPolicy::default()
        };

        let _ = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::InternalApi(MutationSource::Ui),
        )
        .create_folder("Notes")
        .expect("create Notes");
        let _ = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::InternalApi(MutationSource::Ui),
        )
        .create_folder("Archive")
        .expect("create Archive");

        // 1. create_entity under lowercase "notes/alpha.nom" -> canonicalizes to "Notes/alpha.nom".
        let created = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::InternalApi(MutationSource::Ui),
        )
        .create_entity(
            &CreateEntityRequest {
                attributes: std::collections::BTreeMap::new(),
                blocks: Vec::new(),
                directive: "document".into(),
                fields: Vec::new(),
                relative_path: Some("notes/alpha.nom".into()),
                title: "alpha".into(),
            },
            4,
            30,
        )
        .expect("create_entity");
        assert_eq!(created.relative_path, "Notes/alpha.nom");

        // 2. move_entity into lowercase "archive/moved.nom" -> canonicalizes to "Archive/moved.nom".
        let moved_entity = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::InternalApi(MutationSource::Ui),
        )
        .move_entity(&created.file.entity.id, "archive/moved.nom", None)
        .expect("move_entity");
        assert_eq!(moved_entity.relative_path, "Archive/moved.nom");

        // 3. copy_vault_file (.nom) into "notes/copied.nom" -> canonicalizes to "Notes/copied.nom".
        let copied_nom = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::InternalApi(MutationSource::Ui),
        )
        .copy_vault_file("Archive/moved.nom", "notes/copied.nom", 4)
        .expect("copy_vault_file nom");
        assert_eq!(copied_nom.relative_path, "Notes/copied.nom");

        // 4. create_binary_vault_file into "notes/pic.bin" -> canonicalizes to "Notes/pic.bin".
        let created_bin = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::InternalApi(MutationSource::Ui),
        )
        .create_binary_vault_file("notes/pic.bin", &[1_u8, 2, 3, 4])
        .expect("create_binary_vault_file");
        assert_eq!(created_bin.relative_path, "Notes/pic.bin");

        // 5. create_raw_text_file into "notes/readme.txt" -> canonicalizes to "Notes/readme.txt".
        let created_text = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::InternalApi(MutationSource::Ui),
        )
        .create_raw_text_file(
            "notes/readme.txt",
            "hello\n",
            ResolvedSyncRules {
                plugin_id: None,
                rules: SyncRuleSpec::default(),
            },
        )
        .expect("create_raw_text_file");
        assert_eq!(created_text.relative_path, "Notes/readme.txt");

        // 6. create_folder into "notes/Child" -> canonicalizes to "Notes/Child" and emits FolderCreated.
        let seq_before_folder = events.current_seq();
        let folders = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::InternalApi(MutationSource::Ui),
        )
        .create_folder("notes/Child")
        .expect("create_folder");
        assert!(folders.iter().any(|folder| folder == "Notes/Child"));
        let folder_events = events_since(&events, seq_before_folder).expect("folder events");
        assert!(folder_events.iter().any(|envelope| matches!(
            &envelope.event,
            CoreEvent::FolderCreated { relative_path } if relative_path == "Notes/Child"
        )));

        // 7. move_vault_file (non-.nom) into "archive/readme.txt" -> canonicalizes to "Archive/readme.txt".
        let moved_text = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::InternalApi(MutationSource::Ui),
        )
        .move_vault_file("Notes/readme.txt", "archive/readme.txt", None)
        .expect("move_vault_file");
        assert_eq!(moved_text.new_relative_path, "Archive/readme.txt");

        // 8. apply_sync_conflict_copy_write into "notes/conflict.nom" -> canonicalizes to "Notes/conflict.nom".
        let conflict_outcome = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::Sync,
        )
        .apply_sync_conflict_copy_write(
            "notes/conflict.nom",
            b"NOM 1.0.0\n\ndocument 3cOnFlIc01 2026-12-06T00:00:01Z {\n}\n",
            4,
            None,
        )
        .expect("apply_sync_conflict_copy_write");
        assert_eq!(conflict_outcome.relative_path, "Notes/conflict.nom");

        // 9. apply_sync_write (create branch) into "notes/synced.nom" -> canonicalizes to "Notes/synced.nom".
        let sync_created = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::Sync,
        )
        .apply_sync_write(
            "notes/synced.nom",
            b"NOM 1.0.0\n\ndocument 4sYnCcRe01 2026-12-06T00:00:01Z {\n}\n",
            None,
        )
        .expect("apply_sync_write create");
        assert_eq!(sync_created.relative_path, "Notes/synced.nom");

        // 10. restore_document_version (create branch) targeting "notes/restored.nom" -> "Notes/restored.nom".
        let restore_bytes =
            b"NOM 1.0.0\n\ndocument 5rEsToRe01 2026-12-06T00:00:01Z {\n}\n".to_vec();
        let restore_rev = Revision::from_bytes(&restore_bytes).into_string();
        let captured = {
            let (_files, _index, history) = open_vault.parts_mut();
            history
                .record_snapshot_at(
                    HistoryCaptureInput {
                        bytes: restore_bytes,
                        change_group_id: None,
                        entity_id: Some("5rEsToRe01".to_owned()),
                        operation: "delete_entity".to_owned(),
                        origin: HistoryOrigin::User,
                        path: "notes/restored.nom".to_owned(),
                        previous_revision: restore_rev,
                        resulting_revision: None,
                    },
                    &policy,
                    NomUtcTimestamp::parse_strict("2026-12-06T00:00:02Z").expect("timestamp"),
                )
                .expect("record restore snapshot")
                .expect("entry")
        };
        let restored = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::restore(MutationSource::Ui),
        )
        .with_history_policy(policy)
        .restore_document_version(&HistoryRestoreRequest {
            entry_id: captured.entry_id,
            expected_revision: None,
        })
        .expect("restore_document_version create");
        assert_eq!(restored.relative_path, "Notes/restored.nom");

        // Deleting Notes recursively must delete all 4 SQLite entities created under "notes/*" with 0 ghosts.
        let deleted_notes = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::InternalApi(MutationSource::Ui),
        )
        .delete_folder("Notes", true)
        .expect("delete Notes recursively");
        assert_eq!(deleted_notes.deleted_entity_count, 4);
        assert_eq!(
            open_vault.index().get_stats().expect("stats").entity_count,
            1,
            "only Archive/moved.nom should remain indexed after deleting Notes"
        );

        // Symlinked ancestor must still be rejected cleanly (never followed or rewritten).
        let outside = unique_temp_vault("case-parent-symlink-outside");
        symlink(&outside, vault_directory.join("EscapeLink")).expect("symlink ancestor");
        let symlink_attempt = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::InternalApi(MutationSource::Ui),
        )
        .create_entity(
            &CreateEntityRequest {
                attributes: std::collections::BTreeMap::new(),
                blocks: Vec::new(),
                directive: "document".into(),
                fields: Vec::new(),
                relative_path: Some("EscapeLink/bad.nom".into()),
                title: "bad".into(),
            },
            4,
            30,
        );
        assert!(
            matches!(symlink_attempt, Err(CoreError::InvalidRelativeVaultPath)),
            "symlinked parent must be rejected: {symlink_attempt:?}"
        );

        // On case-sensitive Linux (simulation disabled), Notes/ and notes/ stay distinct.
        open_vault
            .files()
            .set_simulate_case_insensitive_parent_lookup(false);
        let _ = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::InternalApi(MutationSource::Ui),
        )
        .create_folder("Distinct")
        .expect("create Distinct");
        let distinct_lower = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::InternalApi(MutationSource::Ui),
        )
        .create_entity(
            &CreateEntityRequest {
                attributes: std::collections::BTreeMap::new(),
                blocks: Vec::new(),
                directive: "document".into(),
                fields: Vec::new(),
                relative_path: Some("distinct/separate.nom".into()),
                title: "separate".into(),
            },
            4,
            30,
        )
        .expect("create distinct/separate.nom on case-sensitive FS");
        assert_eq!(distinct_lower.relative_path, "distinct/separate.nom");

        let _ = fs::remove_dir_all(&outside);
        let _ = fs::remove_dir_all(&vault_directory);
    }

    #[cfg(unix)]
    #[test]
    fn restore_fallback_entity_id_snapshot_normalizes_same_inode_case_alias_to_live_path() {
        let vault_directory = unique_temp_vault("restore-fallback-case-alias");
        let rulesets = CompiledRegistry::empty();
        let (mut open_vault, _) =
            OpenVault::open(vault_directory.to_str().expect("utf8"), &[], &rulesets)
                .expect("open vault");
        open_vault.files().set_simulate_case_insensitive_mount(true);
        let mut events = EventBus::new();
        let mut logger = LogStore::new();
        let policy = HistoryRetentionPolicy {
            enabled: true,
            ..HistoryRetentionPolicy::default()
        };

        let created = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::InternalApi(MutationSource::Ui),
        )
        .with_history_policy(policy.clone())
        .create_entity(
            &CreateEntityRequest {
                attributes: std::collections::BTreeMap::new(),
                blocks: Vec::new(),
                directive: "document".into(),
                fields: Vec::new(),
                relative_path: Some("Notes/CaseTarget.nom".into()),
                title: "CaseTarget".into(),
            },
            4,
            30,
        )
        .expect("create Notes/CaseTarget.nom");
        let entity_id = created.file.entity.id.clone();

        fs::create_dir_all(vault_directory.join("notes")).expect("create lowercase notes dir");
        fs::hard_link(
            vault_directory.join("Notes/CaseTarget.nom"),
            vault_directory.join("notes/casetarget.nom"),
        )
        .expect("hard-link same inode alias");

        let snapshot_bytes =
            format!("NOM 1.0.0\n\ndocument {entity_id} 2026-12-06T00:00:05Z {{\n}}\n").into_bytes();
        let snapshot_revision = Revision::from_bytes(&snapshot_bytes).into_string();
        let captured = {
            let (_files, _index, history) = open_vault.parts_mut();
            history
                .record_snapshot_at(
                    HistoryCaptureInput {
                        bytes: snapshot_bytes,
                        change_group_id: None,
                        entity_id: None,
                        operation: "save_raw_nom_file".to_owned(),
                        origin: HistoryOrigin::User,
                        path: "notes/casetarget.nom".to_owned(),
                        previous_revision: snapshot_revision,
                        resulting_revision: None,
                    },
                    &policy,
                    NomUtcTimestamp::parse_strict("2026-12-06T00:00:06Z").expect("timestamp"),
                )
                .expect("record snapshot")
                .expect("captured entry")
        };

        let restored = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::restore(MutationSource::Ui),
        )
        .with_history_policy(policy)
        .restore_document_version(&HistoryRestoreRequest {
            entry_id: captured.entry_id,
            expected_revision: Some(created.revision),
        })
        .expect("fallback entity-id snapshot must still normalize same-inode case alias");
        assert_eq!(restored.relative_path, "Notes/CaseTarget.nom");
        assert_eq!(restored.entity_id.as_deref(), Some(entity_id.as_str()));

        let _ = fs::remove_dir_all(&vault_directory);
    }

    #[test]
    fn stage_four_failed_logs_index_failure_even_when_index_is_already_dirty() {
        let vault_directory = unique_temp_vault("stage4-failed-already-dirty");
        let rulesets = CompiledRegistry::empty();
        let (mut open_vault, _) =
            OpenVault::open(vault_directory.to_str().expect("utf8"), &[], &rulesets)
                .expect("open vault");
        let mut events = EventBus::new();
        let mut logger = LogStore::new();
        logger.configure_from_settings(true, crate::logging::LogLevel::Debug, true);

        // Pre-dirty the index so a subsequent Stage4Outcome::Failed produces no health transition.
        let prior_token = open_vault
            .index_mut()
            .health_tracker_mut()
            .mark_pending_commit(&DirtyLedgerScope::SinglePath("AlreadyDirty.nom".to_owned()));
        let _ = open_vault
            .index_mut()
            .health_tracker_mut()
            .record_commit_index_failure(prior_token, false, "prior error".to_owned());
        assert_eq!(open_vault.index().health_status(), IndexHealthStatus::Dirty);

        let mut coordinator = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::external_reconciliation(MutationSource::FileWatcher),
        );
        let outcome: Result<crate::nom::IndexStats, CoreError> = coordinator
            .run_five_stage_pipeline(
                MutationKind::ExternalReconciliation,
                &RevisionCheck::ExternalReconciliation,
                |_files, _index, _rulesets| {
                    Ok(PreparedStage::new(
                        "SecondFail.nom".to_owned(),
                        ObservedRevision::absent(),
                        (),
                    )
                    .with_dirty_scope(DirtyLedgerScope::SinglePath("SecondFail.nom".to_owned())))
                },
                |_files, ()| Ok(PersistedStage::no_disk_commit(())),
                |_files, _index, _rulesets, ()| Stage4Outcome::Failed(CoreError::IndexDegraded),
                |_sink, _output| {},
            );
        assert!(matches!(outcome, Err(CoreError::IndexDegraded)));

        let snapshot = logger.snapshot();
        assert!(
            snapshot.lines.iter().any(|line| {
                line.event.as_deref() == Some("index.stage4_update_failed")
                    && line.fields.get("target").map(String::as_str) == Some("SecondFail.nom")
                    && line.fields.get("error_code").map(String::as_str) == Some("index_degraded")
            }),
            "Stage4Outcome::Failed must log index.stage4_update_failed even when already Dirty"
        );

        let _ = fs::remove_dir_all(&vault_directory);
    }
}
