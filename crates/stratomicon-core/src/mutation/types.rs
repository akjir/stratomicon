// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Typed mutation classification, origin attribution, optimistic-concurrency enforcement
//! ([`OptimisticRevisionGuard`], [`RevisionCheck`], [`ObservedRevision`]), and commit-point /
//! index-health observer hooks (Step 04) for [`super::coordinator::MutationCoordinator`].

use crate::error::CoreError;
use crate::events::MutationSource;
use crate::revision::Revision;

/// Categorizes the semantic validation and persistence rules enforced by [`super::coordinator::MutationCoordinator`].
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub(crate) enum MutationKind {
    /// External filesystem or sync change reconciled into `SQLite` and `EventBus` without rewriting disk.
    ExternalReconciliation,
    /// Deliberate raw `.nom` edit preserving raw-editor rules (Layer-1-gated or syntax-tolerant, non-blocking Layer 2).
    RawNomEdit,
    /// Deliberate raw non-`.nom` UTF-8 text edit persisted verbatim without reformatting.
    RawTextEdit,
    /// Structural file or folder lifecycle mutation (copy, move, rename, delete, folder create).
    StructuralPathOperation,
    /// Canonical structured `.nom` entity create or save (Layer 1 + `NOM Sync 1.0.0` + Layer 2 write gate).
    StructuredNom,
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

    /// Returns the public wire [`MutationSource`] stamped on emitted [`crate::events::CoreEventEnvelope`]s.
    #[must_use]
    pub(crate) const fn event_source(self) -> MutationSource {
        match self {
            Self::ExternalReconciliation(source)
            | Self::InternalApi(source)
            | Self::Plugin { source } => source,
            Self::Mcp => MutationSource::Mcp,
            Self::Sync => MutationSource::Sync,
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
            RevisionCheck::Exact(expected) | RevisionCheck::OptionalExact(Some(expected)) => {
                verify_exact_revision(target_path, expected, observed)
            }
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

/// Lifecycle hook observing the Stage 3 (`FileStore`) commit point and Stage 4 (`IndexService`) outcome.
///
/// Step 02 installs [`NoopIndexHealthObserver`]. Step 04 will connect `IndexHealthStatus` state
/// transitions (`Current` / `Dirty` / `Rebuilding` / `Degraded`) and crash-recovery tracking here.
pub(crate) trait IndexHealthObserver {
    /// Called immediately after Stage 3 (`FileStore`) commits a physical write or path mutation to disk.
    fn on_disk_committed(&mut self, kind: MutationKind, target_path: &str);

    /// Called when Stage 4 (`IndexService`) fails after Stage 3 already executed.
    fn on_index_update_failed(&mut self, kind: MutationKind, target_path: &str, error: &CoreError);

    /// Called after Stage 4 (`IndexService`) completes cleanly.
    fn on_index_updated(&mut self, kind: MutationKind, target_path: &str);
}

/// Default Step 02 Stage 3/4 observer performing no extra state transitions.
#[derive(Clone, Copy, Debug, Default)]
pub(crate) struct NoopIndexHealthObserver;

impl IndexHealthObserver for NoopIndexHealthObserver {
    fn on_disk_committed(&mut self, _kind: MutationKind, _target_path: &str) {}

    fn on_index_update_failed(
        &mut self,
        _kind: MutationKind,
        _target_path: &str,
        _error: &CoreError,
    ) {
    }

    fn on_index_updated(&mut self, _kind: MutationKind, _target_path: &str) {}
}

/// Output produced by Stage 1 (Prepare & Validate) carrying the validated plan and revision snapshot.
pub(crate) struct PreparedStage<T> {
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
            observed_revision,
            payload,
            target_path,
        }
    }
}

/// Output produced by Stage 3 (`FileStore`) indicating whether a physical disk commit occurred.
pub(crate) struct PersistedStage<T> {
    /// True when Stage 3 mutated files or directories on disk (`false` for no-ops and external reconciliation).
    pub(crate) committed_to_disk: bool,
    /// Stage 3 result passed into Stage 4 (`IndexService`).
    pub(crate) payload: T,
}

impl<T> PersistedStage<T> {
    /// Marks Stage 3 as having committed a physical mutation on disk via [`crate::storage::files::FileStore`].
    #[must_use]
    pub(crate) const fn committed(payload: T) -> Self {
        Self {
            committed_to_disk: true,
            payload,
        }
    }

    /// Marks Stage 3 as a deliberate disk no-op (for example no-op moves or external reconciliation).
    #[must_use]
    pub(crate) const fn no_disk_commit(payload: T) -> Self {
        Self {
            committed_to_disk: false,
            payload,
        }
    }
}
