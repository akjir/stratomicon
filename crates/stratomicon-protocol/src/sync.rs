// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Shared wire DTOs for synchronization status ([`SyncStatusDto`]), cycle summaries
//! ([`SyncCycleSummaryDto`]), deletion resolutions ([`DeletionResolutionDto`]), and unresolved
//! conflict reports ([`SyncConflictReportDto`]).

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use stratomicon_core::{
    ConflictKind, DeletionResolution, ResolveSyncConflictRequest, SyncBlockMergeChoice,
    SyncConflictBlockDiff, SyncConflictBlockStatus, SyncConflictDetail, SyncConflictReport,
    SyncConflictResolutionResult, SyncConflictResolutionStrategy, SyncConflictSideSnapshot,
    SyncCycleSummary, SyncStatusSnapshot,
};

/// Wire classification of an unresolved synchronization conflict (`snake_case`).
#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ConflictKindDto {
    /// Concurrent modification of an opaque binary or non-`.nom` vault file.
    BinaryConflict,
    /// Concurrent modification of the same surviving Top-Level Block under strict escalation.
    BlockContentConflict,
    /// Remote payload failed UTF-8, `NOM Base 1.0.0`, or format integrity validation.
    CorruptRemoteFile,
    /// Live Top-Level Block(s) collided with active opposing `deleted` tombstones (`NOM-SYNC-011`).
    DeletionConflict,
    /// Two distinct files on local and remote claim the same `<entity_id>` without a baseline move.
    DuplicateEntityId,
    /// Local and remote files at the same path disagree on `<entity_id>` or `<entity_directive>`.
    EntityMismatch,
    /// Expired or pruned tombstone collided with an offline surviving Top-Level Block.
    ExpiredTombstone,
    /// One side deleted a tracked file while the opposing side modified it since baseline.
    FileEditDeleteConflict,
    /// Same `<entity_id>` was moved or renamed to two distinct paths concurrently.
    PathConflict,
    /// Owning plugin sync hook deferred conflict resolution to the user or failed safely.
    PluginConflict,
    /// Remote store regressed below the device's previously synced state (backup restore detected).
    SyncGenerationRollback,
}

impl From<ConflictKind> for ConflictKindDto {
    fn from(kind: ConflictKind) -> Self {
        match kind {
            ConflictKind::BinaryConflict => Self::BinaryConflict,
            ConflictKind::BlockContentConflict => Self::BlockContentConflict,
            ConflictKind::CorruptRemoteFile => Self::CorruptRemoteFile,
            ConflictKind::DeletionConflict => Self::DeletionConflict,
            ConflictKind::DuplicateEntityId => Self::DuplicateEntityId,
            ConflictKind::EntityMismatch => Self::EntityMismatch,
            ConflictKind::ExpiredTombstone => Self::ExpiredTombstone,
            ConflictKind::FileEditDeleteConflict => Self::FileEditDeleteConflict,
            ConflictKind::PathConflict => Self::PathConflict,
            ConflictKind::PluginConflict => Self::PluginConflict,
            ConflictKind::SyncGenerationRollback => Self::SyncGenerationRollback,
        }
    }
}

impl From<ConflictKindDto> for ConflictKind {
    fn from(kind: ConflictKindDto) -> Self {
        match kind {
            ConflictKindDto::BinaryConflict => Self::BinaryConflict,
            ConflictKindDto::BlockContentConflict => Self::BlockContentConflict,
            ConflictKindDto::CorruptRemoteFile => Self::CorruptRemoteFile,
            ConflictKindDto::DeletionConflict => Self::DeletionConflict,
            ConflictKindDto::DuplicateEntityId => Self::DuplicateEntityId,
            ConflictKindDto::EntityMismatch => Self::EntityMismatch,
            ConflictKindDto::ExpiredTombstone => Self::ExpiredTombstone,
            ConflictKindDto::FileEditDeleteConflict => Self::FileEditDeleteConflict,
            ConflictKindDto::PathConflict => Self::PathConflict,
            ConflictKindDto::PluginConflict => Self::PluginConflict,
            ConflictKindDto::SyncGenerationRollback => Self::SyncGenerationRollback,
        }
    }
}

