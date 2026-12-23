// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Shared wire DTOs for synchronization status ([`SyncStatusDto`]), cycle summaries
//! ([`SyncCycleSummaryDto`]), deletion resolutions ([`DeletionResolutionDto`]), and unresolved
//! conflict reports ([`SyncConflictReportDto`]).

use serde::{Deserialize, Serialize};
use stratomicon_core::{
    ConflictKind, DeletionResolution, SyncConflictReport, SyncCycleSummary, SyncStatusSnapshot,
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
