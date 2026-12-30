// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Typed mutation classification, origin attribution, optimistic-concurrency enforcement
//! ([`OptimisticRevisionGuard`], [`RevisionCheck`], [`ObservedRevision`]), Stage 3 commit-point
//! outcomes ([`Stage4Outcome`], [`WithIndexStatus`]), and productive index-health observation
//! ([`VaultIndexHealthObserver`]) for [`super::coordinator::MutationCoordinator`].

use crate::error::CoreError;
use crate::events::MutationSource;
use crate::history::{HistoryOrigin, HistoryRestoreResult};
use crate::index_health::{DirtyLedgerScope, IndexHealthSnapshot, IndexHealthStatus};
use crate::nom::{EntityDetail, EntityMutationResult, IndexStats, RawNomSaveResult};
use crate::revision::Revision;
use crate::storage::files::{
    DeletedFolder, MovedVaultFile, RawTextFileDetail, RenamedFolder, VaultFileEntry,
};
use crate::storage::index::{
    is_structural_sqlite_error, sanitize_index_error, IndexHealthTracker, PendingCommitToken,
};

/// Categorizes the semantic validation and persistence rules enforced by [`super::coordinator::MutationCoordinator`].
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub(crate) enum MutationKind {
    /// External filesystem or sync change reconciled into `SQLite` and `EventBus` without rewriting disk.
    ExternalReconciliation,
    /// OCC-protected restoration of a captured local version history snapshot.
    HistoryRestore,
    /// Deliberate raw `.nom` edit preserving raw-editor rules (Layer-1-gated or syntax-tolerant, non-blocking Layer 2).
    RawNomEdit,
    /// Deliberate raw non-`.nom` UTF-8 text edit persisted verbatim without reformatting.
    RawTextEdit,
    /// Structural file or folder lifecycle mutation (copy, move, rename, delete, folder create).
    StructuralPathOperation,
    /// Canonical structured `.nom` entity create or save (Layer 1 + `NOM Sync 1.0.0` + Layer 2 write gate).
    StructuredNom,
    /// OCC-protected synchronization engine write (`MutationOrigin::Sync`, Layer 1 + non-blocking Layer 2).
    SyncWrite,
}

impl MutationKind {
    /// Returns a compact `snake_case` diagnostic label for structured logging.
    #[must_use]
    pub(crate) const fn as_str(self) -> &'static str {
        match self {
            Self::ExternalReconciliation => "external_reconciliation",
            Self::HistoryRestore => "history_restore",
            Self::RawNomEdit => "raw_nom_edit",
            Self::RawTextEdit => "raw_text_edit",
            Self::StructuralPathOperation => "structural_path",
            Self::StructuredNom => "structured_nom",
            Self::SyncWrite => "sync_write",
        }
    }
}

/// Identifies the initiating caller category entering [`super::coordinator::MutationCoordinator`].
///
/// Separates direct user/API calls, MCP invocations, permission-checked plugin writes, sync
/// updates, and external reconciliation while mapping deterministically to the public wire
/// [`MutationSource`] stamped on [`crate::events::CoreEventEnvelope`].
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub(crate) enum MutationOrigin {
    /// External disk change entering via reconciliation (`FileWatcher`, `Sync`, or other trigger).
    ExternalReconciliation(MutationSource),
    /// Direct internal API, UI, or HTTP REST user mutation.
    InternalApi(MutationSource),
    /// Model Context Protocol tool mutation.
    Mcp,
    /// Permission-verified plugin file or folder mutation.
    Plugin {
        /// Underlying transport source that initiated the plugin request.
        source: MutationSource,
    },
    /// Explicit local version history restore operation preserving the initiating transport source.
    Restore(MutationSource),
    /// Synchronization engine mutation.
    Sync,
}

impl MutationOrigin {
    /// Classifies an external filesystem reconciliation call tagged with `source`.
    #[must_use]
    pub(crate) const fn external_reconciliation(source: MutationSource) -> Self {
        Self::ExternalReconciliation(source)
    }

    /// Maps the active core [`MutationSource`] into an explicit [`MutationOrigin`].
    #[must_use]
    pub(crate) const fn from_active_source(source: MutationSource) -> Self {
        match source {
            MutationSource::Api | MutationSource::Core | MutationSource::Ui => {
                Self::InternalApi(source)
            }
            MutationSource::FileWatcher => Self::ExternalReconciliation(source),
            MutationSource::Mcp => Self::Mcp,
            MutationSource::Sync => Self::Sync,
        }
    }

