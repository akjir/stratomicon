// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure, bounded data models for Stratomicon change groups (`ChangeGroup`).
//!
//! # Guarantee Boundary
//!
//! A change group provides a logical bracket for batch mutations with dry-run preview, progress
//! inspection, structured before/after revision audit logging, and cooperative cancellation.
//! A change group explicitly does **NOT** provide an atomic multi-file ACID transaction across
//! multiple `.nom` files: individual steps already committed to disk before cancellation or
//! partial failure remain persisted on disk. The recorded before/after revisions form the hook
//! for future local version history recovery.

use stratomicon_library::NomUtcTimestamp;

/// Maximum UTF-8 byte length of an optional change group cancellation reason.
pub const MAX_CHANGE_GROUP_CANCEL_REASON_BYTES: usize = 512;

/// Maximum UTF-8 byte length of an optional change group description.
pub const MAX_CHANGE_GROUP_DESCRIPTION_BYTES: usize = 2_048;

/// Maximum UTF-8 byte length of an optional caller-supplied change group origin label.
pub const MAX_CHANGE_GROUP_ORIGIN_BYTES: usize = 64;

/// Maximum UTF-8 byte length of a change group title.
pub const MAX_CHANGE_GROUP_TITLE_BYTES: usize = 256;

/// Maximum individual mutation step records retained inside a single change group.
pub const MAX_ENTRIES_PER_CHANGE_GROUP: usize = 1_024;

/// Maximum change groups retained concurrently in memory per `CoreApi` instance.
pub const MAX_RETAINED_CHANGE_GROUPS: usize = 64;

/// Request parameters used to start a new [`ChangeGroupSummary`] via `CoreApi::begin_change_group`.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct BeginChangeGroupRequest {
    /// Optional human-readable description explaining the batch scope or intent.
    pub description: Option<String>,
    /// When `true`, every mutation executed under this group runs Stage 1 + Stage 2 preview only
    /// with zero disk, index, or domain-event side effects.
    pub dry_run: bool,
    /// Optional caller-supplied origin tag (for example `"mcp"` or `"agent:refactor"`).
    /// Defaults to the active transport [`crate::MutationSource`] when omitted.
    pub origin: Option<String>,
    /// Optional caller estimate of how many individual steps this batch plans to run.
    pub planned_count: Option<usize>,
    /// Short non-empty title identifying the change group.
    pub title: String,
}

/// One recorded mutation or dry-run preview step inside a change group.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ChangeGroupEntry {
    /// Canonical `sha256:<64-lowercase-hex>` revision after commit (or projected revision on dry-run),
    /// or `None` when the step failed before serialization.
    pub after_revision: Option<String>,
    /// Canonical `sha256:<64-lowercase-hex>` revision observed or expected before this step, when known.
    pub before_revision: Option<String>,
    /// Target Top-Level `<block_id>` affected by block operations, when applicable.
    pub block_id: Option<String>,
    /// Current on-disk revision reported when `error_code` is `"revision_conflict"`.
    pub conflict_current_revision: Option<String>,
    /// Stable wire error code when `outcome == ChangeGroupStepOutcome::Failed`.
    pub error_code: Option<String>,
    /// Sanitized error message when `outcome == ChangeGroupStepOutcome::Failed`.
    pub error_message: Option<String>,
    /// Stable 10-character Base62 `<entity_id>` targeted by this step.
    pub entity_id: String,
    /// Target direct entity `<field_name>` affected by field operations, when applicable.
    pub field_name: Option<String>,
    /// Operation identifier (`save_entity`, `append_block`, `insert_block_after`, `update_block`,
    /// `move_block`, `delete_block`, `set_entity_field`, or `remove_entity_field`).
    pub operation: String,
    /// Step outcome (`committed`, `previewed`, or `failed`).
    pub outcome: ChangeGroupStepOutcome,
    /// Normalized vault-relative `.nom` file path when resolved.
    pub relative_path: Option<String>,
    /// One-based sequential step index within this change group.
    pub step_index: usize,
    /// UTC timestamp when this step completed or failed.
    pub timestamp: NomUtcTimestamp,
}