/// Wire representation of an explicit `NOM-SYNC-011` `DeletionConflict` resolution choice.
#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DeletionResolutionDto {
    /// Confirm block deletion with monotonic tombstone advancement.
    Delete,
    /// Retain the live Top-Level Block with monotonic revision advancement.
    Keep,
}

impl From<DeletionResolution> for DeletionResolutionDto {
    fn from(resolution: DeletionResolution) -> Self {
        match resolution {
            DeletionResolution::Delete => Self::Delete,
            DeletionResolution::Keep => Self::Keep,
        }
    }
}

impl From<DeletionResolutionDto> for DeletionResolution {
    fn from(resolution: DeletionResolutionDto) -> Self {
        match resolution {
            DeletionResolutionDto::Delete => Self::Delete,
            DeletionResolutionDto::Keep => Self::Keep,
        }
    }
}

/// Serializable camelCase conflict report handoff contract for UI conflict resolution workflows.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncConflictReportDto {
    /// Optional bounded UTF-8 preview excerpt of common ancestor baseline `B`.
    pub base_excerpt: Option<String>,
    /// Optional canonical `sha256:<64-lowercase-hex>` revision of baseline `B`.
    pub base_revision: Option<String>,
    /// Sorted ascending ASCII list of affected Top-Level `<block_id>`s when applicable.
    pub block_ids: Vec<String>,
    /// Optional conflict copy relative path created by `keep_both` strategies.
    pub conflict_copy_path: Option<String>,
    /// Deterministic conflict identifier (`sc-<16-lowercase-hex>`).
    pub conflict_id: String,
    /// UTC timestamp when the conflict was detected (`YYYY-MM-DDTHH:MM:SSZ`).
    pub detected_at: String,
    /// Sanitized Sentence-case explanation safe to display in UI and logs.
    pub detail: String,
    /// Optional stable 10-character Base62 `<entity_id>` of the affected `.nom` entity.
    pub entity_id: Option<String>,
    /// Identifier of the `SyncHandler` or engine subsystem that reported this conflict.
    pub handler_id: String,
    /// Machine-readable `snake_case` classification of this conflict.
    pub kind: ConflictKindDto,
    /// Optional bounded UTF-8 preview excerpt of local revision `L`.
    pub local_excerpt: Option<String>,
    /// Optional local vault-relative path (set when differing from `remote_path`).
    pub local_path: Option<String>,
    /// Optional canonical `sha256:<64-lowercase-hex>` revision of local `L`.
    pub local_revision: Option<String>,
    /// Primary normalized vault-relative path affected by this conflict.
    pub relative_path: String,
    /// Optional strong `ETag` observed on the remote object.
    pub remote_etag: Option<String>,
    /// Optional bounded UTF-8 preview excerpt of remote revision `R`.
    pub remote_excerpt: Option<String>,
    /// Optional remote vault-relative path (set when differing from `local_path`).
    pub remote_path: Option<String>,
    /// Optional canonical `sha256:<64-lowercase-hex>` revision of remote `R`.
    pub remote_revision: Option<String>,
}

impl From<SyncConflictReport> for SyncConflictReportDto {
    fn from(report: SyncConflictReport) -> Self {
        Self {
            base_excerpt: report.base_excerpt,
            base_revision: report.base_revision,
            block_ids: report.block_ids,
            conflict_copy_path: report.conflict_copy_path,
            conflict_id: report.conflict_id,
            detected_at: report.detected_at.to_string(),
            detail: report.detail,
            entity_id: report.entity_id,
            handler_id: report.handler_id,
            kind: ConflictKindDto::from(report.kind),
            local_excerpt: report.local_excerpt,
            local_path: report.local_path,
            local_revision: report.local_revision,
            relative_path: report.relative_path,
            remote_etag: report.remote_etag,
            remote_excerpt: report.remote_excerpt,
            remote_path: report.remote_path,
            remote_revision: report.remote_revision,
        }
    }
}