    /// Constructs a plugin-mediated [`MutationOrigin`] preserving the active transport source.
    #[must_use]
    pub(crate) const fn plugin(source: MutationSource) -> Self {
        Self::Plugin { source }
    }

    /// Constructs a history-restore [`MutationOrigin`] preserving the active transport source.
    #[must_use]
    pub(crate) const fn restore(source: MutationSource) -> Self {
        Self::Restore(source)
    }

    /// Returns a compact `snake_case` diagnostic label for structured logging.
    #[must_use]
    pub(crate) const fn as_str(self) -> &'static str {
        match self {
            Self::ExternalReconciliation(_) => "external_reconciliation",
            Self::InternalApi(_) => "internal_api",
            Self::Mcp => "mcp",
            Self::Plugin { .. } => "plugin",
            Self::Restore(_) => "restore",
            Self::Sync => "sync",
        }
    }

    /// Returns the public wire [`MutationSource`] stamped on emitted [`crate::events::CoreEventEnvelope`]s.
    #[must_use]
    pub(crate) const fn event_source(self) -> MutationSource {
        match self {
            Self::ExternalReconciliation(source)
            | Self::InternalApi(source)
            | Self::Plugin { source }
            | Self::Restore(source) => source,
            Self::Mcp => MutationSource::Mcp,
            Self::Sync => MutationSource::Sync,
        }
    }

    /// Maps this mutation origin into the canonical [`HistoryOrigin`] recorded on local snapshots.
    #[must_use]
    pub(crate) const fn history_origin(self) -> HistoryOrigin {
        match self {
            Self::ExternalReconciliation(_) => HistoryOrigin::ExternalReconciliation,
            Self::InternalApi(_) => HistoryOrigin::User,
            Self::Mcp => HistoryOrigin::Mcp,
            Self::Plugin { .. } => HistoryOrigin::Plugin,
            Self::Restore(_) => HistoryOrigin::Restore,
            Self::Sync => HistoryOrigin::Sync,
        }
    }
}

/// Pre-commit revision snapshot observed during Stage 1 for Stage 2 optimistic-concurrency checks.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) enum ObservedRevision {
    /// Target path did not exist on disk during Stage 1 inspection.
    Absent,
    /// Target path existed as a directory or non-regular entry (not hashable as a regular file).
    ExistingNonRegular,
    /// Target regular file existed on disk with this canonical `sha256:<64-lowercase-hex>` revision.
    Present(Revision),
    /// Target regular file existed on disk, and hashing was intentionally skipped (for example
    /// `OptionalExact(None)`, `MustNotExist`, or non-`.nom` external reconciliation).
    UncheckedExisting,
}

impl ObservedRevision {
    /// Constructs a revision observation for a missing or uncreated path.
    #[must_use]
    pub(crate) const fn absent() -> Self {
        Self::Absent
    }

    /// Constructs a revision observation carrying a canonical SHA-256 [`Revision`].
    #[must_use]
    pub(crate) const fn present(revision: Revision) -> Self {
        Self::Present(revision)
    }

    /// Returns a compact diagnostic label summarizing the observed state.
    #[cfg(test)]
    #[must_use]
    pub(crate) const fn state_label(&self) -> &'static str {
        match self {
            Self::Absent => "absent",
            Self::ExistingNonRegular => "non_regular",
            Self::Present(_) => "present",
            Self::UncheckedExisting => "unchecked_existing",
        }
    }
}

/// Explicit optimistic-concurrency precondition evaluated in Stage 2 of
/// [`super::coordinator::MutationCoordinator`].
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) enum RevisionCheck {
    /// Mandatory exact SHA-256 revision match for all content-overwriting writes
    /// (`save_entity`, `save_raw_nom`, `save_raw_nom_file`, `save_raw_text_file`).
    Exact(Revision),
    /// Requires exact SHA-256 match when the target exists on disk, or requires `None` when
    /// recreating a previously deleted file (`restore_document_version`).
    ExactOrMustNotExist(Option<Revision>),
    /// Explicit reconciliation pass for externally modified files (Stage 3 never rewrites disk).
    ExternalReconciliation,
    /// Explicit structural directory mutation (`rename_folder`, `move_folder`, `delete_folder`).
    FolderMutation,
    /// Target path must not exist prior to creation (`create_entity`, `copy_vault_file`, `create_folder`).
    MustNotExist,
    /// Optional exact SHA-256 revision match for single-file/entity move or delete operations.
    OptionalExact(Option<Revision>),
}

