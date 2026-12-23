// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Local baseline tracking, `NOM Sync 1.0.0` divergence classification, vault integrity/convergence
//! report models, and explicit Step 18 / future vault-sync specification handoff contracts.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt::{Display, Formatter, Result as FmtResult};

use stratomicon_library::nom_base::{BlockNode, FileNode};
use stratomicon_library::{NomUtcTimestamp, SECONDS_PER_DAY};

use crate::revision::Revision;
use crate::sync::remote::RemoteEtag;

/// Milestone label identifying contracts fulfilled by Step 18's `NOM Sync 1.0.0` Merge Engine.
pub const MILESTONE_STEP_18_MERGE_ENGINE: &str = "step-18-merge-engine";

/// Milestone label identifying vault-level contracts awaiting the future TDF-aligned vault sync spec.
pub const MILESTONE_FUTURE_VAULT_SYNC_SPEC: &str = "future-tdf-vault-sync-spec";

/// Typed violation detected while comparing two simulated vaults for convergence.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum ConvergenceViolation {
    /// Both devices contain `relative_path`, but canonical bytes or revisions differ.
    ContentMismatch {
        /// Canonical revision observed on the left device.
        left_revision: Revision,
        /// Vault-relative path where content diverged.
        relative_path: String,
        /// Canonical revision observed on the right device.
        right_revision: Revision,
    },
    /// One of the compared vaults failed standalone integrity verification before comparison.
    IntegrityFailure {
        /// Identifier of the device that failed integrity verification.
        device_id: String,
        /// Underlying integrity violations reported for `device_id`.
        violations: Vec<IntegrityViolation>,
    },
    /// `relative_path` exists on one device but is absent on the other.
    MissingOnDevice {
        /// Identifier of the device missing `relative_path`.
        missing_device: String,
        /// Identifier of the device holding `relative_path`.
        present_device: String,
        /// Vault-relative path missing from `missing_device`.
        relative_path: String,
    },
}

impl Display for ConvergenceViolation {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        match self {
            Self::ContentMismatch {
                left_revision,
                relative_path,
                right_revision,
            } => write!(
                formatter,
                "content mismatch for '{relative_path}' (left={}, right={})",
                left_revision.as_str(),
                right_revision.as_str()
            ),
            Self::IntegrityFailure {
                device_id,
                violations,
            } => write!(
                formatter,
                "device '{device_id}' failed integrity check with {} violation(s)",
                violations.len()
            ),
            Self::MissingOnDevice {
                missing_device,
                present_device,
                relative_path,
            } => write!(
                formatter,
                "'{relative_path}' exists on '{present_device}' but is missing on '{missing_device}'"
            ),
        }
    }
}

/// Per-device local synchronization baseline storing the last cleanly synchronized snapshot `B`
/// for each tracked relative path plus a provisional remote write-sequence watermark.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct DeviceBaselineStore {
    entries: BTreeMap<String, SyncBaselineEntry>,
    max_observed_remote_write_sequence: u64,
}

impl DeviceBaselineStore {
    /// Creates an empty per-device baseline store.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Borrows all tracked baseline entries keyed by normalized vault-relative path.
    #[must_use]
    pub const fn entries(&self) -> &BTreeMap<String, SyncBaselineEntry> {
        &self.entries
    }

    /// Finds the baseline entry whose last synced `.nom` entity carries `entity_id`.
    #[must_use]
    pub fn find_by_entity_id(&self, entity_id: &str) -> Option<&SyncBaselineEntry> {
        self.entries
            .values()
            .find(|entry| entry.entity_id.as_deref() == Some(entity_id))
    }

    /// Looks up the baseline entry for `relative_path`.
    #[must_use]
    pub fn get(&self, relative_path: &str) -> Option<&SyncBaselineEntry> {
        self.entries.get(relative_path)
    }

    /// Inserts or replaces a baseline entry keyed by `entry.relative_path`.
    pub fn insert(&mut self, entry: SyncBaselineEntry) {
        self.entries.insert(entry.relative_path.clone(), entry);
    }

    /// Returns `true` when no baseline entries have been recorded yet.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    /// Returns the number of tracked baseline entries.
    #[must_use]
    pub fn len(&self) -> usize {
        self.entries.len()
    }