/// Serializable camelCase summary of one completed synchronization engine cycle.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncCycleSummaryDto {
    /// Unresolved conflicts detected or remaining active during this cycle.
    pub conflicts: Vec<SyncConflictReportDto>,
    /// Paths deferred without overwriting because local disk changed concurrently (OCC).
    pub deferred_local_occ: Vec<String>,
    /// Paths deleted locally to match unconflicted remote deletions.
    pub deleted_local: Vec<String>,
    /// Paths deleted on remote via CAS to match unconflicted local deletions.
    pub deleted_remote: Vec<String>,
    /// Paths reconciled cleanly via `SyncHandler`.
    pub merged: Vec<String>,
    /// Destination paths moved locally from single-sided remote entity moves.
    pub moved_local: Vec<String>,
    /// Destination paths moved remotely from single-sided local entity moves.
    pub moved_remote: Vec<String>,
    /// Paths pulled cleanly from remote into local disk and `SQLite`.
    pub pulled: Vec<String>,
    /// Paths pushed cleanly to remote via CAS `If-None-Match` or `If-Match`.
    pub pushed: Vec<String>,
    /// Paths already synchronized with zero local or remote mutations.
    pub unchanged: Vec<String>,
}

impl From<SyncCycleSummary> for SyncCycleSummaryDto {
    fn from(summary: SyncCycleSummary) -> Self {
        Self {
            conflicts: summary
                .conflicts
                .into_iter()
                .map(SyncConflictReportDto::from)
                .collect(),
            deferred_local_occ: summary.deferred_local_occ,
            deleted_local: summary.deleted_local,
            deleted_remote: summary.deleted_remote,
            merged: summary.merged,
            moved_local: summary.moved_local,
            moved_remote: summary.moved_remote,
            pulled: summary.pulled,
            pushed: summary.pushed,
            unchanged: summary.unchanged,
        }
    }
}

/// Serializable camelCase snapshot of a vault's local synchronization state.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncStatusDto {
    /// Number of files currently tracked in `.stratomicon/sync/baseline.json`.
    pub baseline_entry_count: usize,
    /// Highest observed monotonic remote sync generation watermark.
    pub last_sync_generation: u64,
    /// UTC timestamp of the most recently completed sync cycle (`YYYY-MM-DDTHH:MM:SSZ`), if any.
    pub last_synced_at: Option<String>,
    /// Number of unresolved conflicts currently persisted in `.stratomicon/sync/conflicts.json`.
    pub unresolved_conflict_count: usize,
}

impl From<SyncStatusSnapshot> for SyncStatusDto {
    fn from(status: SyncStatusSnapshot) -> Self {
        Self {
            baseline_entry_count: status.baseline_entry_count,
            last_sync_generation: status.last_sync_generation,
            last_synced_at: status.last_synced_at.map(|ts| ts.to_string()),
            unresolved_conflict_count: status.unresolved_conflict_count,
        }
    }
}

/// Wire classification of a user-selected conflict resolution strategy (`snake_case`).
#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SyncConflictResolutionStrategyDto {
    /// Persist validated manual merge text or per-block merge selections.
    ApplyManualMerge,
    /// Preserve local state and write a deterministic conflict copy for remote.
    KeepBoth,
    /// Confirm local state as authoritative.
    KeepLocal,
    /// Adopt remote state locally (or confirm remote deletion).
    KeepRemote,
}