/// Stage 2 optimistic-concurrency hook evaluated after Stage 1 validation and before Stage 3 disk writes.
pub(crate) trait RevisionGuard {
    /// Verifies `check` against the target's `observed` revision prior to disk persistence.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] to abort the mutation before Stage 3 (`FileStore`), Stage 4
    /// (`IndexService`), and Stage 5 (`EventBus`) execute.
    fn verify(
        &self,
        kind: MutationKind,
        origin: MutationOrigin,
        target_path: &str,
        check: &RevisionCheck,
        observed: &ObservedRevision,
    ) -> Result<(), CoreError>;
}

/// Authoritative Stage 2 optimistic-concurrency guard enforcing per-[`MutationKind`] revision policy
/// and strict compare-and-swap matching before any disk write executes.
#[derive(Clone, Copy, Debug, Default)]
pub(crate) struct OptimisticRevisionGuard;

impl RevisionGuard for OptimisticRevisionGuard {
    fn verify(
        &self,
        kind: MutationKind,
        _origin: MutationOrigin,
        target_path: &str,
        check: &RevisionCheck,
        observed: &ObservedRevision,
    ) -> Result<(), CoreError> {
        if !is_allowed_revision_check(kind, check) {
            return Err(CoreError::InvalidRevision);
        }

        match check {
            RevisionCheck::Exact(expected)
            | RevisionCheck::OptionalExact(Some(expected))
            | RevisionCheck::ExactOrMustNotExist(Some(expected)) => {
                verify_exact_revision(target_path, expected, observed)
            }
            RevisionCheck::ExactOrMustNotExist(None) => match observed {
                ObservedRevision::Absent => Ok(()),
                ObservedRevision::Present(current) => Err(CoreError::RevisionConflict {
                    current_revision: Some(current.as_str().to_owned()),
                    expected_revision: String::new(),
                    target: target_path.to_owned(),
                }),
                ObservedRevision::ExistingNonRegular | ObservedRevision::UncheckedExisting => {
                    Err(CoreError::RevisionConflict {
                        current_revision: None,
                        expected_revision: String::new(),
                        target: target_path.to_owned(),
                    })
                }
            },
            RevisionCheck::MustNotExist => match observed {
                ObservedRevision::Absent => Ok(()),
                ObservedRevision::ExistingNonRegular
                | ObservedRevision::Present(_)
                | ObservedRevision::UncheckedExisting => Err(CoreError::TargetPathExists),
            },
            RevisionCheck::OptionalExact(None)
            | RevisionCheck::FolderMutation
            | RevisionCheck::ExternalReconciliation => Ok(()),
        }
    }
}

/// Enforces that each [`MutationKind`] only pairs with its permitted [`RevisionCheck`] variants.
const fn is_allowed_revision_check(kind: MutationKind, check: &RevisionCheck) -> bool {
    match kind {
        MutationKind::StructuredNom => {
            matches!(check, RevisionCheck::Exact(_) | RevisionCheck::MustNotExist)
        }
        MutationKind::RawNomEdit | MutationKind::RawTextEdit => {
            matches!(check, RevisionCheck::Exact(_))
        }
        MutationKind::StructuralPathOperation => matches!(
            check,
            RevisionCheck::MustNotExist
                | RevisionCheck::OptionalExact(_)
                | RevisionCheck::FolderMutation
        ),
        MutationKind::ExternalReconciliation => {
            matches!(check, RevisionCheck::ExternalReconciliation)
        }
        MutationKind::HistoryRestore | MutationKind::SyncWrite => {
            matches!(check, RevisionCheck::ExactOrMustNotExist(_))
        }
    }
}

/// Compares `expected` against the Stage 1 [`ObservedRevision`], returning a typed conflict on mismatch.
fn verify_exact_revision(
    target_path: &str,
    expected: &Revision,
    observed: &ObservedRevision,
) -> Result<(), CoreError> {
    match observed {
        ObservedRevision::Present(current) if current == expected => Ok(()),
        ObservedRevision::Present(current) => Err(CoreError::RevisionConflict {
            current_revision: Some(current.as_str().to_owned()),
            expected_revision: expected.as_str().to_owned(),
            target: target_path.to_owned(),
        }),
        ObservedRevision::Absent
        | ObservedRevision::ExistingNonRegular
        | ObservedRevision::UncheckedExisting => Err(CoreError::RevisionConflict {
            current_revision: None,
            expected_revision: expected.as_str().to_owned(),
            target: target_path.to_owned(),
        }),
    }
}