    /// Returns the highest remote write sequence observed across completed sync cycles.
    #[must_use]
    pub const fn max_observed_remote_write_sequence(&self) -> u64 {
        self.max_observed_remote_write_sequence
    }

    /// Advances the observed remote write sequence watermark monotonically.
    pub fn record_remote_write_sequence(&mut self, write_sequence: u64) {
        if write_sequence > self.max_observed_remote_write_sequence {
            self.max_observed_remote_write_sequence = write_sequence;
        }
    }

    /// Removes the baseline entry for `relative_path`, returning it if present.
    pub fn remove(&mut self, relative_path: &str) -> Option<SyncBaselineEntry> {
        self.entries.remove(relative_path)
    }
}

/// Typed integrity violation detected inside a single simulated vault.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum IntegrityViolation {
    /// Two or more `.nom` files on disk declare the same `<entity_id>`.
    DuplicateEntityId {
        /// Colliding 10-character Base62 entity identifier.
        entity_id: String,
        /// Sorted vault-relative paths claiming `entity_id`.
        paths: Vec<String>,
    },
    /// `SQLite` index health is not [`crate::IndexHealthStatus::Current`] or has dirty paths.
    IndexNotCurrent {
        /// Human-readable summary of the non-current index health snapshot.
        detail: String,
    },
    /// A `.nom` file on disk failed `NOM Base 1.0.0` Layer 1 parsing or structural validation.
    InvalidNomFile {
        /// Sanitized parse error detail.
        detail: String,
        /// Vault-relative path of the invalid `.nom` file.
        relative_path: String,
    },
    /// On-disk `.nom` entity metadata or revision disagreed with `CoreApi` / `SQLite` index state.
    IndexOutOfSync {
        /// Sanitized explanation of the disk-vs-index discrepancy.
        detail: String,
        /// Vault-relative path or entity ID affected.
        target: String,
    },
    /// Failed to inspect vault files or index health through `CoreApi`.
    InspectionFailed {
        /// Sanitized core error summary.
        detail: String,
    },
}

impl Display for IntegrityViolation {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        match self {
            Self::DuplicateEntityId { entity_id, paths } => write!(
                formatter,
                "duplicate entity ID '{entity_id}' across files: {}",
                paths.join(", ")
            ),
            Self::IndexNotCurrent { detail } => {
                write!(formatter, "index health is not current: {detail}")
            }
            Self::InvalidNomFile {
                detail,
                relative_path,
            } => write!(formatter, "invalid NOM file '{relative_path}': {detail}"),
            Self::IndexOutOfSync { detail, target } => {
                write!(formatter, "index mismatch for '{target}': {detail}")
            }
            Self::InspectionFailed { detail } => {
                write!(formatter, "vault integrity inspection failed: {detail}")
            }
        }
    }
}

/// Explicit contract marker pairing a detected divergence with the downstream milestone responsible
/// for reconciling it (Step 18 `NOM Sync 1.0.0` Merge Engine or future TDF-aligned vault sync spec).
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Step18HandoffContract {
    /// Classified conflict or divergence observed during simulation.
    pub conflict: SyncConflictKind,
    /// Downstream milestone owning full resolution of this condition.
    pub owner_milestone: &'static str,
    /// Authoritative `NOM Sync 1.0.0` rule ID or open-boundary reference.
    pub spec_reference: &'static str,
    /// Concise factual contract expectation that the downstream implementation must satisfy.
    pub summary: String,
}

/// Last cleanly synchronized snapshot `B` recorded for one vault file on one simulated device.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SyncBaselineEntry {
    /// Exact raw bytes present on both local disk and remote when this baseline was recorded.
    pub content_bytes: Vec<u8>,
    /// Optional `<entity_id>` for Layer-1-valid `.nom` entities.
    pub entity_id: Option<String>,
    /// Canonical local `sha256:<64-hex>` content revision at sync completion.
    pub local_revision: Revision,
    /// Normalized vault-relative forward-slash path.
    pub relative_path: String,
    /// Strong remote `ETag` observed after the last successful push or pull.
    pub remote_etag: RemoteEtag,
    /// Device clock UTC instant when this baseline entry was recorded.
    pub synced_at: NomUtcTimestamp,
}

