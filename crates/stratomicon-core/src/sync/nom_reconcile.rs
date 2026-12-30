// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Normative six-step `NOM Sync 1.0.0` Reconciler ([`reconcile_nom_files`]) and built-in
//! byte-based [`NomSyncHandler`] implementing `NOM-SYNC-004` through `NOM-SYNC-017`
//! (`docs/specs/nom-sync-spec.md`).

use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::error::Error;
use std::fmt::{Display, Formatter, Result as FmtResult};

use stratomicon_library::nom_base::model::MAX_IDENTIFIER_LENGTH;
use stratomicon_library::nom_base::{
    format_canonical_entity_fields_block, format_canonical_top_level_block, parse_nom_base_str,
    serialize_nom_base, validate_nom_base_in_memory, BlockMember, BlockNode, DeletedBlockRecord,
    EntityNode, FieldNode, FileNode, NomBaseError, NomBaseErrorCode, NOM_BASE_VERSION,
};
use stratomicon_library::{is_valid_block_id, NomUtcTimestamp, SECONDS_PER_DAY};

use crate::nom::MAX_TOMBSTONE_RETENTION_DAYS;
use crate::revision::Revision;
use crate::sync::conflict::{ConflictKind, SyncConflictBuilder, SyncConflictReport};
use crate::sync::error::SyncError;
use crate::sync::handler::{
    AcknowledgedMeta, CleanupMode, DeletionResolution, ReconcileInput, ReconcileResult, SyncHandler,
};

/// Stable handler identifier reported by [`NomSyncHandler::id`].
pub const NOM_SYNC_HANDLER_ID: &str = "nom-sync-1.0.0";

/// Outcome returned by an optional Layer 2 block-internal merge extension (`NOM-SYNC-017`).
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Layer2BlockMergeOutcome {
    /// Delegate to the rule-blind `NOM-SYNC-013` winner `W`.
    Fallback,
    /// Replace the reconciled block's `children` while preserving `(directive, id, W[id].attributes)`
    /// and `NOM-SYNC-006`.
    Merged(Vec<BlockMember>),
}

/// Optional Layer 2 block-internal merge extension invoked exclusively in Step 4 (`NOM-SYNC-013` / `NOM-SYNC-017`).
pub trait Layer2BlockMerger: Send + Sync {
    /// Attempts a pure, commutative, clock-free block-internal merge for `entity_directive` when
    /// `local_block.directive == remote_block.directive`.
    fn merge_block(
        &self,
        entity_directive: &str,
        baseline_block: Option<&BlockNode>,
        local_block: &BlockNode,
        remote_block: &BlockNode,
    ) -> Layer2BlockMergeOutcome;
}

/// Typed parameter or `NOM Base 1.0.0` error returned by [`reconcile_nom_files`].
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum NomReconcileError {
    /// Caller supplied `retention_days` outside `1..=3650` (`NOM-SYNC-007` / `NOM-SYNC-010`).
    InvalidRetentionDays,
    /// Parameter, input snapshot, timestamp overflow, or Step 6 candidate violated `NOM Base 1.0.0`.
    NomBase(NomBaseError),
}

impl Display for NomReconcileError {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        match self {
            Self::InvalidRetentionDays => {
                formatter.write_str("InvalidRetentionDays: retention_days must be in 1..=3650")
            }
            Self::NomBase(error) => Display::fmt(error, formatter),
        }
    }
}

impl Error for NomReconcileError {
    fn source(&self) -> Option<&(dyn Error + 'static)> {
        match self {
            Self::InvalidRetentionDays => None,
            Self::NomBase(error) => Some(error),
        }
    }
}

impl From<NomBaseError> for NomReconcileError {
    fn from(error: NomBaseError) -> Self {
        Self::NomBase(error)
    }
}

/// Pure outcome produced by [`reconcile_nom_files`] (`NOM-SYNC-009`).
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum NomReconcileOutcome {
    /// Live Top-Level Block(s) collided with active opposing tombstones without explicit resolutions.
    DeletionConflict {
        /// Non-empty list of unresolved `<block_id>`s sorted in ascending unsigned ASCII byte order.
        block_ids: Vec<String>,
    },
    /// Inputs `(B?, L, R)` disagreed on `<entity_id>` or `<entity_directive>` (`NOM-SYNC-010`).
    EntityMismatch {
        /// Local `<entity_directive>`.
        local_directive: String,
        /// Local `<entity_id>`.
        local_entity_id: String,
        /// Remote `<entity_directive>`.
        remote_directive: String,
        /// Remote `<entity_id>`.
        remote_entity_id: String,
    },
    /// Complete validated `NOM 1.0.0` reconciled candidate and its exact canonical UTF-8 bytes.
    Reconciled {
        /// Canonical 4-space UTF-8 output validated by `NOM-SYNC-015` Step 6.
        canonical_nom: String,
        /// Sorted `<block_id>`s whose expired tombstones were discarded during Step 2.1.
        expired_tombstones_pruned: Vec<String>,
        /// Reconciled [`FileNode`] satisfying all `NOM Base 1.0.0` invariants.
        file: Box<FileNode>,
        /// Sorted `<block_id>`s surviving as newly added after opposing tombstone expiry (`NOM-SYNC-008` #4).
        resurrected_block_ids: Vec<String>,
    },
}

/// Built-in [`SyncHandler`] implementing strict `NOM Sync 1.0.0` 3-way and 2-way reconciliation.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct NomSyncHandler {
    /// When `true`, escalate concurrent modifications of the same Top-Level Block as
    /// [`ConflictKind::BlockContentConflict`] instead of resolving via `NOM-SYNC-013` LWW tie-break.
    /// Defaults to `false` (normative `NOM Sync 1.0.0` behavior).
    pub escalate_concurrent_block_edits: bool,
    /// When `true`, escalate post-expiry block resurrections as [`ConflictKind::ExpiredTombstone`]
    /// instead of automatically accepting them per `NOM-SYNC-008` #4.
    /// Defaults to `false` (normative `NOM Sync 1.0.0` behavior).
    pub escalate_expired_tombstones: bool,
}

impl NomSyncHandler {
    /// Creates a normative `NOM Sync 1.0.0` handler with default automatic reconciliation.
    #[must_use]
    pub const fn new() -> Self {
        Self {
            escalate_concurrent_block_edits: false,
            escalate_expired_tombstones: false,
        }
    }

    /// Configures whether concurrent edits to the same Top-Level Block escalate to a manual
    /// [`ConflictKind::BlockContentConflict`] report.
    #[must_use]
    pub const fn with_escalate_concurrent_block_edits(mut self, escalate: bool) -> Self {
        self.escalate_concurrent_block_edits = escalate;
        self
    }