/// Lifecycle hook observing the crash-safe Stage 3 (`FileStore`) commit bracket and Stage 4
/// (`IndexService`) outcome against [`IndexHealthTracker`].
pub(crate) trait IndexHealthObserver {
    /// Pre-marks `scope` in the durable recovery ledger immediately before Stage 3 disk commit.
    fn on_before_disk_commit(
        &mut self,
        tracker: &mut IndexHealthTracker,
        kind: MutationKind,
        scope: &DirtyLedgerScope,
    ) -> PendingCommitToken;

    /// Rolls back newly pre-marked ledger entries when Stage 3 aborts before committing to disk.
    fn on_disk_commit_aborted(
        &mut self,
        tracker: &mut IndexHealthTracker,
        token: PendingCommitToken,
    );

    /// Called immediately after Stage 3 (`FileStore`) commits a physical write or path mutation to disk.
    fn on_disk_committed(&mut self, kind: MutationKind, target_path: &str);

    /// Called after Stage 4 (`IndexService`) completes cleanly for an external reconciliation,
    /// healing only already-dirty entries in `scope` without touching clean recovery-ledger state.
    fn on_external_reconcile_synced(
        &mut self,
        tracker: &mut IndexHealthTracker,
        target_path: &str,
        scope: &DirtyLedgerScope,
    ) -> Option<IndexHealthSnapshot>;

    /// Called when Stage 4 (`IndexService`) fails after Stage 3 committed (or during reconciliation),
    /// returning `Some(snapshot)` whenever observable index health changed.
    fn on_index_update_failed(
        &mut self,
        tracker: &mut IndexHealthTracker,
        kind: MutationKind,
        target_path: &str,
        token: PendingCommitToken,
        error: &CoreError,
    ) -> Option<IndexHealthSnapshot>;

    /// Called after Stage 4 (`IndexService`) completes cleanly, removing pending/previously dirty
    /// paths and returning `Some(snapshot)` whenever observable index health changed.
    fn on_index_updated(
        &mut self,
        tracker: &mut IndexHealthTracker,
        kind: MutationKind,
        target_path: &str,
        token: PendingCommitToken,
    ) -> Option<IndexHealthSnapshot>;
}

/// Productive [`IndexHealthObserver`] driving [`IndexHealthTracker`] and the durable recovery ledger.
#[derive(Clone, Copy, Debug, Default)]
pub(crate) struct VaultIndexHealthObserver;

impl IndexHealthObserver for VaultIndexHealthObserver {
    fn on_before_disk_commit(
        &mut self,
        tracker: &mut IndexHealthTracker,
        _kind: MutationKind,
        scope: &DirtyLedgerScope,
    ) -> PendingCommitToken {
        tracker.mark_pending_commit(scope)
    }

    fn on_disk_commit_aborted(
        &mut self,
        tracker: &mut IndexHealthTracker,
        token: PendingCommitToken,
    ) {
        tracker.rollback_pending_commit(&token);
    }

    fn on_disk_committed(&mut self, _kind: MutationKind, _target_path: &str) {}

    fn on_external_reconcile_synced(
        &mut self,
        tracker: &mut IndexHealthTracker,
        _target_path: &str,
        scope: &DirtyLedgerScope,
    ) -> Option<IndexHealthSnapshot> {
        tracker.clear_synced_scope(scope)
    }

    fn on_index_update_failed(
        &mut self,
        tracker: &mut IndexHealthTracker,
        _kind: MutationKind,
        _target_path: &str,
        token: PendingCommitToken,
        error: &CoreError,
    ) -> Option<IndexHealthSnapshot> {
        let structural = is_structural_sqlite_error(error);
        if token.is_empty() && !structural {
            return None;
        }
        let sanitized = sanitize_index_error(error);
        tracker.record_commit_index_failure(token, structural, sanitized)
    }

    fn on_index_updated(
        &mut self,
        tracker: &mut IndexHealthTracker,
        _kind: MutationKind,
        _target_path: &str,
        token: PendingCommitToken,
    ) -> Option<IndexHealthSnapshot> {
        tracker.complete_commit_synced(&token)
    }
}