/// Structured classification of conflicts, fault gates, and contract handoffs observed during sync.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum SyncConflictKind {
    /// Both local and remote modified the same surviving Top-Level `<block_id>` concurrently.
    ConcurrentBlockEdit {
        /// Colliding Top-Level `<block_id>`.
        block_id: String,
        /// Stable `<entity_id>` of the entity.
        entity_id: String,
        /// Vault-relative path of the `.nom` file.
        relative_path: String,
    },
    /// Both local and remote modified Entity-level fields or live Top-Level Block order concurrently.
    ConcurrentEntityMetadataEdit {
        /// Stable `<entity_id>` of the entity.
        entity_id: String,
        /// Vault-relative path of the `.nom` file.
        relative_path: String,
    },
    /// Remote payload failed UTF-8 or `NOM Base 1.0.0` validation; intact local file was preserved.
    CorruptRemoteFile {
        /// Sanitized reason describing why the remote payload was rejected.
        detail: String,
        /// Vault-relative path of the corrupted remote object.
        relative_path: String,
    },
    /// Live Top-Level Block(s) collided with active opposing `deleted` tombstones (`NOM-SYNC-011`).
    DeletionConflict {
        /// Sorted ascending ASCII list of unresolved conflicting `<block_id>`s.
        block_ids: Vec<String>,
        /// Stable `<entity_id>` of the entity.
        entity_id: String,
        /// Vault-relative path of the `.nom` file.
        relative_path: String,
    },
    /// Two distinct files on local and remote claim the same `<entity_id>` without a baseline move.
    DuplicateEntityId {
        /// Colliding `<entity_id>`.
        entity_id: String,
        /// Local vault-relative path already owning `entity_id`.
        local_path: String,
        /// Remote vault-relative path also claiming `entity_id`.
        remote_path: String,
    },
    /// Local and remote files at `relative_path` disagree on `<entity_id>` or `<entity_directive>` (`NOM-SYNC-010`).
    EntityMismatch {
        /// Local `<entity_directive>`.
        local_directive: String,
        /// Local `<entity_id>`.
        local_entity_id: String,
        /// Vault-relative path where identity disagreed.
        relative_path: String,
        /// Remote `<entity_directive>`.
        remote_directive: String,
        /// Remote `<entity_id>`.
        remote_entity_id: String,
    },
    /// Same `<entity_id>` was moved or renamed to two different paths concurrently.
    EntityPathDivergence {
        /// Shared `<entity_id>` moved differently on both replicas.
        entity_id: String,
        /// Destination path chosen locally.
        local_path: String,
        /// Destination path chosen remotely.
        remote_path: String,
    },
    /// Offline replica still holds a live Top-Level Block whose opposing tombstone expired or pruned (`NOM-SYNC-008` #4).
    ExpiredTombstoneResurrection {
        /// Top-Level `<block_id>` surviving after tombstone expiry/pruning.
        block_id: String,
        /// Original tombstone timestamp when still present unpruned on the opposing snapshot.
        deleted_at: Option<NomUtcTimestamp>,
        /// Stable `<entity_id>` of the entity.
        entity_id: String,
        /// Vault-relative path of the `.nom` file.
        relative_path: String,
        /// Effective `retention_days` window evaluated against `now_utc`.
        retention_days: i64,
    },
    /// One side deleted a tracked file while the opposing side modified it since baseline.
    FileEditDeleteConflict {
        /// True when the local replica deleted the file and remote modified it; false if reversed.
        deleted_locally: bool,
        /// Vault-relative path affected.
        relative_path: String,
    },
    /// Remote store regressed below the device's previously synced state (backup restore detected).
    RemoteRollbackSuspected {
        /// Strong `ETag` previously synced by this device before remote rollback.
        baseline_etag: RemoteEtag,
        /// Observed remote `ETag` after rollback (`None` if a post-backup file vanished on remote).
        observed_etag: Option<RemoteEtag>,
        /// Vault-relative path protected from silent overwrite or deletion.
        relative_path: String,
    },
}