impl From<SyncConflictResolutionStrategy> for SyncConflictResolutionStrategyDto {
    fn from(strategy: SyncConflictResolutionStrategy) -> Self {
        match strategy {
            SyncConflictResolutionStrategy::ApplyManualMerge => Self::ApplyManualMerge,
            SyncConflictResolutionStrategy::KeepBoth => Self::KeepBoth,
            SyncConflictResolutionStrategy::KeepLocal => Self::KeepLocal,
            SyncConflictResolutionStrategy::KeepRemote => Self::KeepRemote,
        }
    }
}

impl From<SyncConflictResolutionStrategyDto> for SyncConflictResolutionStrategy {
    fn from(strategy: SyncConflictResolutionStrategyDto) -> Self {
        match strategy {
            SyncConflictResolutionStrategyDto::ApplyManualMerge => Self::ApplyManualMerge,
            SyncConflictResolutionStrategyDto::KeepBoth => Self::KeepBoth,
            SyncConflictResolutionStrategyDto::KeepLocal => Self::KeepLocal,
            SyncConflictResolutionStrategyDto::KeepRemote => Self::KeepRemote,
        }
    }
}

/// Wire per-block merge selection for `.nom` manual conflict resolution (`snake_case`).
#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SyncBlockMergeChoiceDto {
    /// Delete the block and record a monotonic tombstone.
    Delete,
    /// Retain the local block version.
    Local,
    /// Adopt the remote block version.
    Remote,
}

impl From<SyncBlockMergeChoice> for SyncBlockMergeChoiceDto {
    fn from(choice: SyncBlockMergeChoice) -> Self {
        match choice {
            SyncBlockMergeChoice::Delete => Self::Delete,
            SyncBlockMergeChoice::Local => Self::Local,
            SyncBlockMergeChoice::Remote => Self::Remote,
        }
    }
}

impl From<SyncBlockMergeChoiceDto> for SyncBlockMergeChoice {
    fn from(choice: SyncBlockMergeChoiceDto) -> Self {
        match choice {
            SyncBlockMergeChoiceDto::Delete => Self::Delete,
            SyncBlockMergeChoiceDto::Local => Self::Local,
            SyncBlockMergeChoiceDto::Remote => Self::Remote,
        }
    }
}

/// Wire status classification for one differing `.nom` Top-Level Block (`snake_case`).
#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SyncConflictBlockStatusDto {
    /// Both devices created a block with the same ID and divergent content.
    AddedBoth,
    /// Block was deleted locally while edited or preserved remotely.
    DeletedLocallyEditedRemotely,
    /// Block was edited or preserved locally while deleted remotely.
    EditedLocallyDeletedRemotely,
    /// Both devices modified the same surviving block concurrently.
    ModifiedBoth,
    /// Block exists only on the local side.
    OnlyLocal,
    /// Block exists only on the remote side.
    OnlyRemote,
}

impl From<SyncConflictBlockStatus> for SyncConflictBlockStatusDto {
    fn from(status: SyncConflictBlockStatus) -> Self {
        match status {
            SyncConflictBlockStatus::AddedBoth => Self::AddedBoth,
            SyncConflictBlockStatus::DeletedLocallyEditedRemotely => {
                Self::DeletedLocallyEditedRemotely
            }
            SyncConflictBlockStatus::EditedLocallyDeletedRemotely => {
                Self::EditedLocallyDeletedRemotely
            }
            SyncConflictBlockStatus::ModifiedBoth => Self::ModifiedBoth,
            SyncConflictBlockStatus::OnlyLocal => Self::OnlyLocal,
            SyncConflictBlockStatus::OnlyRemote => Self::OnlyRemote,
        }
    }
}