    /// Configures whether expired-tombstone resurrections escalate to a manual
    /// [`ConflictKind::ExpiredTombstone`] report.
    #[must_use]
    pub const fn with_escalate_expired_tombstones(mut self, escalate: bool) -> Self {
        self.escalate_expired_tombstones = escalate;
        self
    }
    /// Reconciles local and remote `.nom` byte payloads with an optional Layer 2 block-internal
    /// merger (`NOM-SYNC-017`), such as [`crate::SettingsBlockMerger`] for `config` entities.
    ///
    /// # Errors
    ///
    /// Returns [`SyncError`] on invalid parameters, invalid local/baseline `.nom` bytes, or
    /// `NOM Base 1.0.0` bound violations.
    pub fn reconcile_with_layer2_merger(
        &self,
        input: ReconcileInput<'_>,
        layer2_merger: Option<&dyn Layer2BlockMerger>,
    ) -> Result<ReconcileResult, SyncError> {
        let now_utc = NomUtcTimestamp::from_utc_seconds(input.now_utc).ok_or_else(|| {
            SyncError::InvalidParameter {
                detail: format!("now_utc seconds {} is outside NOM UTC range", input.now_utc),
            }
        })?;
        if !(1..=MAX_TOMBSTONE_RETENTION_DAYS).contains(&input.retention_days) {
            return Err(SyncError::InvalidRetentionDays {
                retention_days: input.retention_days,
            });
        }

        let local_str = std::str::from_utf8(input.local).map_err(|_| {
            SyncError::NomBase(NomBaseError::at_origin(NomBaseErrorCode::UnexpectedToken))
        })?;
        let local_node = parse_nom_base_str(local_str)?;

        let remote_node = match decode_remote_nom(input.remote) {
            Ok(node) => node,
            Err(reason) => {
                let report = SyncConflictReport::build(SyncConflictBuilder {
                    base_bytes: input.baseline,
                    block_ids: Vec::new(),
                    conflict_copy_path: None,
                    detected_at: now_utc,
                    detail: &reason,
                    entity_id: Some(local_node.entity.id.clone()),
                    handler_id: self.id(),
                    kind: ConflictKind::CorruptRemoteFile,
                    local_bytes: Some(input.local),
                    local_path: None,
                    relative_path: input.relative_path,
                    remote_bytes: Some(input.remote),
                    remote_etag: None,
                    remote_path: None,
                });
                return Ok(ReconcileResult::Conflict(Box::new(report)));
            }
        };

        let baseline_node = match input.baseline {
            Some(base_bytes) => {
                let base_str =
                    std::str::from_utf8(base_bytes).map_err(|_| SyncError::InvalidStoreData {
                        detail: "stored baseline NOM bytes are not valid UTF-8".to_owned(),
                    })?;
                let parsed =
                    parse_nom_base_str(base_str).map_err(|error| SyncError::InvalidStoreData {
                        detail: format!("stored baseline failed NOM Base validation: {error}"),
                    })?;
                Some(parsed)
            }
            None => None,
        };

        let inputs = NomReconcileInputs {
            baseline: baseline_node.as_ref(),
            cleanup_mode: input.mode,
            layer2_merger,
            local: &local_node,
            now_utc,
            remote: &remote_node,
            resolutions: input.deletion_resolutions,
            retention_days: input.retention_days,
        };
        let screening = run_step1_and_step2(&inputs).map_err(|error| match error {
            NomReconcileError::InvalidRetentionDays => SyncError::InvalidRetentionDays {
                retention_days: input.retention_days,
            },
            NomReconcileError::NomBase(nom_error) => SyncError::NomBase(nom_error),
        })?;

        let resolved_step2 = match screening {
            Step12Outcome::EntityMismatch {
                local_directive,
                local_entity_id,
                remote_directive,
                remote_entity_id,
            } => {
                let detail = format!(
                    "Entity identity mismatch ({local_directive} {local_entity_id} vs. {remote_directive} {remote_entity_id})."
                );
                let report = SyncConflictReport::build(SyncConflictBuilder {
                    base_bytes: input.baseline,
                    block_ids: Vec::new(),
                    conflict_copy_path: None,
                    detected_at: now_utc,
                    detail: &detail,
                    entity_id: Some(local_entity_id),
                    handler_id: self.id(),
                    kind: ConflictKind::EntityMismatch,
                    local_bytes: Some(input.local),
                    local_path: None,
                    relative_path: input.relative_path,
                    remote_bytes: Some(input.remote),
                    remote_etag: None,
                    remote_path: None,
                });
                return Ok(ReconcileResult::Conflict(Box::new(report)));
            }
            Step12Outcome::DeletionConflict(block_ids) => {
                let report = SyncConflictReport::build(SyncConflictBuilder {
                    base_bytes: input.baseline,
                    block_ids,
                    conflict_copy_path: None,
                    detected_at: now_utc,
                    detail: "One or more Top-Level Blocks were edited on one device and deleted on another.",
                    entity_id: Some(local_node.entity.id.clone()),
                    handler_id: self.id(),
                    kind: ConflictKind::DeletionConflict,
                    local_bytes: Some(input.local),
                    local_path: None,
                    relative_path: input.relative_path,
                    remote_bytes: Some(input.remote),
                    remote_etag: None,
                    remote_path: None,
                });
                return Ok(ReconcileResult::Conflict(Box::new(report)));
            }
            Step12Outcome::Ready(resolved) => resolved,
        };

        if self.escalate_concurrent_block_edits {
            let conflicting_blocks = find_concurrent_block_content_conflicts(
                baseline_node.as_ref(),
                &local_node,
                &remote_node,
            );
            if !conflicting_blocks.is_empty() {
                let report = SyncConflictReport::build(SyncConflictBuilder {
                    base_bytes: input.baseline,
                    block_ids: conflicting_blocks,
                    conflict_copy_path: None,
                    detected_at: now_utc,
                    detail: "Both replicas modified the same Top-Level Block concurrently.",
                    entity_id: Some(local_node.entity.id.clone()),
                    handler_id: self.id(),
                    kind: ConflictKind::BlockContentConflict,
                    local_bytes: Some(input.local),
                    local_path: None,
                    relative_path: input.relative_path,
                    remote_bytes: Some(input.remote),
                    remote_etag: None,
                    remote_path: None,
                });
                return Ok(ReconcileResult::Conflict(Box::new(report)));
            }
        }

        let reconciled = run_steps3_to_6(&inputs, resolved_step2).map_err(|error| match error {
            NomReconcileError::InvalidRetentionDays => SyncError::InvalidRetentionDays {
                retention_days: input.retention_days,
            },
            NomReconcileError::NomBase(nom_error) => SyncError::NomBase(nom_error),
        })?;
        if self.escalate_expired_tombstones && !reconciled.resurrected_block_ids.is_empty() {
            let report = SyncConflictReport::build(SyncConflictBuilder {
                base_bytes: input.baseline,
                block_ids: reconciled.resurrected_block_ids,
                conflict_copy_path: None,
                detected_at: now_utc,
                detail:
                    "Offline replica retains Top-Level Blocks whose opposing tombstones expired.",
                entity_id: Some(reconciled.file.entity.id.clone()),
                handler_id: self.id(),
                kind: ConflictKind::ExpiredTombstone,
                local_bytes: Some(input.local),
                local_path: None,
                relative_path: input.relative_path,
                remote_bytes: Some(input.remote),
                remote_etag: None,
                remote_path: None,
            });
            return Ok(ReconcileResult::Conflict(Box::new(report)));
        }
        let bytes = reconciled.canonical_nom.into_bytes();
        let max_block_modified = max_entity_block_modified(&reconciled.file);
        let acknowledged_meta = AcknowledgedMeta {
            entity_id: Some(reconciled.file.entity.id.clone()),
            entity_modified: Some(reconciled.file.entity.modified),
            expired_tombstones_pruned: reconciled.expired_tombstones_pruned,
            extra_local_write: None,
            max_block_modified,
            resurrected_block_ids: reconciled.resurrected_block_ids,
            source_digest: Revision::from_bytes(&bytes),
        };
        Ok(ReconcileResult::Merged {
            acknowledged_meta,
            bytes,
        })
    }
}

impl SyncHandler for NomSyncHandler {
    fn id(&self) -> &str {
        NOM_SYNC_HANDLER_ID
    }

    fn reconcile(&self, input: ReconcileInput<'_>) -> Result<ReconcileResult, SyncError> {
        self.reconcile_with_layer2_merger(input, None)
    }
}

/// Executes the pure, deterministic, commutative six-step `NOM Sync 1.0.0` reconciliation pipeline
/// (`NOM-SYNC-009` through `NOM-SYNC-015`, `NOM-SYNC-017`).
///
/// # Errors
///
/// Returns [`NomReconcileError::InvalidRetentionDays`] when `retention_days` is outside `1..=3650`,
/// or [`NomReconcileError::NomBase`] on invalid `now_utc`, malformed resolution keys, invalid input
/// snapshots, timestamp advancement overflow past `9999-12-31T23:59:59Z`, or Step 6 `NOM Base`
/// bound violations.
pub fn reconcile_nom_files(
    baseline: Option<&FileNode>,
    local: &FileNode,
    remote: &FileNode,
    now_utc: NomUtcTimestamp,
    retention_days: i64,
    resolutions: &BTreeMap<String, DeletionResolution>,
    layer2_merger: Option<&dyn Layer2BlockMerger>,
) -> Result<NomReconcileOutcome, NomReconcileError> {
    reconcile_nom_files_inner(&NomReconcileInputs {
        baseline,
        cleanup_mode: CleanupMode::PruneExpired,
        layer2_merger,
        local,
        now_utc,
        remote,
        resolutions,
        retention_days,
    })
}

/// Internal six-step `NOM Sync 1.0.0` implementation supporting explicit [`CleanupMode`].
fn reconcile_nom_files_inner(
    inputs: &NomReconcileInputs<'_>,
) -> Result<NomReconcileOutcome, NomReconcileError> {
    let step2 = match run_step1_and_step2(inputs)? {
        Step12Outcome::EntityMismatch {
            local_directive,
            local_entity_id,
            remote_directive,
            remote_entity_id,
        } => {
            return Ok(NomReconcileOutcome::EntityMismatch {
                local_directive,
                local_entity_id,
                remote_directive,
                remote_entity_id,
            });
        }
        Step12Outcome::DeletionConflict(block_ids) => {
            return Ok(NomReconcileOutcome::DeletionConflict { block_ids });
        }
        Step12Outcome::Ready(resolved) => resolved,
    };
    let reconciled = run_steps3_to_6(inputs, step2)?;
    Ok(NomReconcileOutcome::Reconciled {
        canonical_nom: reconciled.canonical_nom,
        expired_tombstones_pruned: reconciled.expired_tombstones_pruned,
        file: reconciled.file,
        resurrected_block_ids: reconciled.resurrected_block_ids,
    })
}

/// Executes Step 1 (`NOM-SYNC-010`) and Step 2 (`NOM-SYNC-011`) in normative order.
fn run_step1_and_step2(
    inputs: &NomReconcileInputs<'_>,
) -> Result<Step12Outcome, NomReconcileError> {
    let baseline = inputs.baseline;
    let local = inputs.local;
    let remote = inputs.remote;
    let now_utc = inputs.now_utc;
    let retention_days = inputs.retention_days;
    let resolutions = inputs.resolutions;
    let cleanup_mode = inputs.cleanup_mode;

    // Step 1: Parameter validity, base snapshot validation, and identity gate (NOM-SYNC-010).
    if !now_utc.is_valid() {
        return Err(NomBaseError::at_origin(NomBaseErrorCode::InvalidTimestamp).into());
    }
    if !(1..=MAX_TOMBSTONE_RETENTION_DAYS).contains(&retention_days) {
        return Err(NomReconcileError::InvalidRetentionDays);
    }
    for key in resolutions.keys() {
        if key.len() > MAX_IDENTIFIER_LENGTH {
            return Err(NomBaseError::at_origin(NomBaseErrorCode::LimitExceeded).into());
        }
        if !is_valid_block_id(key) {
            return Err(NomBaseError::at_origin(NomBaseErrorCode::InvalidIdentifier).into());
        }
    }

    validate_nom_base_in_memory(local)?;
    validate_nom_base_in_memory(remote)?;
    if let Some(base) = baseline {
        validate_nom_base_in_memory(base)?;
    }

    let identity_matches = local.entity.id == remote.entity.id
        && local.entity.directive == remote.entity.directive
        && baseline.is_none_or(|base| {
            base.entity.id == local.entity.id && base.entity.directive == local.entity.directive
        });
    if !identity_matches {
        return Ok(Step12Outcome::EntityMismatch {
            local_directive: local.entity.directive.clone(),
            local_entity_id: local.entity.id.clone(),
            remote_directive: remote.entity.directive.clone(),
            remote_entity_id: remote.entity.id.clone(),
        });
    }

    // Step 2: Active tombstones and DeletionConflict screening (NOM-SYNC-011).
    match run_step2_tombstones(
        baseline,
        local,
        remote,
        now_utc,
        retention_days,
        resolutions,
        cleanup_mode,
    )? {
        Step2Outcome::DeletionConflict(block_ids) => Ok(Step12Outcome::DeletionConflict(block_ids)),
        Step2Outcome::Resolved(resolved) => Ok(Step12Outcome::Ready(resolved)),
    }
}