/// Summary produced by one deterministic [`crate::SyncSimulator::sync_device`] cycle.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct SyncCycleSummary {
    /// Unresolved conflicts or safety gates triggered during this sync cycle.
    pub conflicts: Vec<SyncConflictKind>,
    /// Vault-relative paths cleanly deleted locally to match an unconflicted remote deletion.
    pub deleted_local: Vec<String>,
    /// Vault-relative paths cleanly deleted on remote via CAS to match an unconflicted local deletion.
    pub deleted_remote: Vec<String>,
    /// Explicit Step 18 / future vault-sync handoff contracts recorded during this cycle.
    pub handoffs: Vec<Step18HandoffContract>,
    /// Vault-relative paths cleanly pulled from remote and reconciled into `CoreApi` / `SQLite`.
    pub pulled: Vec<String>,
    /// Vault-relative paths cleanly pushed to remote via CAS `If-None-Match` or `If-Match`.
    pub pushed: Vec<String>,
    /// Vault-relative paths already synchronized with zero disk or remote writes needed.
    pub unchanged: Vec<String>,
}

impl SyncCycleSummary {
    /// Returns `true` when any conflict or safety gate withheld publication during this cycle.
    #[must_use]
    pub fn has_unresolved_conflicts(&self) -> bool {
        !self.conflicts.is_empty()
    }

    /// Records a conflict alongside its explicit downstream milestone handoff contract.
    pub(crate) fn record_handoff(&mut self, handoff: Step18HandoffContract) {
        self.conflicts.push(handoff.conflict.clone());
        self.handoffs.push(handoff);
    }
}

/// Positive confirmation report produced by [`crate::SyncSimulator::verify_vaults_converged`].
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VaultConvergenceReport {
    /// Number of tracked vault files verified as byte- and revision-identical across both vaults.
    pub converged_file_count: usize,
    /// Left device identifier.
    pub left_device_id: String,
    /// Right device identifier.
    pub right_device_id: String,
}

/// Positive confirmation report produced by [`crate::SyncSimulator::verify_device_integrity`].
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VaultIntegrityReport {
    /// Device identifier verified.
    pub device_id: String,
    /// Number of Layer-1-valid `.nom` entities verified on disk and in `SQLite`.
    pub indexed_entity_count: usize,
    /// Total tracked vault files scanned.
    pub tracked_file_count: usize,
}