/// Pre-write snapshot data prepared during Stage 1 and committed to [`crate::history::HistoryStore`]
/// only after Stage 3 (`FileStore`) commits to disk.
pub(crate) struct PreparedHistoryCapture {
    /// Raw pre-write bytes read from disk during Stage 1.
    pub(crate) bytes: Vec<u8>,
    /// Optional active change group identifier (`cg-<10-base62>`).
    pub(crate) change_group_id: Option<String>,
    /// Stable 10-character Base62 `.nom` entity identifier when known.
    pub(crate) entity_id: Option<String>,
    /// Canonical mutation operation name (`save_entity`, `delete_entity`, etc.).
    pub(crate) operation: String,
    /// Normalized vault-relative path of the target file.
    pub(crate) path: String,
    /// Canonical `sha256:<64-lowercase-hex>` content revision of `bytes`.
    pub(crate) previous_revision: String,
}

/// Output produced by Stage 1 (Prepare & Validate) carrying the validated plan, revision snapshot,
/// optional local version history pre-write capture, and recovery-ledger scope.
pub(crate) struct PreparedStage<T> {
    /// Vault-relative `.nom` file path(s) or folder prefix(es) tracked across the Stage 3->4 bracket.
    pub(crate) dirty_scope: DirtyLedgerScope,
    /// Optional narrowed recovery-ledger scope healed when Stage 4 external reconciliation succeeds.
    pub(crate) heal_scope: Option<DirtyLedgerScope>,
    /// Optional pre-write file bytes to record into local version history after Stage 3 commits.
    pub(crate) history_capture: Option<PreparedHistoryCapture>,
    /// Observed target revision captured before persistence for Stage 2 verification.
    pub(crate) observed_revision: ObservedRevision,
    /// Validated Stage 1 payload passed into Stage 3 (`FileStore`).
    pub(crate) payload: T,
    /// Normalized relative vault path identifying the mutation target for observability hooks.
    pub(crate) target_path: String,
}

impl<T> PreparedStage<T> {
    /// Packages a validated Stage 1 payload together with its target path and observed revision.
    #[must_use]
    pub(crate) fn new(
        target_path: String,
        observed_revision: ObservedRevision,
        payload: T,
    ) -> Self {
        Self {
            dirty_scope: DirtyLedgerScope::None,
            heal_scope: None,
            history_capture: None,
            observed_revision,
            payload,
            target_path,
        }
    }

    /// Attaches the affected `.nom` path or folder-prefix [`DirtyLedgerScope`] to this prepared stage.
    #[must_use]
    pub(crate) fn with_dirty_scope(mut self, dirty_scope: DirtyLedgerScope) -> Self {
        self.dirty_scope = dirty_scope;
        self
    }

    /// Attaches a narrower recovery-ledger heal scope applied when external reconciliation succeeds.
    #[must_use]
    pub(crate) fn with_heal_scope(mut self, heal_scope: DirtyLedgerScope) -> Self {
        self.heal_scope = Some(heal_scope);
        self
    }

    /// Attaches an optional pre-write [`PreparedHistoryCapture`] recorded only if Stage 3 commits.
    #[must_use]
    pub(crate) fn with_history_capture(
        mut self,
        history_capture: Option<PreparedHistoryCapture>,
    ) -> Self {
        self.history_capture = history_capture;
        self
    }
}

/// Output produced by Stage 3 (`FileStore`) indicating whether a physical disk commit occurred,
/// was a deliberate disk no-op, or aborted mid-way with uncleaned on-disk leftovers.
pub(crate) enum PersistedStage<T> {
    /// Stage 3 failed after creating partial on-disk state whose rollback failed or left files
    /// behind; the pre-Stage-3 recovery-ledger scope must remain dirty and index health must
    /// transition instead of rolling back the pending ledger entry.
    AbortedWithDirtyLeftovers(CoreError),
    /// Stage 3 completed its disk phase cleanly (either committed or deliberate no-op).
    Completed {
        /// True when Stage 3 mutated files or directories on disk (`false` for no-ops and external reconciliation).
        committed_to_disk: bool,
        /// Stage 3 result passed into Stage 4 (`IndexService`).
        payload: T,
        /// Canonical `sha256:<64-lowercase-hex>` revision written to disk (`None` for deletions or folder ops).
        resulting_revision: Option<String>,
    },
}

impl<T> PersistedStage<T> {
    /// Marks Stage 3 as having aborted after partial disk writes left uncleaned files on disk.
    #[must_use]
    pub(crate) const fn aborted_with_dirty_leftovers(error: CoreError) -> Self {
        Self::AbortedWithDirtyLeftovers(error)
    }