/// Serializable camelCase inspectable snapshot for one conflict side (`base`, `local`, or `remote`).
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncConflictSideSnapshotDto {
    /// Exact byte length of the full payload when known.
    pub byte_size: Option<u64>,
    /// True when this side has a file/version present.
    pub exists: bool,
    /// True when payload bytes are non-UTF-8 binary data.
    pub is_binary: bool,
    /// Effective vault-relative path for this side.
    pub path: Option<String>,
    /// Canonical `sha256:<64-lowercase-hex>` revision digest when known.
    pub revision: Option<String>,
    /// Bounded UTF-8 preview or full text content.
    pub text: Option<String>,
    /// True when `text` is truncated relative to full payload bytes.
    pub truncated: bool,
}

impl From<SyncConflictSideSnapshot> for SyncConflictSideSnapshotDto {
    fn from(side: SyncConflictSideSnapshot) -> Self {
        Self {
            byte_size: side.byte_size,
            exists: side.exists,
            is_binary: side.is_binary,
            path: side.path,
            revision: side.revision,
            text: side.text,
            truncated: side.truncated,
        }
    }
}

/// Serializable camelCase per-block diff record for `.nom` sync conflicts.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncConflictBlockDiffDto {
    /// Canonical serialized block in baseline `B`, when present.
    pub base_text: Option<String>,
    /// Stable Top-Level `<block_id>`.
    pub block_id: String,
    /// Block directive name when available.
    pub directive: Option<String>,
    /// Local deletion tombstone UTC timestamp when deleted locally.
    pub local_deleted_at: Option<String>,
    /// Local block `modified` UTC timestamp when present locally.
    pub local_modified: Option<String>,
    /// Canonical serialized block in local version `L`.
    pub local_text: Option<String>,
    /// Remote deletion tombstone UTC timestamp when deleted remotely.
    pub remote_deleted_at: Option<String>,
    /// Remote block `modified` UTC timestamp when present remotely.
    pub remote_modified: Option<String>,
    /// Canonical serialized block in remote version `R`.
    pub remote_text: Option<String>,
    /// Classification of this block's divergence.
    pub status: SyncConflictBlockStatusDto,
}

impl From<SyncConflictBlockDiff> for SyncConflictBlockDiffDto {
    fn from(diff: SyncConflictBlockDiff) -> Self {
        Self {
            base_text: diff.base_text,
            block_id: diff.block_id,
            directive: diff.directive,
            local_deleted_at: diff.local_deleted_at,
            local_modified: diff.local_modified,
            local_text: diff.local_text,
            remote_deleted_at: diff.remote_deleted_at,
            remote_modified: diff.remote_modified,
            remote_text: diff.remote_text,
            status: SyncConflictBlockStatusDto::from(diff.status),
        }
    }
}

/// Serializable camelCase detailed conflict inspection payload returned by `get_sync_conflict`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncConflictDetailDto {
    /// Resolution strategies permitted for this conflict.
    pub allowed_strategies: Vec<SyncConflictResolutionStrategyDto>,
    /// Common ancestor baseline `B` snapshot.
    pub base: SyncConflictSideSnapshotDto,
    /// Per-block diff records for `.nom` conflicts.
    pub block_diffs: Vec<SyncConflictBlockDiffDto>,
    /// True when the local path currently exists on disk.
    pub current_local_exists: bool,
    /// Live on-disk canonical `sha256` revision to pass as `expectedRevision`.
    pub current_local_revision: Option<String>,
    /// True when the conflicted file is binary (non-UTF-8).
    pub is_binary: bool,
    /// True when the conflicted file is a `.nom` document.
    pub is_nom: bool,
    /// Local version `L` snapshot.
    pub local: SyncConflictSideSnapshotDto,
    /// True when the local file changed on disk since conflict detection.
    pub local_changed_since_detection: bool,
    /// Remote version `R` snapshot.
    pub remote: SyncConflictSideSnapshotDto,
    /// Underlying persisted [`SyncConflictReportDto`].
    pub report: SyncConflictReportDto,
}

