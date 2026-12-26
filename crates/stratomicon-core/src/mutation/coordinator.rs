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

use stratomicon_library::NomUtcTimestamp;
use stratomicon_ruleset::CompiledRegistry;

use crate::error::CoreError;
use crate::events::{CoreEvent, EventBus};
use crate::history::{HistoryCaptureInput, HistoryRetentionPolicy, HistoryStore};
use crate::index_health::{IndexHealthSnapshot, IndexHealthStatus};
use crate::logging::{LogLevel, LogSource, LogStore, LogSubsystem};
use crate::services::telemetry::EventLogSink;
use crate::storage::files::FileStore;
use crate::storage::index::{IndexService, PendingCommitToken};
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

impl<R: RevisionGuard, H: IndexHealthObserver> MutationCoordinator<'_, R, H> {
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

    /// Returns true when local version history capture is enabled and `relative_path` is not excluded.
    #[must_use]
    pub(super) fn should_capture_history(&self, relative_path: &str) -> bool {
        self.history_policy.enabled && !self.history_policy.is_path_excluded(relative_path)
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
        // Stage 1: Prepare & Validate (read-only; zero disk, index, or event side effects).
        let prepared = prepare(self.files, self.index, self.rulesets)?;

        // Stage 2: Revision Check (strict optimistic-concurrency verification before disk writes).
        self.revision_guard.verify(
            kind,
            self.origin,
            &prepared.target_path,
            revision_check,
            &prepared.observed_revision,
        )?;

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
        let persisted = match persist(self.files, prepared.payload) {
            Ok(persisted) => persisted,
            Err(stage3_error) => {
                self.index_observer
                    .on_disk_commit_aborted(self.index.health_tracker_mut(), pending_token);
                return Err(stage3_error);
            }
        };
        if persisted.committed_to_disk {
            self.index_observer
                .on_disk_committed(kind, &prepared.target_path);
        }

        // Post-Stage-3 local version history capture (strictly fault-isolated from disk commit).
        let (captured_history_entry_id, history_capture_error) = if persisted.committed_to_disk {
            if let Some(capture) = prepared.history_capture {
                let capture_input = HistoryCaptureInput {
                    bytes: capture.bytes,
                    change_group_id: capture.change_group_id,
                    entity_id: capture.entity_id,
                    operation: capture.operation,
                    origin: self.origin.history_origin(),
                    path: capture.path,
                    previous_revision: capture.previous_revision,
                    resulting_revision: persisted.resulting_revision,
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

        // Stage 4: Update SQLite via IndexService (never masks a committed Stage 3 disk write).
        let (mut output, health_change, stage4_error) =
            match update_index(self.files, self.index, self.rulesets, persisted.payload) {
                Stage4Outcome::Synced(output) => {
                    let token = if kind == MutationKind::ExternalReconciliation
                        && !prepared.dirty_scope.is_empty()
                        && self.index.health_status() == IndexHealthStatus::Dirty
                    {
                        self.index_observer.on_before_disk_commit(
                            self.index.health_tracker_mut(),
                            kind,
                            &prepared.dirty_scope,
                        )
                    } else {
                        pending_token
                    };
                    let changed = self.index_observer.on_index_updated(
                        self.index.health_tracker_mut(),
                        kind,
                        &prepared.target_path,
                        token,
                    );
                    self.index.sync_read_pool_state();
                    (output, changed, None)
                }
                Stage4Outcome::CommittedWithIndexError { error, output } => {
                    let changed = self.index_observer.on_index_update_failed(
                        self.index.health_tracker_mut(),
                        kind,
                        &prepared.target_path,
                        pending_token,
                        &error,
                    );
                    self.index.sync_read_pool_state();
                    (output, changed, Some(error))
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
                    let changed = self.index_observer.on_index_update_failed(
                        self.index.health_tracker_mut(),
                        kind,
                        &prepared.target_path,
                        token,
                        &error,
                    );
                    self.index.sync_read_pool_state();
                    if let Some(health) = changed {
                        let mut sink = EventLogSink::new(
                            self.events,
                            self.logger,
                            self.vault_epoch,
                            self.origin.event_source(),
                        );
                        log_stage4_index_failure(&mut sink, &prepared.target_path, &error, &health);
                        sink.emit(CoreEvent::IndexHealthChanged { health });
                    }
                    return Err(error);
                }
            };

        output.set_history_entry_id(captured_history_entry_id);
        output.set_index_status(self.index.health_status());

        // Stage 5: Publish structured logs, domain events, and any index-health transition.
        let mut sink = EventLogSink::new(
            self.events,
            self.logger,
            self.vault_epoch,
            self.origin.event_source(),
        );
        if let Some(error) = history_capture_error.as_ref() {
            log_history_capture_failure(&mut sink, &prepared.target_path, error);
        }
        if let Some(error) = stage4_error.as_ref() {
            let snapshot = self.index.health_snapshot();
            log_stage4_index_failure(&mut sink, &prepared.target_path, error, &snapshot);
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
            fields.insert("code".to_owned(), error.code().to_owned());
        },
    );
}

/// Logs a sanitized structured error entry when Stage 4 `SQLite` indexing fails after Stage 3 commit.
fn log_stage4_index_failure(
    sink: &mut EventLogSink<'_>,
    target_path: &str,
    error: &CoreError,
    health: &IndexHealthSnapshot,
) {
    sink.record_log_lazy(
        LogLevel::Error,
        &LogSource::CoreSubsystem(LogSubsystem::Index),
        "index.stage4_update_failed",
        None,
        |fields| {
            fields.insert("target".to_owned(), target_path.to_owned());
            fields.insert("code".to_owned(), error.code().to_owned());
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
    use stratomicon_plugin::{PluginRegistry, PluginTrustPolicy};
    use stratomicon_ruleset::{compile, CompiledRegistry, RulesetInput, RulesetOrigin};

    use crate::config::NomFormatOptions;
    use crate::error::CoreError;
    use crate::events::{
        CoreEvent, CoreEventEnvelope, EventBus, EventReplay, ExternalFileReconcileOutcome,
        MutationSource, VaultFileChangeKind,
    };
    use crate::index_health::{DirtyLedgerScope, IndexHealthSnapshot};
    use crate::logging::LogStore;
    use crate::nom::{CreateEntityRequest, RawNomSaveResult};
    use crate::revision::Revision;
    use crate::storage::index::{IndexHealthTracker, PendingCommitToken};
    use crate::storage::vault::OpenVault;

    use super::super::types::{
        IndexHealthObserver, MutationKind, MutationOrigin, ObservedRevision,
        OptimisticRevisionGuard, RevisionCheck, RevisionGuard, VaultIndexHealthObserver,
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
}