/// Classifies all `NOM Sync 1.0.0` divergences between `local` and `remote` (with optional
/// baseline `baseline`) without mutating either snapshot.
///
/// Enforces read-only screening strictly per `NOM-SYNC-008`, `NOM-SYNC-010`, `NOM-SYNC-011`,
/// `NOM-SYNC-012`, `NOM-SYNC-013`, and `NOM-SYNC-014`, returning typed handoff contracts for
/// Step 18's full six-step Merge Engine.
#[must_use]
pub fn classify_nom_divergence(
    baseline: Option<&FileNode>,
    local: &FileNode,
    remote: &FileNode,
    relative_path: &str,
    now_utc: NomUtcTimestamp,
    retention_days: i64,
) -> Vec<Step18HandoffContract> {
    if local.entity.id != remote.entity.id || local.entity.directive != remote.entity.directive {
        return vec![Step18HandoffContract {
            conflict: SyncConflictKind::EntityMismatch {
                local_directive: local.entity.directive.clone(),
                local_entity_id: local.entity.id.clone(),
                relative_path: relative_path.to_owned(),
                remote_directive: remote.entity.directive.clone(),
                remote_entity_id: remote.entity.id.clone(),
            },
            owner_milestone: MILESTONE_STEP_18_MERGE_ENGINE,
            spec_reference: "NOM-SYNC-010",
            summary: "Identity gate must abort reconciliation with EntityMismatch without mutating storage.".to_owned(),
        }];
    }

    let entity_id = local.entity.id.as_str();
    let retention_seconds = retention_days.saturating_mul(SECONDS_PER_DAY);
    let now_seconds = now_utc.to_utc_seconds();

    let mut active_deleted_local: BTreeMap<&str, NomUtcTimestamp> = BTreeMap::new();
    let mut expired_deleted_local: BTreeMap<&str, NomUtcTimestamp> = BTreeMap::new();
    partition_tombstones(
        local,
        now_seconds,
        retention_seconds,
        &mut active_deleted_local,
        &mut expired_deleted_local,
    );

    let mut active_deleted_remote: BTreeMap<&str, NomUtcTimestamp> = BTreeMap::new();
    let mut expired_deleted_remote: BTreeMap<&str, NomUtcTimestamp> = BTreeMap::new();
    partition_tombstones(
        remote,
        now_seconds,
        retention_seconds,
        &mut active_deleted_remote,
        &mut expired_deleted_remote,
    );

    let local_blocks = map_top_level_blocks(local);
    let remote_blocks = map_top_level_blocks(remote);
    let baseline_blocks = baseline.map(map_top_level_blocks).unwrap_or_default();
    let baseline_deleted = baseline.map(map_tombstones).unwrap_or_default();

    let mut handoffs = Vec::new();
    let mut deletion_conflicts = Vec::new();

    // Screen live-versus-active-tombstone pairs per NOM-SYNC-011 Step 2.3.
    let mut combined_active_deleted: BTreeMap<&str, NomUtcTimestamp> = BTreeMap::new();
    for (&block_id, &deleted_at) in active_deleted_local
        .iter()
        .chain(active_deleted_remote.iter())
    {
        combined_active_deleted
            .entry(block_id)
            .and_modify(|existing| {
                if deleted_at > *existing {
                    *existing = deleted_at;
                }
            })
            .or_insert(deleted_at);
    }

    for (&block_id, &tombstone_at) in &combined_active_deleted {
        let live_block = local_blocks
            .get(block_id)
            .or_else(|| remote_blocks.get(block_id))
            .copied();
        let Some(live_block) = live_block else {
            continue;
        };
        if is_nom_sync_deletion_conflict(
            baseline,
            &baseline_blocks,
            &baseline_deleted,
            block_id,
            live_block,
            tombstone_at,
        ) {
            deletion_conflicts.push(block_id.to_owned());
        }
    }

    if !deletion_conflicts.is_empty() {
        deletion_conflicts.sort();
        handoffs.push(Step18HandoffContract {
            conflict: SyncConflictKind::DeletionConflict {
                block_ids: deletion_conflicts,
                entity_id: entity_id.to_owned(),
                relative_path: relative_path.to_owned(),
            },
            owner_milestone: MILESTONE_STEP_18_MERGE_ENGINE,
            spec_reference: "NOM-SYNC-011",
            summary: "Reconciler must withhold publication and return DeletionConflict(block_ids) until explicit Keep/Delete resolutions are supplied.".to_owned(),
        });
    }

    // Screen expired or already-pruned tombstones against offline surviving blocks (NOM-SYNC-008 #4).
    let mut seen_resurrections: BTreeSet<&str> = BTreeSet::new();
    for (&block_id, &deleted_at) in expired_deleted_local
        .iter()
        .chain(expired_deleted_remote.iter())
    {
        if (local_blocks.contains_key(block_id) || remote_blocks.contains_key(block_id))
            && !combined_active_deleted.contains_key(block_id)
            && seen_resurrections.insert(block_id)
        {
            handoffs.push(Step18HandoffContract {
                conflict: SyncConflictKind::ExpiredTombstoneResurrection {
                    block_id: block_id.to_owned(),
                    deleted_at: Some(deleted_at),
                    entity_id: entity_id.to_owned(),
                    relative_path: relative_path.to_owned(),
                    retention_days,
                },
                owner_milestone: MILESTONE_STEP_18_MERGE_ENGINE,
                spec_reference: "NOM-SYNC-008 #4 / NOM-SYNC-011",
                summary: "Expired tombstone must be discarded without baseline synthesis; surviving offline block reconciles as a newly added Top-Level Block.".to_owned(),
            });
        }
    }

    if baseline.is_some() {
        for &block_id in baseline_blocks.keys() {
            let live_on_local = local_blocks.contains_key(block_id);
            let live_on_remote = remote_blocks.contains_key(block_id);
            if live_on_local != live_on_remote
                && !combined_active_deleted.contains_key(block_id)
                && seen_resurrections.insert(block_id)
            {
                handoffs.push(Step18HandoffContract {
                    conflict: SyncConflictKind::ExpiredTombstoneResurrection {
                        block_id: block_id.to_owned(),
                        deleted_at: None,
                        entity_id: entity_id.to_owned(),
                        relative_path: relative_path.to_owned(),
                        retention_days,
                    },
                    owner_milestone: MILESTONE_STEP_18_MERGE_ENGINE,
                    spec_reference: "NOM-SYNC-008 #4 / NOM-SYNC-011",
                    summary: "Pruned tombstone absent on deleting replica must never be synthesized from baseline B; offline block reconciles as newly added.".to_owned(),
                });
            }
        }
    }

    // Screen concurrent edits on two-sided surviving blocks per NOM-SYNC-013 Step 4.
    for (&block_id, &local_block) in &local_blocks {
        let Some(&remote_block) = remote_blocks.get(block_id) else {
            continue;
        };
        if block_payload_equals(local_block, remote_block) {
            continue;
        }
        let baseline_matches_local = baseline_blocks
            .get(block_id)
            .is_some_and(|base| block_payload_equals(base, local_block));
        let baseline_matches_remote = baseline_blocks
            .get(block_id)
            .is_some_and(|base| block_payload_equals(base, remote_block));
        if !baseline_matches_local && !baseline_matches_remote {
            handoffs.push(Step18HandoffContract {
                conflict: SyncConflictKind::ConcurrentBlockEdit {
                    block_id: block_id.to_owned(),
                    entity_id: entity_id.to_owned(),
                    relative_path: relative_path.to_owned(),
                },
                owner_milestone: MILESTONE_STEP_18_MERGE_ENGINE,
                spec_reference: "NOM-SYNC-013 / NOM-SYNC-006",
                summary: "Reconciler must run commutative Step 4 block reconciliation (LWW + canonical byte tie-break or Layer 2 merge_block) with clock-free modified assignment.".to_owned(),
            });
        }
    }

    // Screen Entity-level field or live-order divergence if no narrower conflict captured it, or if
    // both sides mutated Entity metadata concurrently.
    let entity_fields_diverged = local.entity.fields != remote.entity.fields
        && baseline.is_none_or(|base| {
            local.entity.fields != base.entity.fields && remote.entity.fields != base.entity.fields
        });
    if handoffs.is_empty() || entity_fields_diverged {
        handoffs.push(Step18HandoffContract {
            conflict: SyncConflictKind::ConcurrentEntityMetadataEdit {
                entity_id: entity_id.to_owned(),
                relative_path: relative_path.to_owned(),
            },
            owner_milestone: MILESTONE_STEP_18_MERGE_ENGINE,
            spec_reference: "NOM-SYNC-012 / NOM-SYNC-014",
            summary: "Reconciler must run commutative 6-step NOM Sync 1.0.0 pipeline for non-overlapping blocks, entity fields, and surviving block order.".to_owned(),
        });
    }

    handoffs
}

