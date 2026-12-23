// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Wire DTOs for bounded Stratomicon change groups (`ChangeGroup`).
//!
//! # Guarantee Boundary
//!
//! Change groups provide dry-run preview, progress reporting, before/after revision audit trails,
//! and cooperative cancellation. They explicitly do **not** guarantee atomic multi-file ACID
//! transactions across multiple `.nom` files.

use serde::{Deserialize, Serialize};
use stratomicon_core::{BeginChangeGroupRequest, ChangeGroupEntry, ChangeGroupSummary};

/// Request DTO accepted across IPC, HTTP, and MCP to start a new change group.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BeginChangeGroupRequestDto {
    /// Optional human-readable description explaining the batch scope or intent.
    #[serde(default)]
    pub description: Option<String>,
    /// When `true`, every mutation in this group runs Stage 1 + Stage 2 preview only with zero disk changes.
    #[serde(default)]
    pub dry_run: bool,
    /// Optional caller-supplied origin tag (defaults to the verified transport `MutationSource`).
    #[serde(default)]
    pub origin: Option<String>,
    /// Optional caller estimate of planned steps for progress reporting.
    #[serde(default)]
    pub planned_count: Option<usize>,
    /// Short non-empty title identifying this change group.
    pub title: String,
}

impl From<BeginChangeGroupRequestDto> for BeginChangeGroupRequest {
    fn from(dto: BeginChangeGroupRequestDto) -> Self {
        Self {
            description: dto.description,
            dry_run: dto.dry_run,
            origin: dto.origin,
            planned_count: dto.planned_count,
            title: dto.title,
        }
    }
}

/// Wire DTO describing one recorded step inside a [`ChangeGroupSummaryDto`].
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangeGroupEntryDto {
    /// Canonical `sha256:<64-lowercase-hex>` revision after commit (or projected on dry-run).
    pub after_revision: Option<String>,
    /// Canonical `sha256:<64-lowercase-hex>` revision before this step, when known.
    pub before_revision: Option<String>,
    /// Target Top-Level `<block_id>` for block operations, when applicable.
    pub block_id: Option<String>,
    /// Current on-disk revision when `error_code` is `"revision_conflict"`.
    pub conflict_current_revision: Option<String>,
    /// Stable 10-character Base62 `<entity_id>` targeted by this step.
    pub entity_id: String,
    /// Stable wire error code when `outcome == "failed"`.
    pub error_code: Option<String>,
    /// Sanitized diagnostic error message when `outcome == "failed"`.
    pub error_message: Option<String>,
    /// Target direct entity `<field_name>` for field operations, when applicable.
    pub field_name: Option<String>,
    /// Canonical operation name (`save_entity`, `append_block`, `update_block`, etc.).
    pub operation: String,
    /// Step outcome (`"committed"`, `"previewed"`, or `"failed"`).
    pub outcome: &'static str,
    /// Normalized vault-relative `.nom` path when resolved.
    pub relative_path: Option<String>,
    /// One-based sequential step index within the group.
    pub step_index: usize,
    /// UTC timestamp when this step completed or failed.
    pub timestamp: String,
}

impl From<ChangeGroupEntry> for ChangeGroupEntryDto {
    fn from(entry: ChangeGroupEntry) -> Self {
        Self {
            after_revision: entry.after_revision,
            before_revision: entry.before_revision,
            block_id: entry.block_id,
            conflict_current_revision: entry.conflict_current_revision,
            entity_id: entry.entity_id,
            error_code: entry.error_code,
            error_message: entry.error_message,
            field_name: entry.field_name,
            operation: entry.operation,
            outcome: entry.outcome.as_str(),
            relative_path: entry.relative_path,
            step_index: entry.step_index,
            timestamp: entry.timestamp.to_string(),
        }
    }
}

/// Wire DTO summarizing lifecycle status, progress, affected entities, and step audit entries of a change group.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangeGroupSummaryDto {
    /// Sorted unique entity IDs touched or attempted in this group.
    pub affected_entity_ids: Vec<String>,
    /// Always `false`: explicitly documents that change groups do not provide cross-file ACID atomicity.
    pub atomic_multi_file: bool,
    /// Optional sanitized cancellation reason supplied to `cancel_change_group`.
    pub cancel_reason: Option<String>,
    /// Stable unique change group identifier (`cg-<10-base62>`).
    pub change_group_id: String,
    /// UTC timestamp when the change group began.
    pub created_at: String,
    /// Optional description supplied at creation.
    pub description: Option<String>,
    /// True when every mutation in this group runs Stage 1 + Stage 2 dry-run preview only.
    pub dry_run: bool,
    /// Ordered step audit entries with before/after revisions and any error details.
    pub entries: Vec<ChangeGroupEntryDto>,
    /// Count of failed steps recorded in this group.
    pub failed_count: usize,
    /// UTC timestamp when the group completed or was cancelled (`None` while active).
    pub finished_at: Option<String>,
    /// Verified transport mutation source (`api`, `core`, `file_watcher`, `mcp`, `sync`, `ui`).
    pub mutation_source: String,
    /// Caller-supplied or derived origin label.
    pub origin: String,
    /// Optional caller-declared planned step count.
    pub planned_count: Option<usize>,
    /// Count of dry-run previewed steps recorded in this group.
    pub previewed_count: usize,
    /// Current lifecycle state (`"active"`, `"completed"`, `"cancelled"`, or `"partially_failed"`).
    pub status: &'static str,
    /// Count of committed steps recorded in this group.
    pub succeeded_count: usize,
    /// Short title identifying the change group.
    pub title: String,
    /// Active vault lifecycle epoch to which this change group is bound.
    pub vault_epoch: u64,
}

impl From<ChangeGroupSummary> for ChangeGroupSummaryDto {
    fn from(summary: ChangeGroupSummary) -> Self {
        Self {
            affected_entity_ids: summary.affected_entity_ids,
            atomic_multi_file: false,
            cancel_reason: summary.cancel_reason,
            change_group_id: summary.change_group_id,
            created_at: summary.created_at.to_string(),
            description: summary.description,
            dry_run: summary.dry_run,
            entries: summary
                .entries
                .into_iter()
                .map(ChangeGroupEntryDto::from)
                .collect(),
            failed_count: summary.failed_count,
            finished_at: summary.finished_at.map(|ts| ts.to_string()),
            mutation_source: summary.mutation_source,
            origin: summary.origin,
            planned_count: summary.planned_count,
            previewed_count: summary.previewed_count,
            status: summary.status.as_str(),
            succeeded_count: summary.succeeded_count,
            title: summary.title,
            vault_epoch: summary.vault_epoch,
        }
    }
}