/// Executes Steps 3 through 6 (`NOM-SYNC-012` through `NOM-SYNC-015`) after Step 1 and Step 2 pass.
fn run_steps3_to_6(
    inputs: &NomReconcileInputs<'_>,
    step2: Step2Resolved,
) -> Result<ReconciledPayload, NomReconcileError> {
    let baseline = inputs.baseline;
    let local = inputs.local;
    let remote = inputs.remote;
    let layer2_merger = inputs.layer2_merger;

    // Step 3: Entity metadata reconciliation (NOM-SYNC-012).
    let (final_attributes, final_fields) = reconcile_entity_metadata(baseline, local, remote);

    // Step 4: Independent surviving Top-Level Block content reconciliation (NOM-SYNC-013).
    let final_blocks = reconcile_surviving_blocks(
        baseline,
        local,
        remote,
        &step2.surviving_ids,
        &step2.keep_overrides,
        layer2_merger,
    )?;

    // Step 5: Surviving Top-Level Block order reconciliation and Entity revision (NOM-SYNC-014).
    let (final_order, final_entity_modified) = reconcile_block_order_and_entity_modified(
        baseline,
        local,
        remote,
        &step2.surviving_ids,
        &final_attributes,
        &final_fields,
        &final_blocks,
    )?;

    let mut ordered_blocks = Vec::with_capacity(final_order.len());
    for block_id in &final_order {
        if let Some(block) = final_blocks.get(block_id.as_str()) {
            ordered_blocks.push(block.clone());
        }
    }

    // Step 6: Complete candidate validation and canonical serialization (NOM-SYNC-015).
    let candidate = FileNode {
        deleted: step2.final_deleted,
        entity: EntityNode {
            attributes: final_attributes,
            blocks: ordered_blocks,
            directive: local.entity.directive.clone(),
            fields: final_fields,
            id: local.entity.id.clone(),
            modified: final_entity_modified,
            span: None,
        },
        nom_version: NOM_BASE_VERSION.to_owned(),
    };
    let canonical_nom = serialize_nom_base(&candidate)?;

    Ok(ReconciledPayload {
        canonical_nom,
        expired_tombstones_pruned: step2.expired_tombstones_pruned,
        file: Box::new(candidate),
        resurrected_block_ids: step2.resurrected_block_ids,
    })
}

/// Bundled inputs for [`reconcile_nom_files_inner`] avoiding long parameter lists.
struct NomReconcileInputs<'a> {
    baseline: Option<&'a FileNode>,
    cleanup_mode: CleanupMode,
    layer2_merger: Option<&'a dyn Layer2BlockMerger>,
    local: &'a FileNode,
    now_utc: NomUtcTimestamp,
    remote: &'a FileNode,
    resolutions: &'a BTreeMap<String, DeletionResolution>,
    retention_days: i64,
}

/// Validated candidate output produced by Steps 3 through 6.
struct ReconciledPayload {
    canonical_nom: String,
    expired_tombstones_pruned: Vec<String>,
    file: Box<FileNode>,
    resurrected_block_ids: Vec<String>,
}

/// Branching outcome of Steps 1 and 2 before Step 3/4 reconciliation.
enum Step12Outcome {
    DeletionConflict(Vec<String>),
    EntityMismatch {
        local_directive: String,
        local_entity_id: String,
        remote_directive: String,
        remote_entity_id: String,
    },
    Ready(Step2Resolved),
}

/// Resolved Step 2 outputs handed forward to Steps 3 through 6.
struct Step2Resolved {
    expired_tombstones_pruned: Vec<String>,
    final_deleted: Vec<DeletedBlockRecord>,
    keep_overrides: BTreeMap<String, NomUtcTimestamp>,
    resurrected_block_ids: Vec<String>,
    surviving_ids: BTreeSet<String>,
}

/// Branching outcome of Step 2 tombstone screening.
enum Step2Outcome {
    DeletionConflict(Vec<String>),
    Resolved(Step2Resolved),
}

/// Candidate live-versus-tombstone conflict awaiting resolution lookup.
struct DeletionConflictItem<'a> {
    block_id: &'a str,
    live_modified: NomUtcTimestamp,
    tombstone_at: NomUtcTimestamp,
}

/// Assigns clock-free merge revision timestamp per `NOM-SYNC-006`.
fn assign_merge_modified<T: PartialEq>(
    left_modified: NomUtcTimestamp,
    left_state: &T,
    right_modified: NomUtcTimestamp,
    right_state: &T,
    merged_state: &T,
) -> Result<NomUtcTimestamp, NomBaseError> {
    let max_modified = left_modified.max(right_modified);
    let left_matches = left_modified != max_modified || left_state == merged_state;
    let right_matches = right_modified != max_modified || right_state == merged_state;
    if left_matches && right_matches {
        Ok(max_modified)
    } else {
        max_modified
            .advance_one_second()
            .ok_or_else(|| NomBaseError::at_origin(NomBaseErrorCode::InvalidTimestamp))
    }
}

/// Compares two Top-Level Block payloads `(directive, id, attributes, children)` per `NOM-MODEL-003`.
fn block_payload_equals(left: &BlockNode, right: &BlockNode) -> bool {
    left.directive == right.directive
        && left.id == right.id
        && left.attributes == right.attributes
        && left.children == right.children
}

/// Compares two ordered `<block_id>` lists per `NOM-SYNC-014` (`compare_order`).
fn compare_block_order(left: &[&str], right: &[&str]) -> Ordering {
    for (&left_id, &right_id) in left.iter().zip(right.iter()) {
        let ordering = left_id.as_bytes().cmp(right_id.as_bytes());
        if ordering != Ordering::Equal {
            return ordering;
        }
    }
    left.len().cmp(&right.len())
}

/// Decodes raw remote `.nom` bytes, returning a sanitized reason string on corrupt UTF-8 or syntax.
fn decode_remote_nom(bytes: &[u8]) -> Result<FileNode, String> {
    let source = std::str::from_utf8(bytes)
        .map_err(|_| "Remote .nom payload is not valid UTF-8.".to_owned())?;
    parse_nom_base_str(source)
        .map_err(|error| format!("Remote .nom payload failed NOM Base 1.0.0 validation: {error}"))
}

/// Lists sorted Top-Level `<block_id>`s modified concurrently with differing payloads on both sides.
fn find_concurrent_block_content_conflicts(
    baseline: Option<&FileNode>,
    local: &FileNode,
    remote: &FileNode,
) -> Vec<String> {
    if local.entity.id != remote.entity.id
        || local.entity.directive != remote.entity.directive
        || baseline.is_some_and(|base| {
            base.entity.id != local.entity.id || base.entity.directive != local.entity.directive
        })
    {
        return Vec::new();
    }
    let local_blocks = map_top_level_blocks(local);
    let remote_blocks = map_top_level_blocks(remote);
    let baseline_blocks = baseline.map_or_default(map_top_level_blocks);
    let mut conflicts = Vec::new();
    for (&block_id, &local_block) in &local_blocks {
        let Some(&remote_block) = remote_blocks.get(block_id) else {
            continue;
        };
        if block_payload_equals(local_block, remote_block) {
            continue;
        }
        let local_unchanged = baseline_blocks
            .get(block_id)
            .is_some_and(|base| block_payload_equals(base, local_block));
        let remote_unchanged = baseline_blocks
            .get(block_id)
            .is_some_and(|base| block_payload_equals(base, remote_block));
        if !local_unchanged && !remote_unchanged {
            conflicts.push(block_id.to_owned());
        }
    }
    conflicts.sort_unstable();
    conflicts
}

/// Maps Top-Level `<block_id>` to its [`BlockNode`].
fn map_top_level_blocks(file: &FileNode) -> BTreeMap<&str, &BlockNode> {
    file.entity
        .blocks
        .iter()
        .map(|block| (block.id.as_str(), block))
        .collect()
}

/// Maps `<block_id>` to its `<deleted_at_utc>` tombstone timestamp.
fn map_tombstones(file: &FileNode) -> BTreeMap<&str, NomUtcTimestamp> {
    file.deleted
        .iter()
        .map(|record| (record.block_id.as_str(), record.deleted_at))
        .collect()
}

/// Returns the maximum Top-Level Block `modified` timestamp inside `file`, if any blocks exist.
pub(crate) fn max_entity_block_modified(file: &FileNode) -> Option<NomUtcTimestamp> {
    file.entity
        .blocks
        .iter()
        .filter_map(|block| block.modified)
        .max()
}

/// Partitions `file.deleted` into active vs. expired entries per `NOM-SYNC-008` exact signed math,
/// retaining the maximum expired `deleted_at` per `block_id` to preserve commutativity.
fn partition_tombstones<'a>(
    file: &'a FileNode,
    now_seconds: i64,
    retention_seconds: i64,
    cleanup_mode: CleanupMode,
    active: &mut BTreeMap<&'a str, NomUtcTimestamp>,
    expired: &mut BTreeMap<&'a str, NomUtcTimestamp>,
) {
    for record in &file.deleted {
        let is_expired = cleanup_mode == CleanupMode::PruneExpired
            && now_seconds.saturating_sub(record.deleted_at.to_utc_seconds()) >= retention_seconds;
        if is_expired {
            expired
                .entry(record.block_id.as_str())
                .and_modify(|existing| {
                    if record.deleted_at > *existing {
                        *existing = record.deleted_at;
                    }
                })
                .or_insert(record.deleted_at);
        } else {
            active.insert(record.block_id.as_str(), record.deleted_at);
        }
    }
}