/// Evaluates `NOM-SYNC-011` Step 2.3 Rules 1 through 4 for one live-versus-active-tombstone pair.
fn is_nom_sync_deletion_conflict(
    baseline: Option<&FileNode>,
    baseline_blocks: &BTreeMap<&str, &BlockNode>,
    baseline_deleted: &BTreeMap<&str, NomUtcTimestamp>,
    block_id: &str,
    live_block: &BlockNode,
    tombstone_at: NomUtcTimestamp,
) -> bool {
    let live_modified = live_block.modified.unwrap_or(NomUtcTimestamp {
        day: 1,
        hour: 0,
        minute: 0,
        month: 1,
        second: 0,
        year: 1,
    });
    if baseline.is_some() {
        // Rule 1: Live wins cleanly after prior Keep resolution.
        if baseline_deleted.get(block_id) == Some(&tombstone_at) && live_modified > tombstone_at {
            return false;
        }
        // Rule 2: Deletion wins cleanly when live side did not edit payload relative to baseline.
        if let Some(&base_block) = baseline_blocks.get(block_id) {
            if block_payload_equals(live_block, base_block) && live_modified <= tombstone_at {
                return false;
            }
        }
        return true;
    }
    // Rule 3 (2-way): Deletion wins cleanly only when live_block.modified <= tombstone_at.
    live_modified > tombstone_at
}

/// Compares two Top-Level Block payloads `(directive, id, children)` per `NOM-MODEL-003`.
fn block_payload_equals(left: &BlockNode, right: &BlockNode) -> bool {
    left.directive == right.directive && left.id == right.id && left.children == right.children
}