/// Lifecycle state of a tracked change group.
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub enum ChangeGroupStatus {
    /// Group is open and accepting mutations (or dry-run previews).
    Active,
    /// Group was cancelled cooperatively; subsequent mutations are rejected before Stage 3.
    /// Steps committed prior to cancellation remain on disk (no multi-file ACID rollback).
    Cancelled,
    /// Group finished cleanly with zero failed steps.
    Completed,
    /// Group finished with at least one failed step.
    /// Steps committed prior to or alongside failures remain on disk (no multi-file ACID rollback).
    PartiallyFailed,
}

impl ChangeGroupStatus {
    /// Returns the canonical lowercase `snake_case` wire discriminator.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Active => "active",
            Self::Cancelled => "cancelled",
            Self::Completed => "completed",
            Self::PartiallyFailed => "partially_failed",
        }
    }
}

/// Outcome classification of a single recorded step inside a change group.
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub enum ChangeGroupStepOutcome {
    /// Step passed Stages 1-2 and committed atomically to disk in Stage 3.
    Committed,
    /// Step failed validation, OCC revision check, or persistence without modifying disk.
    Failed,
    /// Step passed Stages 1-2 in `dry_run` preview mode with zero disk, index, or event side effects.
    Previewed,
}

impl ChangeGroupStepOutcome {
    /// Returns the canonical lowercase `snake_case` wire discriminator.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Committed => "committed",
            Self::Failed => "failed",
            Self::Previewed => "previewed",
        }
    }
}

/// Structured progress, audit log, and lifecycle summary of a change group.
///
/// Explicitly documents that change groups do **not** provide cross-file ACID atomicity:
/// already-committed individual files stay on disk when a group is cancelled or partially fails.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ChangeGroupSummary {
    /// Sorted unique 10-character Base62 entity IDs touched or attempted within this group.
    pub affected_entity_ids: Vec<String>,
    /// Optional sanitized reason supplied to `cancel_change_group`.
    pub cancel_reason: Option<String>,
    /// Stable unique identifier of this change group (`cg-<10-base62>`).
    pub change_group_id: String,
    /// UTC timestamp when the change group began.
    pub created_at: NomUtcTimestamp,
    /// Optional human-readable description supplied at creation.
    pub description: Option<String>,
    /// True when the group runs exclusively in Stage 1 + Stage 2 dry-run preview mode.
    pub dry_run: bool,
    /// Ordered step-by-step audit entries with before/after revisions and any error details.
    pub entries: Vec<ChangeGroupEntry>,
    /// Count of recorded steps whose outcome was [`ChangeGroupStepOutcome::Failed`].
    pub failed_count: usize,
    /// UTC timestamp when the change group finished or was cancelled (`None` while active).
    pub finished_at: Option<NomUtcTimestamp>,
    /// Verified transport mutation source (`api`, `core`, `file_watcher`, `mcp`, `sync`, `ui`).
    pub mutation_source: String,
    /// Caller-supplied or derived origin label for audit attribution.
    pub origin: String,
    /// Optional caller-declared total planned step count for progress reporting.
    pub planned_count: Option<usize>,
    /// Count of recorded steps whose outcome was [`ChangeGroupStepOutcome::Previewed`].
    pub previewed_count: usize,
    /// Current lifecycle state (`active`, `completed`, `cancelled`, or `partially_failed`).
    pub status: ChangeGroupStatus,
    /// Count of recorded steps whose outcome was [`ChangeGroupStepOutcome::Committed`].
    pub succeeded_count: usize,
    /// Short title identifying the change group.
    pub title: String,
    /// Active vault lifecycle epoch to which this change group is bound.
    pub vault_epoch: u64,
}