/// Executes Step 2 (`NOM-SYNC-011`): expiry filtering, tombstone union, screening, and resolutions.
fn run_step2_tombstones(
    baseline: Option<&FileNode>,
    local: &FileNode,
    remote: &FileNode,
    now_utc: NomUtcTimestamp,
    retention_days: i64,
    resolutions: &BTreeMap<String, DeletionResolution>,
    cleanup_mode: CleanupMode,
) -> Result<Step2Outcome, NomReconcileError> {
    let now_seconds = now_utc.to_utc_seconds();
    let retention_seconds = retention_days.saturating_mul(SECONDS_PER_DAY);

    let mut active_local: BTreeMap<&str, NomUtcTimestamp> = BTreeMap::new();
    let mut active_remote: BTreeMap<&str, NomUtcTimestamp> = BTreeMap::new();
    let mut expired_tombstones: BTreeMap<&str, NomUtcTimestamp> = BTreeMap::new();
    partition_tombstones(
        local,
        now_seconds,
        retention_seconds,
        cleanup_mode,
        &mut active_local,
        &mut expired_tombstones,
    );
    partition_tombstones(
        remote,
        now_seconds,
        retention_seconds,
        cleanup_mode,
        &mut active_remote,
        &mut expired_tombstones,
    );

    let mut combined_deleted: BTreeMap<String, NomUtcTimestamp> = BTreeMap::new();
    for (&block_id, &deleted_at) in active_local.iter().chain(active_remote.iter()) {
        combined_deleted
            .entry(block_id.to_owned())
            .and_modify(|existing| {
                if deleted_at > *existing {
                    *existing = deleted_at;
                }
            })
            .or_insert(deleted_at);
    }

    let local_blocks = map_top_level_blocks(local);
    let remote_blocks = map_top_level_blocks(remote);
    let baseline_blocks = baseline.map_or_default(map_top_level_blocks);
    let baseline_deleted = baseline.map_or_default(map_tombstones);

    let mut all_live_ids: BTreeSet<&str> = BTreeSet::new();
    all_live_ids.extend(local_blocks.keys().copied());
    all_live_ids.extend(remote_blocks.keys().copied());

    let mut excluded_live_ids: BTreeSet<String> = BTreeSet::new();
    let mut live_winners_to_remove: Vec<String> = Vec::new();
    let mut conflicts: Vec<DeletionConflictItem<'_>> = Vec::new();

    // Screen ALL live-versus-tombstone pairs before running resolution arithmetic (NOM-SYNC-011 #2.4).
    for &block_id in &all_live_ids {
        let Some(&tombstone_at) = combined_deleted.get(block_id) else {
            continue;
        };
        let Some(&live_block) = local_blocks
            .get(block_id)
            .or_else(|| remote_blocks.get(block_id))
        else {
            continue;
        };
        let live_modified = live_block
            .modified
            .ok_or_else(|| NomBaseError::at_origin(NomBaseErrorCode::InvalidBlockHeader))?;

        if baseline.is_some() {
            // Rule 1: Live wins cleanly after prior Keep resolution.
            if baseline_deleted.get(block_id) == Some(&tombstone_at) && live_modified > tombstone_at
            {
                live_winners_to_remove.push(block_id.to_owned());
                continue;
            }
            // Rule 2: Deletion wins cleanly when live payload is unchanged relative to baseline.
            if let Some(&base_block) = baseline_blocks.get(block_id) {
                if block_payload_equals(live_block, base_block) && live_modified <= tombstone_at {
                    excluded_live_ids.insert(block_id.to_owned());
                    continue;
                }
            }
            conflicts.push(DeletionConflictItem {
                block_id,
                live_modified,
                tombstone_at,
            });
        } else if live_modified <= tombstone_at {
            // Rule 3 (2-way): Deletion wins cleanly when live_block.modified <= tombstone_at.
            excluded_live_ids.insert(block_id.to_owned());
        } else {
            conflicts.push(DeletionConflictItem {
                block_id,
                live_modified,
                tombstone_at,
            });
        }
    }

    let mut unresolved: Vec<String> = conflicts
        .iter()
        .filter(|item| !resolutions.contains_key(item.block_id))
        .map(|item| item.block_id.to_owned())
        .collect();
    if !unresolved.is_empty() {
        unresolved.sort_unstable_by(|left, right| left.as_bytes().cmp(right.as_bytes()));
        return Ok(Step2Outcome::DeletionConflict(unresolved));
    }

    for winner_id in live_winners_to_remove {
        combined_deleted.remove(&winner_id);
    }

    let mut keep_overrides: BTreeMap<String, NomUtcTimestamp> = BTreeMap::new();
    for item in conflicts {
        let Some(&decision) = resolutions.get(item.block_id) else {
            continue;
        };
        let live_plus_one = item
            .live_modified
            .advance_one_second()
            .ok_or_else(|| NomBaseError::at_origin(NomBaseErrorCode::InvalidTimestamp))?;
        let tomb_plus_one = item
            .tombstone_at
            .advance_one_second()
            .ok_or_else(|| NomBaseError::at_origin(NomBaseErrorCode::InvalidTimestamp))?;
        let resolved_timestamp = now_utc.max(live_plus_one).max(tomb_plus_one);
        match decision {
            DeletionResolution::Delete => {
                excluded_live_ids.insert(item.block_id.to_owned());
                combined_deleted.insert(item.block_id.to_owned(), resolved_timestamp);
            }
            DeletionResolution::Keep => {
                combined_deleted.remove(item.block_id);
                keep_overrides.insert(item.block_id.to_owned(), resolved_timestamp);
            }
        }
    }

    let mut surviving_ids: BTreeSet<String> = BTreeSet::new();
    for &block_id in &all_live_ids {
        if !excluded_live_ids.contains(block_id) {
            surviving_ids.insert(block_id.to_owned());
        }
    }

    // Track resurrected blocks (live on one side, opposing tombstone expired or pruned from baseline),
    // excluding blocks that already superseded the exact baseline tombstone under Rule 1.
    let mut resurrected: BTreeSet<String> = BTreeSet::new();
    for (&expired_id, &expired_at) in &expired_tombstones {
        if surviving_ids.contains(expired_id) && !combined_deleted.contains_key(expired_id) {
            let kept_after_baseline_delete = baseline.is_some()
                && baseline_deleted.get(expired_id) == Some(&expired_at)
                && local_blocks
                    .get(expired_id)
                    .or_else(|| remote_blocks.get(expired_id))
                    .and_then(|block| block.modified)
                    .is_some_and(|live_modified| live_modified > expired_at);
            if !kept_after_baseline_delete {
                resurrected.insert(expired_id.to_owned());
            }
        }
    }
    if baseline.is_some() {
        for &base_id in baseline_blocks.keys() {
            let live_l = local_blocks.contains_key(base_id);
            let live_r = remote_blocks.contains_key(base_id);
            if live_l != live_r
                && surviving_ids.contains(base_id)
                && !combined_deleted.contains_key(base_id)
                && !keep_overrides.contains_key(base_id)
            {
                resurrected.insert(base_id.to_owned());
            }
        }
    }

    let mut final_deleted: Vec<DeletedBlockRecord> = combined_deleted
        .into_iter()
        .map(|(block_id, deleted_at)| DeletedBlockRecord {
            block_id,
            deleted_at,
        })
        .collect();
    final_deleted
        .sort_unstable_by(|left, right| left.block_id.as_bytes().cmp(right.block_id.as_bytes()));

    let mut expired_tombstones_pruned: Vec<String> =
        expired_tombstones.into_keys().map(str::to_owned).collect();
    expired_tombstones_pruned.sort_unstable_by(|left, right| left.as_bytes().cmp(right.as_bytes()));

    let mut resurrected_block_ids: Vec<String> = resurrected.into_iter().collect();
    resurrected_block_ids.sort_unstable_by(|left, right| left.as_bytes().cmp(right.as_bytes()));

    Ok(Step2Outcome::Resolved(Step2Resolved {
        expired_tombstones_pruned,
        final_deleted,
        keep_overrides,
        resurrected_block_ids,
        surviving_ids,
    }))
}

/// Executes Step 3 (`NOM-SYNC-012`): Entity header `attributes` and direct Entity Fields reconciliation.
fn reconcile_entity_metadata(
    baseline: Option<&FileNode>,
    local: &FileNode,
    remote: &FileNode,
) -> (BTreeMap<String, String>, Vec<FieldNode>) {
    let local_meta = (&local.entity.attributes, local.entity.fields.as_slice());
    let remote_meta = (&remote.entity.attributes, remote.entity.fields.as_slice());
    if local_meta == remote_meta {
        return (local.entity.attributes.clone(), local.entity.fields.clone());
    }
    if let Some(base) = baseline {
        let base_meta = (&base.entity.attributes, base.entity.fields.as_slice());
        if local_meta == base_meta {
            return (
                remote.entity.attributes.clone(),
                remote.entity.fields.clone(),
            );
        }
        if remote_meta == base_meta {
            return (local.entity.attributes.clone(), local.entity.fields.clone());
        }
    }
    let ordering = local
        .entity
        .modified
        .cmp(&remote.entity.modified)
        .then_with(|| {
            let left_canonical = format_canonical_entity_fields_block(&local.entity);
            let right_canonical = format_canonical_entity_fields_block(&remote.entity);
            left_canonical.as_bytes().cmp(right_canonical.as_bytes())
        });
    match ordering {
        Ordering::Greater | Ordering::Equal => {
            (local.entity.attributes.clone(), local.entity.fields.clone())
        }
        Ordering::Less => (
            remote.entity.attributes.clone(),
            remote.entity.fields.clone(),
        ),
    }
}