impl From<SyncConflictDetail> for SyncConflictDetailDto {
    fn from(detail: SyncConflictDetail) -> Self {
        Self {
            allowed_strategies: detail
                .allowed_strategies
                .into_iter()
                .map(SyncConflictResolutionStrategyDto::from)
                .collect(),
            base: SyncConflictSideSnapshotDto::from(detail.base),
            block_diffs: detail
                .block_diffs
                .into_iter()
                .map(SyncConflictBlockDiffDto::from)
                .collect(),
            current_local_exists: detail.current_local_exists,
            current_local_revision: detail.current_local_revision,
            is_binary: detail.is_binary,
            is_nom: detail.is_nom,
            local: SyncConflictSideSnapshotDto::from(detail.local),
            local_changed_since_detection: detail.local_changed_since_detection,
            remote: SyncConflictSideSnapshotDto::from(detail.remote),
            report: SyncConflictReportDto::from(detail.report),
        }
    }
}

/// Serializable camelCase request payload for `resolve_sync_conflict`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolveSyncConflictRequestDto {
    /// Optional per-block merge selections for `.nom` `apply_manual_merge`.
    #[serde(default)]
    pub block_resolutions: Option<BTreeMap<String, SyncBlockMergeChoiceDto>>,
    /// Exact persisted conflict identifier (`sc-<16-lowercase-hex>`).
    pub conflict_id: String,
    /// Live local revision guard checked via OCC (`Some` when file exists on disk, `None` when absent).
    #[serde(default)]
    pub expected_revision: Option<String>,
    /// Optional full UTF-8 manual merge payload for `apply_manual_merge`.
    #[serde(default)]
    pub merged_content: Option<String>,
    /// Selected deterministic resolution strategy.
    pub strategy: SyncConflictResolutionStrategyDto,
}

impl From<ResolveSyncConflictRequestDto> for ResolveSyncConflictRequest {
    fn from(dto: ResolveSyncConflictRequestDto) -> Self {
        Self {
            block_resolutions: dto.block_resolutions.map(|entries| {
                entries
                    .into_iter()
                    .map(|(block_id, choice)| (block_id, SyncBlockMergeChoice::from(choice)))
                    .collect()
            }),
            conflict_id: dto.conflict_id,
            expected_revision: dto.expected_revision,
            merged_content: dto.merged_content,
            strategy: SyncConflictResolutionStrategy::from(dto.strategy),
        }
    }
}

/// Serializable camelCase committed outcome returned by `resolve_sync_conflict`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolveSyncConflictResultDto {
    /// Relative path of any conflict copy created by `keep_both`.
    pub conflict_copy_path: Option<String>,
    /// Resolved conflict identifier removed from `.stratomicon/sync/conflicts.json`.
    pub conflict_id: String,
    /// Stable 10-character Base62 `<entity_id>` when a `.nom` entity was updated or preserved.
    pub entity_id: Option<String>,
    /// Post-commit `SQLite` index health status (`current`, `dirty`, `rebuilding`, `degraded`).
    pub index_status: &'static str,
    /// Effective normalized local vault-relative path after resolution.
    pub relative_path: String,
    /// Number of unresolved conflicts remaining in `.stratomicon/sync/conflicts.json`.
    pub remaining_conflict_count: usize,
    /// Resulting canonical `sha256` revision on disk (`None` if local deletion was confirmed).
    pub revision: Option<String>,
    /// Strategy executed to resolve the conflict.
    pub strategy: SyncConflictResolutionStrategyDto,
}

impl From<SyncConflictResolutionResult> for ResolveSyncConflictResultDto {
    fn from(result: SyncConflictResolutionResult) -> Self {
        Self {
            conflict_copy_path: result.conflict_copy_path,
            conflict_id: result.conflict_id,
            entity_id: result.entity_id,
            index_status: result.index_status.as_str(),
            relative_path: result.relative_path,
            remaining_conflict_count: result.remaining_conflict_count,
            revision: result.revision,
            strategy: SyncConflictResolutionStrategyDto::from(result.strategy),
        }
    }
}