/// Maps Top-Level `<block_id>` to its [`BlockNode`] in deterministic sorted key order.
fn map_top_level_blocks(file: &FileNode) -> BTreeMap<&str, &BlockNode> {
    file.entity
        .blocks
        .iter()
        .map(|block| (block.id.as_str(), block))
        .collect()
}

/// Maps `<block_id>` to its recorded `<deleted_at_utc>` tombstone timestamp.
fn map_tombstones(file: &FileNode) -> BTreeMap<&str, NomUtcTimestamp> {
    file.deleted
        .iter()
        .map(|record| (record.block_id.as_str(), record.deleted_at))
        .collect()
}

/// Splits `file.deleted` into active vs. expired entries using exact `NOM-SYNC-008` signed math.
fn partition_tombstones<'a>(
    file: &'a FileNode,
    now_seconds: i64,
    retention_seconds: i64,
    active: &mut BTreeMap<&'a str, NomUtcTimestamp>,
    expired: &mut BTreeMap<&'a str, NomUtcTimestamp>,
) {
    for record in &file.deleted {
        let age_seconds = now_seconds.saturating_sub(record.deleted_at.to_utc_seconds());
        if age_seconds >= retention_seconds {
            expired.insert(record.block_id.as_str(), record.deleted_at);
        } else {
            active.insert(record.block_id.as_str(), record.deleted_at);
        }
    }
}

#[cfg(test)]
mod tests {
    use stratomicon_library::nom_base::parse_nom_base_str;

    use super::*;

    fn parse_utc(raw: &str) -> NomUtcTimestamp {
        NomUtcTimestamp::parse_strict(raw).expect("valid UTC timestamp")
    }

    fn parse_nom(source: &str) -> FileNode {
        parse_nom_base_str(source).expect("valid NOM fixture")
    }

    #[test]
    fn classify_nom_divergence_enforces_identity_gate_and_clock_skew_tombstone_safety() {
        let local = parse_nom(
            "NOM 1.0.0\n\ndocument 1aBcDeFgHi 2026-06-01T10:00:00Z {\n    text b1 2026-06-01T10:00:00Z {\n        body \"A\"\n    }\n}\n",
        );
        let different_id = parse_nom(
            "NOM 1.0.0\n\ndocument 9zYxWvUtSr 2026-06-01T10:00:00Z {\n    text b1 2026-06-01T10:00:00Z {\n        body \"B\"\n    }\n}\n",
        );
        let mismatch = classify_nom_divergence(
            None,
            &local,
            &different_id,
            "Note.nom",
            parse_utc("2026-06-01T10:05:00Z"),
            30,
        );
        assert!(matches!(
            mismatch.as_slice(),
            [Step18HandoffContract {
                conflict: SyncConflictKind::EntityMismatch { .. },
                spec_reference: "NOM-SYNC-010",
                ..
            }]
        ));

        // Tombstone timestamp in the future relative to now_utc (clock skew) MUST stay active
        // (NOM-SYNC-008 #2) and raise DeletionConflict against an edited live block (NOM-SYNC-011).
        let baseline = parse_nom(
            "NOM 1.0.0\n\ndocument 1aBcDeFgHi 2026-06-01T10:00:00Z {\n    text b1 2026-06-01T10:00:00Z {\n        body \"Base\"\n    }\n}\n",
        );
        let edited_live = parse_nom(
            "NOM 1.0.0\n\ndocument 1aBcDeFgHi 2026-06-01T10:00:00Z {\n    text b1 2026-06-01T10:05:00Z {\n        body \"Edited\"\n    }\n}\n",
        );
        let skewed_deleted = parse_nom(
            "NOM 1.0.0\n\ndocument 1aBcDeFgHi 2026-06-01T12:00:00Z {\n}\n\ndeleted {\n    block b1 2026-06-01T12:00:00Z\n}\n",
        );
        let skewed = classify_nom_divergence(
            Some(&baseline),
            &edited_live,
            &skewed_deleted,
            "Note.nom",
            parse_utc("2026-06-01T09:00:00Z"),
            30,
        );
        assert!(skewed.iter().any(|handoff| matches!(
            &handoff.conflict,
            SyncConflictKind::DeletionConflict { block_ids, .. } if block_ids == &vec!["b1".to_owned()]
        )));
    }
}