/// Executes Step 4 (`NOM-SYNC-013`): independent surviving Top-Level Block content reconciliation.
fn reconcile_surviving_blocks(
    baseline: Option<&FileNode>,
    local: &FileNode,
    remote: &FileNode,
    surviving_ids: &BTreeSet<String>,
    keep_overrides: &BTreeMap<String, NomUtcTimestamp>,
    layer2_merger: Option<&dyn Layer2BlockMerger>,
) -> Result<BTreeMap<String, BlockNode>, NomReconcileError> {
    let local_blocks = map_top_level_blocks(local);
    let remote_blocks = map_top_level_blocks(remote);
    let baseline_blocks = baseline.map_or_default(map_top_level_blocks);

    let mut result = BTreeMap::new();
    for block_id in surviving_ids {
        let id = block_id.as_str();
        match (
            local_blocks.get(id).copied(),
            remote_blocks.get(id).copied(),
        ) {
            (Some(only_block), None) | (None, Some(only_block)) => {
                let mut cloned = only_block.clone();
                if let Some(&kept_modified) = keep_overrides.get(id) {
                    cloned.modified = Some(kept_modified);
                }
                result.insert(block_id.clone(), cloned);
            }
            (Some(left_block), Some(right_block)) => {
                let merged_block = reconcile_two_sided_block(
                    &local.entity.directive,
                    baseline_blocks.get(id).copied(),
                    left_block,
                    right_block,
                    layer2_merger,
                )?;
                result.insert(block_id.clone(), merged_block);
            }
            (None, None) => {}
        }
    }
    Ok(result)
}

/// Reconciles one surviving Top-Level Block live in both `left` and `right` (`NOM-SYNC-013` #2).
fn reconcile_two_sided_block(
    entity_directive: &str,
    baseline_block: Option<&BlockNode>,
    left: &BlockNode,
    right: &BlockNode,
    layer2_merger: Option<&dyn Layer2BlockMerger>,
) -> Result<BlockNode, NomReconcileError> {
    let left_modified = left
        .modified
        .ok_or_else(|| NomBaseError::at_origin(NomBaseErrorCode::InvalidBlockHeader))?;
    let right_modified = right
        .modified
        .ok_or_else(|| NomBaseError::at_origin(NomBaseErrorCode::InvalidBlockHeader))?;

    let (merged_directive, merged_attributes, merged_children): (
        String,
        BTreeMap<String, String>,
        Vec<BlockMember>,
    ) = if block_payload_equals(left, right) {
        (
            left.directive.clone(),
            left.attributes.clone(),
            left.children.clone(),
        )
    } else if baseline_block.is_some_and(|base| block_payload_equals(left, base)) {
        (
            right.directive.clone(),
            right.attributes.clone(),
            right.children.clone(),
        )
    } else if baseline_block.is_some_and(|base| block_payload_equals(right, base)) {
        (
            left.directive.clone(),
            left.attributes.clone(),
            left.children.clone(),
        )
    } else {
        let winner = select_rule_blind_block_winner(left, left_modified, right, right_modified);
        let l2_merged = match layer2_merger {
            Some(merger) if left.directive == right.directive => {
                let matching_base = baseline_block.filter(|base| base.directive == left.directive);
                match merger.merge_block(entity_directive, matching_base, left, right) {
                    Layer2BlockMergeOutcome::Merged(children) => {
                        Some((left.directive.clone(), winner.attributes.clone(), children))
                    }
                    Layer2BlockMergeOutcome::Fallback => None,
                }
            }
            _ => None,
        };
        l2_merged.unwrap_or_else(|| {
            (
                winner.directive.clone(),
                winner.attributes.clone(),
                winner.children.clone(),
            )
        })
    };

    let left_payload = (&left.directive, &left.attributes, &left.children);
    let right_payload = (&right.directive, &right.attributes, &right.children);
    let merged_payload = (&merged_directive, &merged_attributes, &merged_children);
    let final_modified = assign_merge_modified(
        left_modified,
        &left_payload,
        right_modified,
        &right_payload,
        &merged_payload,
    )?;

    Ok(BlockNode {
        attributes: merged_attributes,
        children: merged_children,
        directive: merged_directive,
        id: left.id.clone(),
        modified: Some(final_modified),
        span: None,
    })
}

/// Selects the rule-blind Top-Level Block winner `W in {left, right}` per `NOM-SYNC-013` #2.4.
fn select_rule_blind_block_winner<'a>(
    left: &'a BlockNode,
    left_modified: NomUtcTimestamp,
    right: &'a BlockNode,
    right_modified: NomUtcTimestamp,
) -> &'a BlockNode {
    let ordering = left_modified.cmp(&right_modified).then_with(|| {
        let left_canonical = format_canonical_top_level_block(left);
        let right_canonical = format_canonical_top_level_block(right);
        left_canonical.as_bytes().cmp(right_canonical.as_bytes())
    });
    match ordering {
        Ordering::Greater | Ordering::Equal => left,
        Ordering::Less => right,
    }
}

/// Executes Step 5 (`NOM-SYNC-014`): surviving block order reconciliation and `Entity.modified`.
fn reconcile_block_order_and_entity_modified(
    baseline: Option<&FileNode>,
    local: &FileNode,
    remote: &FileNode,
    surviving_ids: &BTreeSet<String>,
    final_attributes: &BTreeMap<String, String>,
    final_fields: &[FieldNode],
    final_blocks: &BTreeMap<String, BlockNode>,
) -> Result<(Vec<String>, NomUtcTimestamp), NomReconcileError> {
    let live_ids_l: Vec<&str> = local
        .entity
        .blocks
        .iter()
        .map(|block| block.id.as_str())
        .collect();
    let live_ids_r: Vec<&str> = remote
        .entity
        .blocks
        .iter()
        .map(|block| block.id.as_str())
        .collect();
    let l_s: Vec<&str> = live_ids_l
        .iter()
        .copied()
        .filter(|id| surviving_ids.contains(*id))
        .collect();
    let r_s: Vec<&str> = live_ids_r
        .iter()
        .copied()
        .filter(|id| surviving_ids.contains(*id))
        .collect();

    let base_order: Vec<&str> = if l_s == r_s {
        l_s
    } else if let Some(base) = baseline {
        let live_b_set: HashSet<&str> = base
            .entity
            .blocks
            .iter()
            .map(|block| block.id.as_str())
            .collect();
        let b_s: Vec<&str> = base
            .entity
            .blocks
            .iter()
            .map(|block| block.id.as_str())
            .filter(|id| surviving_ids.contains(*id))
            .collect();
        let live_l_set: HashSet<&str> = live_ids_l.iter().copied().collect();
        let live_r_set: HashSet<&str> = live_ids_r.iter().copied().collect();
        let reordered_l = is_reordered_relative_to_baseline(&l_s, &live_l_set, &b_s, &live_b_set);
        let reordered_r = is_reordered_relative_to_baseline(&r_s, &live_r_set, &b_s, &live_b_set);

        if reordered_l != reordered_r {
            if reordered_l {
                l_s
            } else {
                r_s
            }
        } else if !reordered_l && !reordered_r {
            let l_complete = l_s.len() == surviving_ids.len();
            let r_complete = r_s.len() == surviving_ids.len();
            if l_complete && !r_complete {
                l_s
            } else if r_complete && !l_complete {
                r_s
            } else {
                select_order_winner_by_entity_modified(local, &l_s, remote, &r_s)
            }
        } else {
            select_order_winner_by_entity_modified(local, &l_s, remote, &r_s)
        }
    } else {
        select_order_winner_by_entity_modified(local, &l_s, remote, &r_s)
    };

    let base_set: HashSet<&str> = base_order.iter().copied().collect();
    let mut remaining: Vec<(&str, NomUtcTimestamp)> = Vec::new();
    for block_id in surviving_ids {
        let id = block_id.as_str();
        if !base_set.contains(id) {
            let modified = final_blocks
                .get(id)
                .and_then(|block| block.modified)
                .ok_or_else(|| NomBaseError::at_origin(NomBaseErrorCode::InvalidBlockHeader))?;
            remaining.push((id, modified));
        }
    }
    remaining.sort_unstable_by(|left, right| {
        left.1
            .cmp(&right.1)
            .then_with(|| left.0.as_bytes().cmp(right.0.as_bytes()))
    });

    let mut final_order: Vec<String> = Vec::with_capacity(surviving_ids.len());
    for id in base_order {
        final_order.push(id.to_owned());
    }
    for (id, _) in remaining {
        final_order.push(id.to_owned());
    }

    let final_order_refs: Vec<&str> = final_order.iter().map(String::as_str).collect();
    let left_entity_state = (
        &local.entity.attributes,
        local.entity.fields.as_slice(),
        live_ids_l.as_slice(),
    );
    let right_entity_state = (
        &remote.entity.attributes,
        remote.entity.fields.as_slice(),
        live_ids_r.as_slice(),
    );
    let merged_entity_state = (final_attributes, final_fields, final_order_refs.as_slice());
    let final_entity_modified = assign_merge_modified(
        local.entity.modified,
        &left_entity_state,
        remote.entity.modified,
        &right_entity_state,
        &merged_entity_state,
    )?;

    Ok((final_order, final_entity_modified))
}

/// Evaluates `reordered(X, B)` per `NOM-SYNC-014` without extra heap allocations.
fn is_reordered_relative_to_baseline(
    x_s: &[&str],
    live_x: &HashSet<&str>,
    b_s: &[&str],
    live_b: &HashSet<&str>,
) -> bool {
    let x_filtered = x_s.iter().copied().filter(|id| live_b.contains(id));
    let b_filtered = b_s.iter().copied().filter(|id| live_x.contains(id));
    x_filtered.ne(b_filtered)
}