    /// Marks Stage 3 as having committed a physical mutation on disk via [`crate::storage::files::FileStore`].
    #[must_use]
    pub(crate) const fn committed(payload: T) -> Self {
        Self::Completed {
            committed_to_disk: true,
            payload,
            resulting_revision: None,
        }
    }

    /// Marks Stage 3 as a deliberate disk no-op (for example no-op moves or external reconciliation).
    #[must_use]
    pub(crate) const fn no_disk_commit(payload: T) -> Self {
        Self::Completed {
            committed_to_disk: false,
            payload,
            resulting_revision: None,
        }
    }

    /// Stamps the resulting post-write content revision for local version history metadata.
    #[must_use]
    pub(crate) fn with_resulting_revision(mut self, revision: Option<String>) -> Self {
        if let Self::Completed {
            ref mut resulting_revision,
            ..
        } = self
        {
            *resulting_revision = revision;
        }
        self
    }
}

/// Result of Stage 4 (`IndexService` update) preserving the authoritative Stage 3 disk commit point.
pub(crate) enum Stage4Outcome<Output> {
    /// Stage 3 committed on disk while Stage 4 (`SQLite`) failed; caller receives `output` stamped
    /// with the resulting `Dirty` or `Degraded` index status and Stage 5 still emits domain events.
    CommittedWithIndexError {
        /// Underlying `SQLite` or index error recorded into logs and index health diagnostics.
        error: CoreError,
        /// Committed Stage 3 output returned to the caller instead of a misleading write error.
        output: Output,
    },
    /// Stage 4 failed without a committed Stage 3 disk write (for example external reconciliation).
    Failed(CoreError),
    /// Stage 4 synchronized `SQLite` cleanly.
    Synced(Output),
}

/// Stamps the post-Stage-4 [`IndexHealthStatus`] (and optional captured history entry ID) onto
/// mutation outputs that surface index consistency or backup snapshots.
pub(crate) trait WithIndexStatus {
    /// Records the captured backup history `entry_id` when applicable (no-op by default).
    fn set_history_entry_id(&mut self, _entry_id: Option<String>) {}

    /// Applies `status` to the mutation output before Stage 5 event publication and return.
    fn set_index_status(&mut self, status: IndexHealthStatus);
}

impl WithIndexStatus for HistoryRestoreResult {
    fn set_history_entry_id(&mut self, entry_id: Option<String>) {
        self.backup_entry_id = entry_id;
    }

    fn set_index_status(&mut self, status: IndexHealthStatus) {
        self.index_status = status;
    }
}

impl WithIndexStatus for EntityDetail {
    fn set_index_status(&mut self, status: IndexHealthStatus) {
        self.index_status = status;
        self.stats.index_status = status;
    }
}

impl WithIndexStatus for EntityMutationResult {
    fn set_index_status(&mut self, status: IndexHealthStatus) {
        self.index_status = status;
    }
}

impl WithIndexStatus for IndexStats {
    fn set_index_status(&mut self, status: IndexHealthStatus) {
        self.index_status = status;
    }
}

impl WithIndexStatus for RawNomSaveResult {
    fn set_index_status(&mut self, status: IndexHealthStatus) {
        match self {
            Self::Invalid { stats, .. } => {
                stats.index_status = status;
            }
            Self::Valid { detail } => {
                detail.set_index_status(status);
            }
        }
    }
}

impl WithIndexStatus for DeletedFolder {
    fn set_index_status(&mut self, status: IndexHealthStatus) {
        self.index_status = status;
    }
}

impl WithIndexStatus for RenamedFolder {
    fn set_index_status(&mut self, status: IndexHealthStatus) {
        self.index_status = status;
    }
}

impl WithIndexStatus for MovedVaultFile {
    fn set_index_status(&mut self, status: IndexHealthStatus) {
        self.index_status = status;
        if let Some(detail) = self.entity.as_mut() {
            detail.set_index_status(status);
        }
    }
}

impl WithIndexStatus for RawTextFileDetail {
    fn set_index_status(&mut self, _status: IndexHealthStatus) {}
}

impl WithIndexStatus for VaultFileEntry {
    fn set_index_status(&mut self, _status: IndexHealthStatus) {}
}

impl WithIndexStatus for Vec<String> {
    fn set_index_status(&mut self, _status: IndexHealthStatus) {}
}