/// Selects `W_ord_S` by later `Entity.modified`, tie-breaking by greater `compare_order(L_S, R_S)`.
fn select_order_winner_by_entity_modified<'a>(
    local: &FileNode,
    l_s: &[&'a str],
    remote: &FileNode,
    r_s: &[&'a str],
) -> Vec<&'a str> {
    let ordering = local
        .entity
        .modified
        .cmp(&remote.entity.modified)
        .then_with(|| compare_block_order(l_s, r_s));
    match ordering {
        Ordering::Greater | Ordering::Equal => l_s.to_vec(),
        Ordering::Less => r_s.to_vec(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn utc(raw: &str) -> NomUtcTimestamp {
        NomUtcTimestamp::parse_strict(raw).expect("valid UTC timestamp")
    }

    fn parse_nom(source: &str) -> FileNode {
        parse_nom_base_str(source).expect("valid NOM fixture")
    }

    #[test]
    fn appendix_b1_independent_top_level_block_edits_preserve_strict_isolation() {
        let base = parse_nom(
            "\
NOM 1.0.0

entity_type 8jKaCdOkD2 2026-12-05T10:00:00Z {
    version 1.0.0

    block_type intro 2026-12-05T10:00:00Z {
        text \"Base intro.\"
    }

    block_type notes 2026-12-05T10:00:00Z {
        text \"Base notes.\"
    }
}
",
        );
        let left = parse_nom(
            "\
NOM 1.0.0

entity_type 8jKaCdOkD2 2026-12-05T10:00:00Z {
    version 1.0.0

    block_type intro 2026-12-05T10:05:00Z {
        text \"Edited on L.\"
    }

    block_type notes 2026-12-05T10:00:00Z {
        text \"Base notes.\"
    }
}
",
        );
        let right = parse_nom(
            "\
NOM 1.0.0

entity_type 8jKaCdOkD2 2026-12-05T10:00:00Z {
    version 1.0.0

    block_type intro 2026-12-05T10:00:00Z {
        text \"Base intro.\"
    }

    block_type notes 2026-12-05T10:08:00Z {
        text \"Edited on R.\"
    }
}
",
        );

        let expected = "\
NOM 1.0.0

entity_type 8jKaCdOkD2 2026-12-05T10:00:00Z {
    version 1.0.0

    block_type intro 2026-12-05T10:05:00Z {
        text \"Edited on L.\"
    }

    block_type notes 2026-12-05T10:08:00Z {
        text \"Edited on R.\"
    }
}
";
        let empty = BTreeMap::new();
        let lr = reconcile_nom_files(
            Some(&base),
            &left,
            &right,
            utc("2026-12-05T10:15:00Z"),
            30,
            &empty,
            None,
        )
        .expect("reconcile L,R");
        let rl = reconcile_nom_files(
            Some(&base),
            &right,
            &left,
            utc("2026-12-05T10:15:00Z"),
            30,
            &empty,
            None,
        )
        .expect("reconcile R,L");
        assert_eq!(lr, rl, "Appendix B.1 must be strictly commutative");
        match lr {
            NomReconcileOutcome::Reconciled {
                canonical_nom,
                file,
                ..
            } => {
                assert_eq!(canonical_nom, expected);
                // Fixed-point idempotence (NOM-SYNC-009 #3).
                let idem = reconcile_nom_files(
                    Some(&base),
                    &file,
                    &file,
                    utc("2026-12-05T10:15:00Z"),
                    30,
                    &empty,
                    None,
                )
                .expect("idempotent");
                assert!(matches!(
                    idem,
                    NomReconcileOutcome::Reconciled { canonical_nom: ref again, .. } if again == expected
                ));
            }
            other => {
                assert!(
                    matches!(other, NomReconcileOutcome::Reconciled { .. }),
                    "expected Reconciled, got {other:?}"
                );
            }
        }
    }

    #[test]
    fn appendix_b2_deletion_conflict_and_keep_resolution_plus_rule1_convergence() {
        let base = parse_nom(
            "\
NOM 1.0.0

entity_type 8jKaCdOkD2 2026-12-05T10:00:00Z {
    version 1.0.0

    block_type intro 2026-12-05T10:00:00Z {
        text \"Original.\"
    }

    block_type notes 2026-12-05T10:00:00Z {
        text \"Unchanged.\"
    }
}
",
        );
        let left = parse_nom(
            "\
NOM 1.0.0

entity_type 8jKaCdOkD2 2026-12-05T10:00:00Z {
    version 1.0.0

    block_type intro 2026-12-05T10:05:00Z {
        text \"Edited on L.\"
    }

    block_type notes 2026-12-05T10:00:00Z {
        text \"Unchanged.\"
    }
}
",
        );
        let right = parse_nom(
            "\
NOM 1.0.0

entity_type 8jKaCdOkD2 2026-12-05T10:02:00Z {
    version 1.0.0

    block_type notes 2026-12-05T10:00:00Z {
        text \"Unchanged.\"
    }
}

deleted {
    block intro 2026-12-05T10:02:00Z
}
",
        );

        let empty = BTreeMap::new();
        let conflict_lr = reconcile_nom_files(
            Some(&base),
            &left,
            &right,
            utc("2026-12-05T10:10:00Z"),
            30,
            &empty,
            None,
        )
        .expect("screen conflict");
        let conflict_rl = reconcile_nom_files(
            Some(&base),
            &right,
            &left,
            utc("2026-12-05T10:10:00Z"),
            30,
            &empty,
            None,
        )
        .expect("screen conflict commutative");
        assert_eq!(conflict_lr, conflict_rl);
        assert_eq!(
            conflict_lr,
            NomReconcileOutcome::DeletionConflict {
                block_ids: vec!["intro".to_owned()]
            }
        );

        let mut resolutions = BTreeMap::new();
        resolutions.insert("intro".to_owned(), DeletionResolution::Keep);
        let resolved = reconcile_nom_files(
            Some(&base),
            &left,
            &right,
            utc("2026-12-05T10:10:00Z"),
            30,
            &resolutions,
            None,
        )
        .expect("resolve Keep");
        let expected = "\
NOM 1.0.0

entity_type 8jKaCdOkD2 2026-12-05T10:02:01Z {
    version 1.0.0

    block_type intro 2026-12-05T10:10:00Z {
        text \"Edited on L.\"
    }

    block_type notes 2026-12-05T10:00:00Z {
        text \"Unchanged.\"
    }
}
";
        let merged_node = match resolved {
            NomReconcileOutcome::Reconciled {
                canonical_nom,
                file,
                ..
            } => {
                assert_eq!(canonical_nom, expected);
                Some(file)
            }
            other => {
                assert!(
                    matches!(other, NomReconcileOutcome::Reconciled { .. }),
                    "expected Reconciled, got {other:?}"
                );
                None
            }
        }
        .expect("expected Reconciled outcome");

        // Third replica C holding R's snapshot reconciles against merged_node using R as baseline B:
        // Step 2 Rule 1 resolves cleanly without a second conflict!
        let rule1_outcome = reconcile_nom_files(
            Some(&right),
            &right,
            &merged_node,
            utc("2026-12-05T10:12:00Z"),
            30,
            &empty,
            None,
        )
        .expect("Rule 1 clean convergence");
        assert!(matches!(
            rule1_outcome,
            NomReconcileOutcome::Reconciled { canonical_nom, .. } if canonical_nom == expected
        ));
    }

    #[test]
    fn appendix_b3_concurrent_block_additions_with_equal_timestamps() {
        let base = parse_nom(
            "\
NOM 1.0.0

entity_type 8jKaCdOkD2 2026-12-05T10:00:00Z {
    block_type a 2026-12-05T10:00:00Z {
        text \"A\"
    }

    block_type b 2026-12-05T10:00:00Z {
        text \"B\"
    }
}
",
        );
        let left = parse_nom(
            "\
NOM 1.0.0

entity_type 8jKaCdOkD2 2026-12-05T10:05:00Z {
    block_type a 2026-12-05T10:00:00Z {
        text \"A\"
    }

    block_type x 2026-12-05T10:05:00Z {
        text \"X\"
    }

    block_type b 2026-12-05T10:00:00Z {
        text \"B\"
    }
}
",
        );
        let right = parse_nom(
            "\
NOM 1.0.0

entity_type 8jKaCdOkD2 2026-12-05T10:05:00Z {
    block_type a 2026-12-05T10:00:00Z {
        text \"A\"
    }

    block_type b 2026-12-05T10:00:00Z {
        text \"B\"
    }

    block_type y 2026-12-05T10:05:00Z {
        text \"Y\"
    }
}
",
        );
        let empty = BTreeMap::new();
        let lr = reconcile_nom_files(
            Some(&base),
            &left,
            &right,
            utc("2026-12-05T10:10:00Z"),
            30,
            &empty,
            None,
        )
        .expect("reconcile B.3");
        let rl = reconcile_nom_files(
            Some(&base),
            &right,
            &left,
            utc("2026-12-05T10:10:00Z"),
            30,
            &empty,
            None,
        )
        .expect("reconcile B.3 reversed");
        assert_eq!(lr, rl);
        match lr {
            NomReconcileOutcome::Reconciled { file, .. } => {
                let ids: Vec<&str> = file.entity.blocks.iter().map(|b| b.id.as_str()).collect();
                assert_eq!(ids, vec!["a", "x", "b", "y"]);
                assert_eq!(file.entity.modified, utc("2026-12-05T10:05:01Z"));
            }
            other => {
                assert!(
                    matches!(other, NomReconcileOutcome::Reconciled { .. }),
                    "expected Reconciled, got {other:?}"
                );
            }
        }
    }

    #[test]
    fn appendix_b4_expired_tombstone_is_discarded_without_baseline_synthesis() {
        let base = parse_nom(
            "\
NOM 1.0.0

entity_type 8jKaCdOkD2 2026-01-01T00:00:00Z {
    block_type old-sec 2026-01-01T00:00:00Z {
        text \"Old\"
    }
}
",
        );
        let left = base.clone();
        let right = parse_nom(
            "\
NOM 1.0.0

entity_type 8jKaCdOkD2 2026-01-02T00:00:00Z {
}

deleted {
    block old-sec 2026-01-02T00:00:00Z
}
",
        );
        let empty = BTreeMap::new();
        let outcome = reconcile_nom_files(
            Some(&base),
            &left,
            &right,
            utc("2026-02-01T00:00:00Z"),
            30,
            &empty,
            None,
        )
        .expect("expired tombstone reconciliation");
        match outcome {
            NomReconcileOutcome::Reconciled {
                expired_tombstones_pruned,
                file,
                resurrected_block_ids,
                ..
            } => {
                assert_eq!(file.deleted, Vec::new());
                assert_eq!(file.entity.blocks.len(), 1);
                assert_eq!(file.entity.blocks[0].id, "old-sec");
                assert_eq!(expired_tombstones_pruned, vec!["old-sec"]);
                assert_eq!(resurrected_block_ids, vec!["old-sec"]);
            }
            other => {
                assert!(
                    matches!(other, NomReconcileOutcome::Reconciled { .. }),
                    "expected Reconciled, got {other:?}"
                );
            }
        }
    }

    #[test]
    fn parameter_validation_overflow_and_corrupt_remote_handling_enforce_nom_sync_rules() {
        let valid_bytes = b"NOM 1.0.0\n\ndocument 8jKaCdOkD2 2026-06-01T10:00:00Z {\n    text b1 2026-06-01T10:00:00Z {\n        body \"ok\"\n    }\n}\n";
        let handler = NomSyncHandler::new();
        let empty = BTreeMap::new();

        // Corrupt remote bytes yield Conflict(CorruptRemoteFile), never an error or panic.
        let corrupt = handler
            .reconcile(ReconcileInput {
                baseline: None,
                deletion_resolutions: &empty,
                local: valid_bytes,
                mode: CleanupMode::PruneExpired,
                now_utc: utc("2026-06-01T10:05:00Z").to_utc_seconds(),
                relative_path: "Note.nom",
                remote: b"not valid nom {{{",
                retention_days: 30,
            })
            .expect("corrupt remote yields conflict");
        assert!(matches!(
            corrupt,
            ReconcileResult::Conflict(report) if report.kind == ConflictKind::CorruptRemoteFile
        ));

        // Invalid retention_days fails before touching snapshots.
        assert!(matches!(
            handler.reconcile(ReconcileInput {
                baseline: None,
                deletion_resolutions: &empty,
                local: valid_bytes,
                mode: CleanupMode::PruneExpired,
                now_utc: utc("2026-06-01T10:05:00Z").to_utc_seconds(),
                relative_path: "Note.nom",
                remote: valid_bytes,
                retention_days: 0,
            }),
            Err(SyncError::InvalidRetentionDays { retention_days: 0 })
        ));
    }

    #[test]
    fn three_way_deletion_keep_is_not_resurrected_and_does_not_deadlock_expired_tombstone_escalation(
    ) {
        let base_source = "\
NOM 1.0.0

entity_type 8jKaCdOkD2 2026-12-05T10:00:00Z {
    version 1.0.0

    block_type intro 2026-12-05T10:00:00Z {
        text \"Original.\"
    }

    block_type notes 2026-12-05T10:00:00Z {
        text \"Unchanged.\"
    }
}
";
        let local_source = "\
NOM 1.0.0

entity_type 8jKaCdOkD2 2026-12-05T10:00:00Z {
    version 1.0.0

    block_type intro 2026-12-05T10:05:00Z {
        text \"Edited on L.\"
    }

    block_type notes 2026-12-05T10:00:00Z {
        text \"Unchanged.\"
    }
}
";
        let remote_source = "\
NOM 1.0.0

entity_type 8jKaCdOkD2 2026-12-05T10:02:00Z {
    version 1.0.0

    block_type notes 2026-12-05T10:00:00Z {
        text \"Unchanged.\"
    }
}

deleted {
    block intro 2026-12-05T10:02:00Z
}
";
        let base = parse_nom(base_source);
        let local = parse_nom(local_source);
        let remote = parse_nom(remote_source);
        let now_utc = utc("2026-12-05T10:10:00Z");
        let mut resolutions = BTreeMap::new();
        resolutions.insert("intro".to_owned(), DeletionResolution::Keep);

        let pure_outcome = reconcile_nom_files(
            Some(&base),
            &local,
            &remote,
            now_utc,
            30,
            &resolutions,
            None,
        )
        .expect("reconcile with Keep resolution");
        match pure_outcome {
            NomReconcileOutcome::Reconciled {
                resurrected_block_ids,
                ..
            } => {
                assert!(
                    resurrected_block_ids.is_empty(),
                    "explicitly kept block must not be flagged as resurrected: {resurrected_block_ids:?}"
                );
            }
            other => {
                assert!(
                    matches!(other, NomReconcileOutcome::Reconciled { .. }),
                    "expected Reconciled outcome, got {other:?}"
                );
            }
        }

        let strict_handler = NomSyncHandler::new().with_escalate_expired_tombstones(true);
        let handler_outcome = strict_handler
            .reconcile(ReconcileInput {
                baseline: Some(base_source.as_bytes()),
                deletion_resolutions: &resolutions,
                local: local_source.as_bytes(),
                mode: CleanupMode::PruneExpired,
                now_utc: now_utc.to_utc_seconds(),
                relative_path: "Note.nom",
                remote: remote_source.as_bytes(),
                retention_days: 30,
            })
            .expect("strict handler reconcile with Keep resolution");
        assert!(
            matches!(handler_outcome, ReconcileResult::Merged { .. }),
            "Keep resolution against active tombstone must return Merged, got {handler_outcome:?}"
        );
    }

    #[test]
    fn escalate_concurrent_block_edits_respects_step1_identity_validation_and_step2_deletion_conflict(
    ) {
        let handler = NomSyncHandler::new().with_escalate_concurrent_block_edits(true);
        let now_seconds = utc("2026-06-01T10:10:00Z").to_utc_seconds();
        let empty = BTreeMap::new();

        // 1. Baseline EntityMismatch must take precedence over BlockContentConflict.
        let baseline_old_id = b"NOM 1.0.0\n\ndocument OldId00001 2026-06-01T10:00:00Z {\n    text b1 2026-06-01T10:00:00Z {\n        body \"base\"\n    }\n}\n";
        let local_new_id = b"NOM 1.0.0\n\ndocument NewId00002 2026-06-01T10:02:00Z {\n    text b1 2026-06-01T10:02:00Z {\n        body \"local\"\n    }\n}\n";
        let remote_new_id = b"NOM 1.0.0\n\ndocument NewId00002 2026-06-01T10:03:00Z {\n    text b1 2026-06-01T10:03:00Z {\n        body \"remote\"\n    }\n}\n";
        let mismatch_outcome = handler
            .reconcile(ReconcileInput {
                baseline: Some(baseline_old_id),
                deletion_resolutions: &empty,
                local: local_new_id,
                mode: CleanupMode::PruneExpired,
                now_utc: now_seconds,
                relative_path: "Note.nom",
                remote: remote_new_id,
                retention_days: 30,
            })
            .expect("baseline entity mismatch yields Conflict");
        assert!(
            matches!(
                mismatch_outcome,
                ReconcileResult::Conflict(ref report) if report.kind == ConflictKind::EntityMismatch
            ),
            "expected ConflictKind::EntityMismatch, got {mismatch_outcome:?}"
        );

        // 2. Invalid deletion_resolutions keys must fail in Step 1 before BlockContentConflict.
        let mut invalid_resolutions = BTreeMap::new();
        invalid_resolutions.insert("bad id!".to_owned(), DeletionResolution::Keep);
        let invalid_key_result = handler.reconcile(ReconcileInput {
            baseline: None,
            deletion_resolutions: &invalid_resolutions,
            local: local_new_id,
            mode: CleanupMode::PruneExpired,
            now_utc: now_seconds,
            relative_path: "Note.nom",
            remote: remote_new_id,
            retention_days: 30,
        });
        assert!(
            matches!(
                invalid_key_result,
                Err(SyncError::NomBase(error)) if error.code == NomBaseErrorCode::InvalidIdentifier
            ),
            "expected InvalidIdentifier error, got {invalid_key_result:?}"
        );

        let mut oversized_resolutions = BTreeMap::new();
        oversized_resolutions.insert(
            "a".repeat(MAX_IDENTIFIER_LENGTH + 1),
            DeletionResolution::Keep,
        );
        let oversized_key_result = handler.reconcile(ReconcileInput {
            baseline: None,
            deletion_resolutions: &oversized_resolutions,
            local: local_new_id,
            mode: CleanupMode::PruneExpired,
            now_utc: now_seconds,
            relative_path: "Note.nom",
            remote: remote_new_id,
            retention_days: 30,
        });
        assert!(
            matches!(
                oversized_key_result,
                Err(SyncError::NomBase(error)) if error.code == NomBaseErrorCode::LimitExceeded
            ),
            "expected LimitExceeded error, got {oversized_key_result:?}"
        );

        // 3. Step 2 DeletionConflict on b2 must not be shadowed by concurrent edit on b1.
        let base_both = b"NOM 1.0.0\n\ndocument NewId00002 2026-06-01T10:00:00Z {\n    text b1 2026-06-01T10:00:00Z {\n        body \"base-1\"\n    }\n    text b2 2026-06-01T10:00:00Z {\n        body \"base-2\"\n    }\n}\n";
        let local_both = b"NOM 1.0.0\n\ndocument NewId00002 2026-06-01T10:02:00Z {\n    text b1 2026-06-01T10:02:00Z {\n        body \"local-1\"\n    }\n    text b2 2026-06-01T10:02:00Z {\n        body \"local-2\"\n    }\n}\n";
        let remote_both = b"NOM 1.0.0\n\ndocument NewId00002 2026-06-01T10:03:00Z {\n    text b1 2026-06-01T10:03:00Z {\n        body \"remote-1\"\n    }\n}\n\ndeleted {\n    block b2 2026-06-01T10:03:00Z\n}\n";
        let deletion_outcome = handler
            .reconcile(ReconcileInput {
                baseline: Some(base_both),
                deletion_resolutions: &empty,
                local: local_both,
                mode: CleanupMode::PruneExpired,
                now_utc: now_seconds,
                relative_path: "Note.nom",
                remote: remote_both,
                retention_days: 30,
            })
            .expect("step 2 deletion conflict");
        assert!(
            matches!(
                deletion_outcome,
                ReconcileResult::Conflict(ref report)
                    if report.kind == ConflictKind::DeletionConflict
                        && report.block_ids == vec!["b2".to_owned()]
            ),
            "Step 2 DeletionConflict must precede Step 4 BlockContentConflict, got {deletion_outcome:?}"
        );
    }

    #[test]
    fn rule1_kept_block_is_not_flagged_resurrected_after_baseline_tombstone_expires() {
        let base_source = "\
NOM 1.0.0

entity_type 8jKaCdOkD2 2026-01-01T10:00:00Z {
    version 1.0.0

    block_type notes 2026-01-01T10:00:00Z {
        text \"Unchanged.\"
    }
}

deleted {
    block intro 2026-01-01T10:00:00Z
}
";
        let kept_remote_source = "\
NOM 1.0.0

entity_type 8jKaCdOkD2 2026-01-02T10:00:00Z {
    version 1.0.0

    block_type intro 2026-01-02T10:00:00Z {
        text \"Kept after deletion.\"
    }

    block_type notes 2026-01-01T10:00:00Z {
        text \"Unchanged.\"
    }
}
";
        let base = parse_nom(base_source);
        let kept_remote = parse_nom(kept_remote_source);
        let empty = BTreeMap::new();
        let after_expiry = utc("2026-01-31T10:00:00Z");

        let pure_outcome = reconcile_nom_files(
            Some(&base),
            &base,
            &kept_remote,
            after_expiry,
            30,
            &empty,
            None,
        )
        .expect("reconcile Rule 1 kept block after expiry");
        match pure_outcome {
            NomReconcileOutcome::Reconciled {
                resurrected_block_ids,
                ..
            } => {
                assert!(
                    resurrected_block_ids.is_empty(),
                    "Rule 1 post-deletion kept block must not be flagged as resurrected: {resurrected_block_ids:?}"
                );
            }
            other => {
                assert!(
                    matches!(other, NomReconcileOutcome::Reconciled { .. }),
                    "expected Reconciled outcome, got {other:?}"
                );
            }
        }

        let strict_handler = NomSyncHandler::new().with_escalate_expired_tombstones(true);
        let handler_outcome = strict_handler
            .reconcile(ReconcileInput {
                baseline: Some(base_source.as_bytes()),
                deletion_resolutions: &empty,
                local: base_source.as_bytes(),
                mode: CleanupMode::PruneExpired,
                now_utc: after_expiry.to_utc_seconds(),
                relative_path: "Note.nom",
                remote: kept_remote_source.as_bytes(),
                retention_days: 30,
            })
            .expect("strict handler reconcile Rule 1 after expiry");
        assert!(
            matches!(handler_outcome, ReconcileResult::Merged { .. }),
            "Rule 1 kept block must converge cleanly as Merged, got {handler_outcome:?}"
        );
    }

    #[test]
    fn reconciles_entity_and_block_header_attributes_commutatively_with_isolation() {
        struct CommutativeChildUnionMerger;
        impl Layer2BlockMerger for CommutativeChildUnionMerger {
            fn merge_block(
                &self,
                _entity_directive: &str,
                _baseline_block: Option<&BlockNode>,
                local_block: &BlockNode,
                remote_block: &BlockNode,
            ) -> Layer2BlockMergeOutcome {
                let mut merged = BTreeMap::new();
                for member in local_block
                    .children
                    .iter()
                    .chain(remote_block.children.iter())
                {
                    if let BlockMember::Field(field) = member {
                        merged.insert(field.name.clone(), member.clone());
                    }
                }
                Layer2BlockMergeOutcome::Merged(merged.into_values().collect())
            }
        }

        let base = parse_nom(
            "\
NOM 1.0.0

document 8jKaCdOkD2 2026-12-05T10:00:00Z {
    doc_spec 0.1.0

    properties p1 2026-12-05T10:00:00Z {
        status \"Open\"
    }
}
",
        );
        let left = parse_nom(
            "\
NOM 1.0.0

document 8jKaCdOkD2 2026-12-05T10:05:00Z fixed=all {
    doc_spec 0.1.0

    properties p1 2026-12-05T10:00:00Z {
        status \"Open\"
    }
}
",
        );
        let right = parse_nom(
            "\
NOM 1.0.0

document 8jKaCdOkD2 2026-12-05T10:00:00Z {
    doc_spec 0.1.0

    properties p1 2026-12-05T10:06:00Z fixed=top {
        status \"Open\"
    }
}
",
        );
        let now = utc("2026-12-05T10:10:00Z");
        let empty = BTreeMap::new();

        let lr = reconcile_nom_files(Some(&base), &left, &right, now, 30, &empty, None)
            .expect("reconcile L/R");
        let rl = reconcile_nom_files(Some(&base), &right, &left, now, 30, &empty, None)
            .expect("reconcile R/L");
        assert_eq!(
            lr, rl,
            "header attribute reconciliation must be commutative"
        );

        assert!(
            matches!(lr, NomReconcileOutcome::Reconciled { .. }),
            "expected Reconciled outcome, got {lr:?}"
        );
        if let NomReconcileOutcome::Reconciled {
            canonical_nom,
            file,
            ..
        } = lr
        {
            assert_eq!(
                file.entity.attributes.get("fixed").map(String::as_str),
                Some("all")
            );
            assert_eq!(file.entity.modified, utc("2026-12-05T10:05:00Z"));
            assert_eq!(
                file.entity.blocks[0]
                    .attributes
                    .get("fixed")
                    .map(String::as_str),
                Some("top")
            );
            assert_eq!(
                file.entity.blocks[0].modified,
                Some(utc("2026-12-05T10:06:00Z"))
            );
            assert!(canonical_nom.contains("document 8jKaCdOkD2 2026-12-05T10:05:00Z fixed=all {"));
            assert!(canonical_nom.contains("properties p1 2026-12-05T10:06:00Z fixed=top {"));

            let fixed_point = reconcile_nom_files(Some(&base), &file, &file, now, 30, &empty, None)
                .expect("idempotent re-reconcile");
            assert!(
                matches!(fixed_point, NomReconcileOutcome::Reconciled { canonical_nom: ref again, .. } if *again == canonical_nom),
                "header attribute reconciliation must be idempotent"
            );
        }

        // Equal-timestamp concurrent divergence on block header attributes must tie-break
        // commutatively and advance block.modified by +1s without advancing Entity.modified.
        let left_div = parse_nom(
            "\
NOM 1.0.0

document 8jKaCdOkD2 2026-12-05T10:00:00Z {
    doc_spec 0.1.0

    properties p1 2026-12-05T10:05:00Z fixed=bottom {
        status \"Open\"
    }
}
",
        );
        let right_div = parse_nom(
            "\
NOM 1.0.0

document 8jKaCdOkD2 2026-12-05T10:00:00Z {
    doc_spec 0.1.0

    properties p1 2026-12-05T10:05:00Z fixed=top {
        status \"Open\"
    }
}
",
        );
        let div_lr = reconcile_nom_files(Some(&base), &left_div, &right_div, now, 30, &empty, None)
            .expect("div L/R");
        let div_rl = reconcile_nom_files(Some(&base), &right_div, &left_div, now, 30, &empty, None)
            .expect("div R/L");
        assert_eq!(div_lr, div_rl);
        assert!(
            matches!(div_lr, NomReconcileOutcome::Reconciled { .. }),
            "expected Reconciled outcome for equal-timestamp block attr tie-break, got {div_lr:?}"
        );
        if let NomReconcileOutcome::Reconciled { file: div_file, .. } = div_lr {
            assert_eq!(div_file.entity.modified, utc("2026-12-05T10:00:00Z"));
            assert_eq!(
                div_file.entity.blocks[0].modified,
                Some(utc("2026-12-05T10:05:01Z"))
            );
            assert_eq!(
                div_file.entity.blocks[0]
                    .attributes
                    .get("fixed")
                    .map(String::as_str),
                Some("top"),
                "fixed=top > fixed=bottom lexicographically"
            );
        }

        // Layer 2 block merger (`NOM-SYNC-017`) returning Merged(children) with diverging block
        // header attributes must remain strictly commutative and retain winner W[id].attributes.
        let l2_left = parse_nom(
            "\
NOM 1.0.0

document 8jKaCdOkD2 2026-12-05T10:00:00Z {
    doc_spec 0.1.0

    properties p1 2026-12-05T10:05:00Z fixed=bottom {
        alpha \"L\"
    }
}
",
        );
        let l2_right = parse_nom(
            "\
NOM 1.0.0

document 8jKaCdOkD2 2026-12-05T10:00:00Z {
    doc_spec 0.1.0

    properties p1 2026-12-05T10:06:00Z fixed=top {
        beta \"R\"
    }
}
",
        );
        let merger = CommutativeChildUnionMerger;
        let l2_lr = reconcile_nom_files(
            Some(&base),
            &l2_left,
            &l2_right,
            now,
            30,
            &empty,
            Some(&merger),
        )
        .expect("L2 merge L/R");
        let l2_rl = reconcile_nom_files(
            Some(&base),
            &l2_right,
            &l2_left,
            now,
            30,
            &empty,
            Some(&merger),
        )
        .expect("L2 merge R/L");
        assert_eq!(
            l2_lr, l2_rl,
            "Layer 2 block merge with attrs must be commutative"
        );
        assert!(matches!(l2_lr, NomReconcileOutcome::Reconciled { .. }));
        if let NomReconcileOutcome::Reconciled { file: l2_file, .. } = l2_lr {
            assert_eq!(
                l2_file.entity.blocks[0]
                    .attributes
                    .get("fixed")
                    .map(String::as_str),
                Some("top"),
                "must retain rule-blind winner W[id].attributes (10:06:00Z > 10:05:00Z)"
            );
            assert_eq!(
                l2_file.entity.blocks[0].children.len(),
                2,
                "must preserve Layer 2 merged children"
            );
            assert_eq!(
                l2_file.entity.blocks[0].modified,
                Some(utc("2026-12-05T10:06:01Z")),
                "merged children differ from both sides so block.modified advances by +1s"
            );
        }
    }
}
