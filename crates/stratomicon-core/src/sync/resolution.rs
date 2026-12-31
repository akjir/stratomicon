// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure models and deterministic reconciliation helpers for inspecting and resolving persistent
//! multi-device synchronization conflicts ([`SyncConflictDetail`], [`ResolveSyncConflictRequest`],
//! [`SyncConflictResolutionResult`]).
//!
//! Leaf module free of disk/network I/O so `api::sync` can assemble conflict details and build
//! monotonically stamped `NOM Sync 1.0.0` resolutions while keeping `stratomicon-core`'s module
//! DAG strictly acyclic.

use std::collections::{BTreeMap, BTreeSet, HashSet};

use stratomicon_library::nom_base::{
    format_canonical_top_level_block, parse_nom_base_str, serialize_nom_base_with_indent,
    BlockNode, DeletedBlockRecord, FileNode, NomBaseError, NomBaseErrorCode,
};
use stratomicon_library::{
    extract_relative_file_name, extract_relative_parent_folder, is_valid_relative_path_segment,
    sha256_hex, split_file_name_stem_extension, NomUtcTimestamp,
};
use stratomicon_plugin::has_nom_extension;

use crate::error::CoreError;
use crate::fs_util::segments_eq_case_insensitive;
use crate::index_health::IndexHealthStatus;
use crate::nom::{DEFAULT_TOMBSTONE_RETENTION_DAYS, MAX_TOMBSTONE_RETENTION_DAYS};
use crate::revision::CONTENT_REVISION_PREFIX;
use crate::runtime::{RelativeVaultPath, MAX_RELATIVE_PATH_BYTES};
use crate::sync::conflict::{ConflictKind, SyncConflictReport, SYNC_CONFLICT_ID_PREFIX};
use crate::sync::handler::DeletionResolution;
use crate::sync::nom_reconcile::{reconcile_nom_files, NomReconcileError, NomReconcileOutcome};
use crate::sync::remote::{
    is_allowed_shared_settings_remote_path, validate_remote_path, MAX_REMOTE_PATH_BYTES,
};

/// Maximum UTF-8 byte length returned inline per conflict side in [`SyncConflictDetail`].
pub const MAX_CONFLICT_DETAIL_TEXT_BYTES: usize = 512 * 1024;

/// Maximum permitted length of a `conflict_id` token supplied by callers.
pub const MAX_CONFLICT_ID_BYTES: usize = 64;

/// Maximum per-block merge overrides accepted in one [`ResolveSyncConflictRequest`].
pub const MAX_CONFLICT_BLOCK_RESOLUTIONS: usize = 512;

/// Maximum deterministic suffix attempts when allocating an unoccupied conflict copy path.
const MAX_CONFLICT_COPY_ATTEMPTS: usize = 1_000;

/// Maximum UTF-8 byte length permitted for a generated conflict copy filename segment.
const MAX_CONFLICT_COPY_SEGMENT_BYTES: usize = 200;

/// User-selected deterministic strategy for resolving one persistent synchronization conflict.
#[derive(Clone, Copy, Debug, Eq, Hash, Ord, PartialEq, PartialOrd)]
pub enum SyncConflictResolutionStrategy {
    /// Validate and persist a user-merged payload (or per-block choices) via `MutationCoordinator`.
    ApplyManualMerge,
    /// Preserve both versions losslessly by writing a deterministic conflict copy for the remote version.
    KeepBoth,
    /// Confirm the local state as authoritative (advancing `.nom` revisions monotonically).
    KeepLocal,
    /// Adopt the remote state locally (writing remote bytes or applying remote deletion).
    KeepRemote,
}

impl SyncConflictResolutionStrategy {
    /// Returns the canonical `snake_case` wire representation of this strategy.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::ApplyManualMerge => "apply_manual_merge",
            Self::KeepBoth => "keep_both",
            Self::KeepLocal => "keep_local",
            Self::KeepRemote => "keep_remote",
        }
    }
}

/// Per-block user selection for [`SyncConflictResolutionStrategy::ApplyManualMerge`] on `.nom` conflicts.
#[derive(Clone, Copy, Debug, Eq, Hash, Ord, PartialEq, PartialOrd)]
pub enum SyncBlockMergeChoice {
    /// Remove the block and record a monotonic `NOM Sync 1.0.0` `deleted` tombstone.
    Delete,
    /// Retain the local block version with monotonic revision advancement.
    Local,
    /// Adopt the remote block version with monotonic revision advancement.
    Remote,
}

/// Classification of one differing `.nom` Top-Level Block between local and remote versions.
#[derive(Clone, Copy, Debug, Eq, Hash, Ord, PartialEq, PartialOrd)]
pub enum SyncConflictBlockStatus {
    /// Both devices created a new block with the same `<block_id>` and divergent content.
    AddedBoth,
    /// Block was deleted locally while modified or preserved remotely.
    DeletedLocallyEditedRemotely,
    /// Block was modified or preserved locally while deleted remotely.
    EditedLocallyDeletedRemotely,
    /// Both devices modified the same surviving block concurrently.
    ModifiedBoth,
    /// Block exists only in the local document.
    OnlyLocal,
    /// Block exists only in the remote document.
    OnlyRemote,
}

/// Inspectable snapshot metadata and optional bounded UTF-8 text for one conflict side (`base`, `local`, or `remote`).
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SyncConflictSideSnapshot {
    /// Exact byte length of the full payload when available.
    pub byte_size: Option<u64>,
    /// True when this side has a file/version present (false when deleted or absent).
    pub exists: bool,
    /// True when the side's payload is non-UTF-8 binary data.
    pub is_binary: bool,
    /// Effective vault-relative path for this side when known.
    pub path: Option<String>,
    /// Canonical `sha256:<64-lowercase-hex>` revision digest when present.
    pub revision: Option<String>,
    /// UTF-8 text preview or full text (bounded at [`MAX_CONFLICT_DETAIL_TEXT_BYTES`]).
    pub text: Option<String>,
    /// True when `text` was truncated relative to the full payload (or only a bounded excerpt remained).
    pub truncated: bool,
}

/// Structured side-by-side comparison record for one differing `.nom` Top-Level Block.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SyncConflictBlockDiff {
    /// Canonical serialized block in common ancestor baseline `B`, when present.
    pub base_text: Option<String>,
    /// Stable Top-Level `<block_id>`.
    pub block_id: String,
    /// Block directive name (for example `text`, `heading`, `checklist`).
    pub directive: Option<String>,
    /// Local deletion tombstone timestamp when tombstoned locally.
    pub local_deleted_at: Option<String>,
    /// Local block `modified` UTC timestamp when live locally.
    pub local_modified: Option<String>,
    /// Canonical serialized block in local version `L`, when live locally.
    pub local_text: Option<String>,
    /// Remote deletion tombstone timestamp when tombstoned remotely.
    pub remote_deleted_at: Option<String>,
    /// Remote block `modified` UTC timestamp when live remotely.
    pub remote_modified: Option<String>,
    /// Canonical serialized block in remote version `R`, when live remotely.
    pub remote_text: Option<String>,
    /// Structured conflict status of this block.
    pub status: SyncConflictBlockStatus,
}

/// Detailed inspectable payload returned by `CoreApi::get_sync_conflict`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SyncConflictDetail {
    /// Deterministic resolution strategies permitted for this conflict's kind and payload availability.
    pub allowed_strategies: Vec<SyncConflictResolutionStrategy>,
    /// Common ancestor baseline `B` snapshot.
    pub base: SyncConflictSideSnapshot,
    /// Per-block diff records computed for `.nom` conflicts (empty for non-`.nom` files).
    pub block_diffs: Vec<SyncConflictBlockDiff>,
    /// True when the target local path currently exists on disk.
    pub current_local_exists: bool,
    /// Live on-disk canonical `sha256:<64-lowercase-hex>` revision to pass back as `expected_revision`.
    pub current_local_revision: Option<String>,
    /// True when the conflict payload is opaque binary (non-UTF-8).
    pub is_binary: bool,
    /// True when the conflicted path is a `.nom` document.
    pub is_nom: bool,
    /// Local version `L` snapshot (live disk content preferred when present).
    pub local: SyncConflictSideSnapshot,
    /// True when the file on disk has changed since `report.detected_at`.
    pub local_changed_since_detection: bool,
    /// Remote version `R` snapshot.
    pub remote: SyncConflictSideSnapshot,
    /// Persisted [`SyncConflictReport`] metadata from `.stratomicon/sync/conflicts.json`.
    pub report: SyncConflictReport,
}

/// Request payload for `CoreApi::resolve_sync_conflict`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ResolveSyncConflictRequest {
    /// Optional per-block selections used with [`SyncConflictResolutionStrategy::ApplyManualMerge`] on `.nom` conflicts.
    pub block_resolutions: Option<BTreeMap<String, SyncBlockMergeChoice>>,
    /// Exact persisted conflict identifier (`sc-<16-lowercase-hex>`).
    pub conflict_id: String,
    /// Live local revision guard checked strictly via OCC (`Some(rev)` when local file exists, `None` when absent).
    pub expected_revision: Option<String>,
    /// Optional full UTF-8 manual merge payload used with [`SyncConflictResolutionStrategy::ApplyManualMerge`].
    pub merged_content: Option<String>,
    /// Selected deterministic resolution strategy.
    pub strategy: SyncConflictResolutionStrategy,
}

/// Committed outcome returned by `CoreApi::resolve_sync_conflict`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SyncConflictResolutionResult {
    /// Relative path of any conflict copy created by [`SyncConflictResolutionStrategy::KeepBoth`].
    pub conflict_copy_path: Option<String>,
    /// Resolved conflict identifier removed from `.stratomicon/sync/conflicts.json`.
    pub conflict_id: String,
    /// Stable 10-character Base62 `<entity_id>` when a `.nom` entity was updated or preserved.
    pub entity_id: Option<String>,
    /// Post-commit `SQLite` index health status.
    pub index_status: IndexHealthStatus,
    /// Effective normalized local vault-relative path after resolution.
    pub relative_path: String,
    /// Number of unresolved sync conflicts remaining in `.stratomicon/sync/conflicts.json`.
    pub remaining_conflict_count: usize,
    /// Resulting canonical `sha256:<64-lowercase-hex>` revision on disk (`None` if local deletion was confirmed).
    pub revision: Option<String>,
    /// Strategy executed to resolve the conflict.
    pub strategy: SyncConflictResolutionStrategy,
}

/// Returns `true` when `conflict_id` matches the safe `sc-<hex/alnum>` identifier format.
#[must_use]
pub fn is_valid_conflict_id(conflict_id: &str) -> bool {
    if conflict_id.len() > MAX_CONFLICT_ID_BYTES {
        return false;
    }
    let Some(suffix) = conflict_id.strip_prefix(SYNC_CONFLICT_ID_PREFIX) else {
        return false;
    };
    !suffix.is_empty()
        && suffix
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
}

/// Computes the deterministic set of permitted [`SyncConflictResolutionStrategy`] values for `report`.
#[must_use]
pub fn allowed_strategies_for_conflict(
    report: &SyncConflictReport,
    has_remote_bytes: bool,
    current_local_exists: bool,
    is_binary: bool,
) -> Vec<SyncConflictResolutionStrategy> {
    let mut strategies = Vec::with_capacity(4);
    strategies.push(SyncConflictResolutionStrategy::KeepLocal);

    let can_keep_remote = match report.kind {
        ConflictKind::CorruptRemoteFile => false,
        ConflictKind::FileEditDeleteConflict | ConflictKind::SyncGenerationRollback => {
            report.remote_revision.is_none() || has_remote_bytes
        }
        ConflictKind::BinaryConflict
        | ConflictKind::BlockContentConflict
        | ConflictKind::DeletionConflict
        | ConflictKind::DuplicateEntityId
        | ConflictKind::EntityMismatch
        | ConflictKind::ExpiredTombstone
        | ConflictKind::PathConflict
        | ConflictKind::PluginConflict => has_remote_bytes,
    };
    if can_keep_remote {
        strategies.push(SyncConflictResolutionStrategy::KeepRemote);
    }

    let effective_local_path = report
        .local_path
        .as_deref()
        .unwrap_or(&report.relative_path);
    let anchored_local_delete = is_anchored_local_delete_conflict(report, effective_local_path);
    let can_manual_merge =
        !is_binary && report.kind != ConflictKind::BinaryConflict && !anchored_local_delete;
    if can_manual_merge {
        strategies.push(SyncConflictResolutionStrategy::ApplyManualMerge);
    }

    let can_keep_both = !is_allowed_shared_settings_remote_path(&report.relative_path)
        && match report.kind {
            ConflictKind::CorruptRemoteFile => false,
            ConflictKind::BinaryConflict
            | ConflictKind::BlockContentConflict
            | ConflictKind::DeletionConflict
            | ConflictKind::DuplicateEntityId
            | ConflictKind::EntityMismatch
            | ConflictKind::ExpiredTombstone
            | ConflictKind::FileEditDeleteConflict
            | ConflictKind::PathConflict
            | ConflictKind::PluginConflict
            | ConflictKind::SyncGenerationRollback => current_local_exists && has_remote_bytes,
        };
    if can_keep_both {
        strategies.push(SyncConflictResolutionStrategy::KeepBoth);
    }

    strategies
}

/// Builds a bounded, XSS-neutral [`SyncConflictSideSnapshot`] from optional full bytes or a stored excerpt.
#[must_use]
pub fn build_side_snapshot(
    exists: bool,
    path: Option<String>,
    revision: Option<String>,
    full_bytes: Option<&[u8]>,
    fallback_excerpt: Option<&str>,
) -> SyncConflictSideSnapshot {
    if !exists && full_bytes.is_none() && fallback_excerpt.is_none() {
        return SyncConflictSideSnapshot {
            byte_size: None,
            exists: false,
            is_binary: false,
            path,
            revision,
            text: None,
            truncated: false,
        };
    }

    if let Some(bytes) = full_bytes {
        let byte_size = Some(u64::try_from(bytes.len()).unwrap_or(u64::MAX));
        return match std::str::from_utf8(bytes) {
            Ok(utf8) => {
                let (preview, truncated) =
                    truncate_utf8_preview(utf8, MAX_CONFLICT_DETAIL_TEXT_BYTES);
                SyncConflictSideSnapshot {
                    byte_size,
                    exists: true,
                    is_binary: false,
                    path,
                    revision,
                    text: Some(preview),
                    truncated,
                }
            }
            Err(_) => SyncConflictSideSnapshot {
                byte_size,
                exists: true,
                is_binary: true,
                path,
                revision,
                text: None,
                truncated: false,
            },
        };
    }

    match fallback_excerpt {
        Some(excerpt) => {
            let excerpt_matches_revision = revision
                .as_deref()
                .is_some_and(|expected| revision_matches_bytes(expected, excerpt.as_bytes()));
            let byte_size = if excerpt_matches_revision {
                Some(u64::try_from(excerpt.len()).unwrap_or(u64::MAX))
            } else {
                None
            };
            SyncConflictSideSnapshot {
                byte_size,
                exists: true,
                is_binary: false,
                path,
                revision,
                text: Some(excerpt.to_owned()),
                truncated: !excerpt_matches_revision,
            }
        }
        None => SyncConflictSideSnapshot {
            byte_size: None,
            exists,
            is_binary: exists,
            path,
            revision,
            text: None,
            truncated: exists,
        },
    }
}

/// Computes deterministic per-block comparison entries for a `.nom` conflict.
#[must_use]
pub fn compute_nom_block_diffs(
    report: &SyncConflictReport,
    base_bytes: Option<&[u8]>,
    local_bytes: Option<&[u8]>,
    remote_bytes: Option<&[u8]>,
) -> Vec<SyncConflictBlockDiff> {
    if !has_nom_extension(&report.relative_path) {
        return Vec::new();
    }
    let base_ast = base_bytes.and_then(parse_nom_bytes);
    let local_ast = local_bytes.and_then(parse_nom_bytes);
    let remote_ast = remote_bytes.and_then(parse_nom_bytes);

    let base_blocks = index_blocks(base_ast.as_ref());
    let local_blocks = index_blocks(local_ast.as_ref());
    let remote_blocks = index_blocks(remote_ast.as_ref());
    let local_tombstones = index_tombstones(local_ast.as_ref());
    let remote_tombstones = index_tombstones(remote_ast.as_ref());

    let reported_ids: HashSet<&str> = report.block_ids.iter().map(String::as_str).collect();
    let mut candidate_ids = BTreeSet::new();
    for block_id in &report.block_ids {
        candidate_ids.insert(block_id.clone());
    }
    for block_id in local_blocks.keys().chain(remote_blocks.keys()) {
        candidate_ids.insert((*block_id).to_owned());
    }

    let mut diffs = Vec::new();
    for block_id in candidate_ids {
        let base_block = base_blocks.get(block_id.as_str()).copied();
        let local_block = local_blocks.get(block_id.as_str()).copied();
        let remote_block = remote_blocks.get(block_id.as_str()).copied();
        let local_tomb = local_tombstones.get(block_id.as_str()).copied();
        let remote_tomb = remote_tombstones.get(block_id.as_str()).copied();

        let base_text = base_block.map(format_canonical_top_level_block);
        let local_text = local_block.map(format_canonical_top_level_block);
        let remote_text = remote_block.map(format_canonical_top_level_block);
        let explicitly_reported = reported_ids.contains(block_id.as_str());

        if !explicitly_reported && local_text == remote_text {
            continue;
        }

        let status = classify_block_diff(BlockPresence {
            in_base: base_block.is_some(),
            in_local: local_block.is_some(),
            in_remote: remote_block.is_some(),
            local_tombstoned: local_tomb.is_some(),
            remote_tombstoned: remote_tomb.is_some(),
        });
        let directive = local_block
            .or(remote_block)
            .or(base_block)
            .map(|block| block.directive.clone());
        diffs.push(SyncConflictBlockDiff {
            base_text,
            block_id,
            directive,
            local_deleted_at: local_tomb.map(|rec| rec.deleted_at.to_string()),
            local_modified: local_block
                .and_then(|block| block.modified)
                .map(|ts| ts.to_string()),
            local_text,
            remote_deleted_at: remote_tomb.map(|rec| rec.deleted_at.to_string()),
            remote_modified: remote_block
                .and_then(|block| block.modified)
                .map(|ts| ts.to_string()),
            remote_text,
            status,
        });
    }
    diffs
}

/// Reconciles non-overridden Entity Fields, Top-Level Blocks, block order, and tombstones across
/// `local_bytes` and `remote_bytes` per `NOM Sync 1.0.0`, then applies explicit per-block choices
/// (`Local`, `Remote`, `Delete`) and stamps resolved blocks and the entity monotonically.
///
/// # Errors
///
/// Returns [`CoreError::SyncConflictInvalidInput`] when `block_resolutions` is empty, exceeds
/// [`MAX_CONFLICT_BLOCK_RESOLUTIONS`], targets an unknown block ID, leaves another deletion
/// conflict unresolved, or either `.nom` input fails parsing, or [`CoreError::NomBase`] on
/// invalid timestamps, timestamp overflow, or canonical bound violations.
pub fn apply_nom_block_resolutions(
    local_bytes: &[u8],
    remote_bytes: &[u8],
    block_resolutions: &BTreeMap<String, SyncBlockMergeChoice>,
    now_utc: NomUtcTimestamp,
    indent_width: usize,
) -> Result<String, CoreError> {
    apply_nom_block_resolutions_with_baseline(
        None,
        local_bytes,
        remote_bytes,
        block_resolutions,
        now_utc,
        DEFAULT_TOMBSTONE_RETENTION_DAYS,
        indent_width,
    )
}

/// Reconciles non-overridden Entity Fields, Top-Level Blocks, block order, and tombstones across
/// `(baseline_bytes?, local_bytes, remote_bytes)` per `NOM Sync 1.0.0`, then applies explicit
/// per-block choices (`Local`, `Remote`, `Delete`) and stamps resolved units monotonically.
///
/// # Errors
///
/// Returns [`CoreError::SyncConflictInvalidInput`] when `block_resolutions` is empty, exceeds
/// [`MAX_CONFLICT_BLOCK_RESOLUTIONS`], targets an unknown block ID, leaves another deletion
/// conflict unresolved, or either `.nom` input fails parsing, or [`CoreError::NomBase`] on
/// invalid timestamps, timestamp overflow, or canonical bound violations.
pub fn apply_nom_block_resolutions_with_baseline(
    baseline_bytes: Option<&[u8]>,
    local_bytes: &[u8],
    remote_bytes: &[u8],
    block_resolutions: &BTreeMap<String, SyncBlockMergeChoice>,
    now_utc: NomUtcTimestamp,
    retention_days: i64,
    indent_width: usize,
) -> Result<String, CoreError> {
    if block_resolutions.is_empty() || block_resolutions.len() > MAX_CONFLICT_BLOCK_RESOLUTIONS {
        return Err(CoreError::SyncConflictInvalidInput);
    }
    let local = parse_nom_bytes(local_bytes).ok_or(CoreError::SyncConflictInvalidInput)?;
    let remote = parse_nom_bytes(remote_bytes).ok_or(CoreError::SyncConflictInvalidInput)?;
    let baseline = baseline_bytes.and_then(parse_nom_bytes);
    let next_timestamp = compute_monotonic_resolution_timestamp(now_utc, &local, Some(&remote))?;

    let local_blocks = index_blocks(Some(&local));
    let remote_blocks = index_blocks(Some(&remote));
    for block_id in block_resolutions.keys() {
        let known_in_deleted = local
            .deleted
            .iter()
            .any(|record| record.block_id == *block_id)
            || remote
                .deleted
                .iter()
                .any(|record| record.block_id == *block_id);
        if !local_blocks.contains_key(block_id.as_str())
            && !remote_blocks.contains_key(block_id.as_str())
            && !known_in_deleted
        {
            return Err(CoreError::SyncConflictInvalidInput);
        }
    }

    let same_entity =
        local.entity.id == remote.entity.id && local.entity.directive == remote.entity.directive;
    let mut merged = if same_entity {
        let matching_baseline = baseline.as_ref().filter(|base| {
            base.entity.id == local.entity.id && base.entity.directive == local.entity.directive
        });
        let deletion_resolutions = map_block_choices_to_deletion_resolutions(
            block_resolutions,
            &local_blocks,
            &remote_blocks,
        );
        let effective_retention = retention_days.clamp(1, MAX_TOMBSTONE_RETENTION_DAYS);
        match reconcile_nom_files(
            matching_baseline,
            &local,
            &remote,
            now_utc,
            effective_retention,
            &deletion_resolutions,
            None,
        ) {
            Ok(NomReconcileOutcome::Reconciled { file, .. }) => *file,
            Ok(NomReconcileOutcome::DeletionConflict { .. })
            | Err(NomReconcileError::InvalidRetentionDays) => {
                return Err(CoreError::SyncConflictInvalidInput);
            }
            Ok(NomReconcileOutcome::EntityMismatch { .. }) => local.clone(),
            Err(NomReconcileError::NomBase(error)) => return Err(CoreError::NomBase(error)),
        }
    } else {
        local.clone()
    };

    merged.entity.modified = next_timestamp;

    for (block_id, choice) in block_resolutions {
        let merged_index = merged
            .entity
            .blocks
            .iter()
            .position(|block| block.id == *block_id);
        let local_block = local_blocks.get(block_id.as_str()).copied();
        let remote_block = remote_blocks.get(block_id.as_str()).copied();

        match choice {
            SyncBlockMergeChoice::Local => {
                apply_explicit_block_selection(
                    &mut merged,
                    merged_index,
                    block_id,
                    local_block,
                    next_timestamp,
                );
            }
            SyncBlockMergeChoice::Remote => {
                apply_explicit_block_selection(
                    &mut merged,
                    merged_index,
                    block_id,
                    remote_block,
                    next_timestamp,
                );
            }
            SyncBlockMergeChoice::Delete => {
                if let Some(index) = merged_index {
                    merged.entity.blocks.remove(index);
                }
                upsert_tombstone(&mut merged.deleted, block_id, next_timestamp);
            }
        }
    }

    serialize_nom_base_with_indent(&merged, indent_width).map_err(CoreError::NomBase)
}

/// Stamps a `.nom` document's `entity.modified` and conflicted/differing Top-Level Block timestamps
/// strictly above `max(now_utc, local_max_ts, peer_max_ts)` and records tombstones for same-entity
/// live peer blocks excluded from `source_bytes` so subsequent sync cycles propagate this
/// authoritative user decision cleanly per `NOM Sync 1.0.0`.
///
/// # Errors
///
/// Returns [`CoreError::NomBase`] when `source_bytes` is not valid Layer 1 `NOM Base 1.0.0` UTF-8,
/// `now_utc` is invalid, or monotonic timestamp advancement overflows `9999-12-31T23:59:59Z`.
pub fn stamp_nom_monotonically(
    source_bytes: &[u8],
    peer_bytes: Option<&[u8]>,
    affected_block_ids: &[String],
    now_utc: NomUtcTimestamp,
    indent_width: usize,
) -> Result<String, CoreError> {
    let source_str =
        std::str::from_utf8(source_bytes).map_err(|_| CoreError::SyncConflictInvalidInput)?;
    let mut parsed = parse_nom_base_str(source_str).map_err(CoreError::NomBase)?;
    let peer = peer_bytes.and_then(parse_nom_bytes);
    let next_timestamp = compute_monotonic_resolution_timestamp(now_utc, &parsed, peer.as_ref())?;
    parsed.entity.modified = next_timestamp;

    let mut target_blocks: BTreeSet<String> = affected_block_ids.iter().cloned().collect();
    if let Some(ref peer_doc) = peer {
        let peer_map = index_blocks(Some(peer_doc));
        let peer_tombstones = index_tombstones(Some(peer_doc));
        for block in &parsed.entity.blocks {
            let differs_from_peer = match peer_map.get(block.id.as_str()).copied() {
                Some(peer_block) => {
                    format_canonical_top_level_block(block)
                        != format_canonical_top_level_block(peer_block)
                }
                None => true,
            };
            if differs_from_peer || peer_tombstones.contains_key(block.id.as_str()) {
                target_blocks.insert(block.id.clone());
            }
        }
        // Also ensure local tombstones that oppose a live remote block advance monotonically.
        for tombstone in &mut parsed.deleted {
            if peer_map.contains_key(tombstone.block_id.as_str()) {
                tombstone.deleted_at = next_timestamp;
            }
        }
        if peer_doc.entity.id == parsed.entity.id
            && peer_doc.entity.directive == parsed.entity.directive
        {
            merge_same_entity_peer_tombstones(&mut parsed, peer_doc, next_timestamp);
        }
    }

    for block in &mut parsed.entity.blocks {
        if target_blocks.contains(block.id.as_str()) {
            block.modified = Some(next_timestamp);
        }
    }
    parsed.deleted.retain(|tombstone| {
        !parsed
            .entity
            .blocks
            .iter()
            .any(|block| block.id == tombstone.block_id)
    });

    serialize_nom_base_with_indent(&parsed, indent_width).map_err(CoreError::NomBase)
}

/// Allocates a deterministic unoccupied sibling conflict copy relative path for `KeepBoth`.
///
/// # Errors
///
/// Returns [`CoreError::InvalidRelativeVaultPath`] if the parent path leaves insufficient room for
/// a valid bounded conflict copy filename, or [`CoreError::TargetPathExists`] if all bounded suffix
/// candidates are occupied.
pub fn build_unique_conflict_copy_path(
    base_relative_path: &str,
    remote_bytes: &[u8],
    exists: impl Fn(&str) -> bool,
) -> Result<String, CoreError> {
    let digest = sha256_hex(remote_bytes);
    let short_hash = digest.get(..8).unwrap_or(digest.as_str());

    let mut any_candidate_valid = false;
    for attempt in 1..=MAX_CONFLICT_COPY_ATTEMPTS {
        let suffix = if attempt == 1 {
            format!("conflict-{short_hash}")
        } else {
            format!("conflict-{short_hash}-{attempt}")
        };
        let Some(candidate_path) = format_bounded_conflict_copy_path(base_relative_path, &suffix)
        else {
            continue;
        };
        any_candidate_valid = true;
        if !exists(&candidate_path) {
            return Ok(candidate_path);
        }
    }
    if any_candidate_valid {
        Err(CoreError::TargetPathExists)
    } else {
        Err(CoreError::InvalidRelativeVaultPath)
    }
}

/// Returns `true` when `revision` (`sha256:<64-hex>`) matches the SHA-256 digest of `bytes`.
#[must_use]
pub fn revision_matches_bytes(revision: &str, bytes: &[u8]) -> bool {
    let Some(expected_hex) = revision.strip_prefix(CONTENT_REVISION_PREFIX) else {
        return false;
    };
    expected_hex == sha256_hex(bytes)
}

/// Formats a bounded, cross-platform-safe conflict copy relative path `<parent>/<stem>.<suffix>[.<ext>]`
/// respecting both [`MAX_CONFLICT_COPY_SEGMENT_BYTES`] and [`MAX_RELATIVE_PATH_BYTES`] /
/// [`MAX_REMOTE_PATH_BYTES`].
#[must_use]
pub(crate) fn format_bounded_conflict_copy_path(
    base_relative_path: &str,
    suffix: &str,
) -> Option<String> {
    let parent = extract_relative_parent_folder(base_relative_path);
    let file_name = extract_relative_file_name(base_relative_path);
    let (raw_stem, raw_extension) = split_file_name_stem_extension(file_name);
    let extension = raw_extension.trim_start_matches('.');
    let tail = if extension.is_empty() {
        format!(".{suffix}")
    } else {
        format!(".{suffix}.{extension}")
    };

    let max_total_path_bytes = MAX_RELATIVE_PATH_BYTES.min(MAX_REMOTE_PATH_BYTES);
    let parent_overhead = if parent.is_empty() {
        0
    } else {
        parent.len().checked_add(1)?
    };
    if parent_overhead >= max_total_path_bytes {
        return None;
    }
    let max_segment_bytes =
        (max_total_path_bytes - parent_overhead).min(MAX_CONFLICT_COPY_SEGMENT_BYTES);
    let max_stem_bytes = max_segment_bytes.checked_sub(tail.len())?;
    let clamped_stem = clamp_conflict_copy_stem(raw_stem, max_stem_bytes, &tail)?;
    let candidate_name = format!("{clamped_stem}{tail}");
    if segments_eq_case_insensitive(&candidate_name, file_name) {
        return None;
    }
    let candidate_path = if parent.is_empty() {
        candidate_name
    } else {
        format!("{parent}/{candidate_name}")
    };
    if validate_remote_path(&candidate_path).is_err()
        || RelativeVaultPath::parse(&candidate_path).is_err()
    {
        return None;
    }
    Some(candidate_path)
}

/// Returns `true` when `report` describes a locally deleted entity anchored at a distinct
/// `remote_path`, so `local_path` must not be read from or overwritten with unrelated local files.
#[must_use]
pub(crate) fn is_anchored_local_delete_conflict(
    report: &SyncConflictReport,
    local_path: &str,
) -> bool {
    matches!(
        report.kind,
        ConflictKind::FileEditDeleteConflict | ConflictKind::SyncGenerationRollback
    ) && report.local_revision.is_none()
        && report
            .remote_path
            .as_deref()
            .is_some_and(|path| path != local_path)
}

/// Presence and tombstone flags for one Top-Level Block across base, local, and remote documents.
#[derive(Clone, Copy)]
struct BlockPresence {
    in_base: bool,
    in_local: bool,
    in_remote: bool,
    local_tombstoned: bool,
    remote_tombstoned: bool,
}

/// Applies one explicit `Local` or `Remote` block choice onto `merged` at `next_timestamp`.
fn apply_explicit_block_selection(
    merged: &mut FileNode,
    merged_index: Option<usize>,
    block_id: &str,
    selected_block: Option<&BlockNode>,
    next_timestamp: NomUtcTimestamp,
) {
    if let Some(selected_node) = selected_block {
        let mut adopted = selected_node.clone();
        adopted.modified = Some(next_timestamp);
        if let Some(index) = merged_index {
            merged.entity.blocks[index] = adopted;
        } else {
            merged.entity.blocks.push(adopted);
        }
        merged.deleted.retain(|record| record.block_id != block_id);
    } else {
        if let Some(index) = merged_index {
            merged.entity.blocks.remove(index);
        }
        upsert_tombstone(&mut merged.deleted, block_id, next_timestamp);
    }
}

/// Clamps `raw_stem` on a UTF-8 char boundary to at most `max_stem_bytes`, trimming trailing
/// dots/whitespace and avoiding Windows reserved DOS device names when concatenated with `tail`.
fn clamp_conflict_copy_stem(raw_stem: &str, max_stem_bytes: usize, tail: &str) -> Option<String> {
    if max_stem_bytes == 0 {
        return None;
    }
    let mut end = raw_stem.len().min(max_stem_bytes);
    while end > 0 && !raw_stem.is_char_boundary(end) {
        end -= 1;
    }
    let mut candidate = raw_stem
        .get(..end)
        .unwrap_or_default()
        .trim_matches(|character: char| character.is_whitespace() || character == '.')
        .to_owned();
    while !candidate.is_empty() {
        let composed = format!("{candidate}{tail}");
        if is_valid_relative_path_segment(&composed) {
            return Some(candidate);
        }
        let _ = candidate.pop();
        let trimmed_len = candidate
            .trim_end_matches(|character: char| character.is_whitespace() || character == '.')
            .len();
        candidate.truncate(trimmed_len);
    }
    let fallback = format!("c{tail}");
    is_valid_relative_path_segment(&fallback).then(|| "c".to_owned())
}

/// Classifies one differing Top-Level Block across baseline, local, remote, and tombstone sets.
const fn classify_block_diff(presence: BlockPresence) -> SyncConflictBlockStatus {
    match (presence.in_local, presence.in_remote) {
        (true, true) => {
            if presence.in_base {
                SyncConflictBlockStatus::ModifiedBoth
            } else {
                SyncConflictBlockStatus::AddedBoth
            }
        }
        (true, false) => {
            if presence.remote_tombstoned || presence.in_base {
                SyncConflictBlockStatus::EditedLocallyDeletedRemotely
            } else {
                SyncConflictBlockStatus::OnlyLocal
            }
        }
        (false, true) => {
            if presence.local_tombstoned || presence.in_base {
                SyncConflictBlockStatus::DeletedLocallyEditedRemotely
            } else {
                SyncConflictBlockStatus::OnlyRemote
            }
        }
        (false, false) => SyncConflictBlockStatus::ModifiedBoth,
    }
}

/// Computes a monotonic UTC timestamp strictly greater than `now_utc` and every timestamp in
/// `local` and `peer`, failing with `InvalidTimestamp` on invalid `now_utc` or overflow past
/// `9999-12-31T23:59:59Z` (`NOM-SYNC-004`).
fn compute_monotonic_resolution_timestamp(
    now_utc: NomUtcTimestamp,
    local: &FileNode,
    peer: Option<&FileNode>,
) -> Result<NomUtcTimestamp, CoreError> {
    if !now_utc.is_valid() {
        return Err(CoreError::NomBase(NomBaseError::at_origin(
            NomBaseErrorCode::InvalidTimestamp,
        )));
    }
    let mut highest = now_utc.max(max_nom_timestamp(local));
    if let Some(peer_doc) = peer {
        highest = highest.max(max_nom_timestamp(peer_doc));
    }
    highest.advance_one_second().ok_or_else(|| {
        CoreError::NomBase(NomBaseError::at_origin(NomBaseErrorCode::InvalidTimestamp))
    })
}

/// Indexes Top-Level Blocks of `doc` by `<block_id>`.
fn index_blocks(doc: Option<&FileNode>) -> BTreeMap<&str, &BlockNode> {
    let Some(file) = doc else {
        return BTreeMap::new();
    };
    file.entity
        .blocks
        .iter()
        .map(|block| (block.id.as_str(), block))
        .collect()
}

/// Indexes `deleted` tombstones of `doc` by `<block_id>`.
fn index_tombstones(doc: Option<&FileNode>) -> BTreeMap<&str, &DeletedBlockRecord> {
    let Some(file) = doc else {
        return BTreeMap::new();
    };
    file.deleted
        .iter()
        .map(|record| (record.block_id.as_str(), record))
        .collect()
}

/// Maps explicit per-block merge choices into Step 2 `NOM-SYNC-011` deletion resolutions.
fn map_block_choices_to_deletion_resolutions(
    block_resolutions: &BTreeMap<String, SyncBlockMergeChoice>,
    local_blocks: &BTreeMap<&str, &BlockNode>,
    remote_blocks: &BTreeMap<&str, &BlockNode>,
) -> BTreeMap<String, DeletionResolution> {
    let mut mapped = BTreeMap::new();
    for (block_id, choice) in block_resolutions {
        let resolution = match choice {
            SyncBlockMergeChoice::Delete => DeletionResolution::Delete,
            SyncBlockMergeChoice::Local => {
                if local_blocks.contains_key(block_id.as_str()) {
                    DeletionResolution::Keep
                } else {
                    DeletionResolution::Delete
                }
            }
            SyncBlockMergeChoice::Remote => {
                if remote_blocks.contains_key(block_id.as_str()) {
                    DeletionResolution::Keep
                } else {
                    DeletionResolution::Delete
                }
            }
        };
        mapped.insert(block_id.clone(), resolution);
    }
    mapped
}

/// Computes the highest UTC revision timestamp present in `file`.
fn max_nom_timestamp(file: &FileNode) -> NomUtcTimestamp {
    let mut highest = file.entity.modified;
    for block in &file.entity.blocks {
        if let Some(modified) = block.modified {
            if modified > highest {
                highest = modified;
            }
        }
    }
    for tombstone in &file.deleted {
        if tombstone.deleted_at > highest {
            highest = tombstone.deleted_at;
        }
    }
    highest
}

/// Records tombstones for same-entity live peer blocks omitted from `parsed` and preserves active
/// peer tombstones (retaining `max(local, peer)`) so omitted deletions do not resurrect on offline
/// replicas.
fn merge_same_entity_peer_tombstones(
    parsed: &mut FileNode,
    peer_doc: &FileNode,
    next_timestamp: NomUtcTimestamp,
) {
    let local_block_ids: HashSet<&str> = parsed
        .entity
        .blocks
        .iter()
        .map(|block| block.id.as_str())
        .collect();
    let mut merged_tombstones: BTreeMap<String, NomUtcTimestamp> = parsed
        .deleted
        .iter()
        .map(|record| (record.block_id.clone(), record.deleted_at))
        .collect();
    for peer_block in &peer_doc.entity.blocks {
        if !local_block_ids.contains(peer_block.id.as_str()) {
            merged_tombstones.insert(peer_block.id.clone(), next_timestamp);
        }
    }
    for peer_tombstone in &peer_doc.deleted {
        if local_block_ids.contains(peer_tombstone.block_id.as_str()) {
            continue;
        }
        merged_tombstones
            .entry(peer_tombstone.block_id.clone())
            .and_modify(|existing| {
                if peer_tombstone.deleted_at > *existing {
                    *existing = peer_tombstone.deleted_at;
                }
            })
            .or_insert(peer_tombstone.deleted_at);
    }
    parsed.deleted = merged_tombstones
        .into_iter()
        .map(|(block_id, deleted_at)| DeletedBlockRecord {
            block_id,
            deleted_at,
        })
        .collect();
}

/// Parses UTF-8 bytes as a `NOM Base 1.0.0` [`FileNode`], returning `None` for binary or invalid syntax.
fn parse_nom_bytes(bytes: &[u8]) -> Option<FileNode> {
    std::str::from_utf8(bytes)
        .ok()
        .and_then(|source| parse_nom_base_str(source).ok())
}

/// Truncates `text` to at most `max_bytes` on a UTF-8 char boundary, returning `(preview, truncated)`.
fn truncate_utf8_preview(text: &str, max_bytes: usize) -> (String, bool) {
    if text.len() <= max_bytes {
        return (text.to_owned(), false);
    }
    let mut end = max_bytes;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    (text[..end].to_owned(), true)
}

/// Inserts or updates a `deleted` tombstone for `block_id` with `deleted_at` in deterministic sorted order.
fn upsert_tombstone(
    deleted: &mut Vec<DeletedBlockRecord>,
    block_id: &str,
    deleted_at: NomUtcTimestamp,
) {
    if let Some(existing) = deleted.iter_mut().find(|rec| rec.block_id == block_id) {
        existing.deleted_at = deleted_at;
    } else {
        deleted.push(DeletedBlockRecord {
            block_id: block_id.to_owned(),
            deleted_at,
        });
    }
    deleted.sort_by(|left, right| left.block_id.cmp(&right.block_id));
}

#[cfg(test)]
mod tests {
    use crate::sync::conflict::SyncConflictBuilder;

    use super::*;

    fn utc(raw: &str) -> NomUtcTimestamp {
        NomUtcTimestamp::parse_strict(raw).expect("valid UTC timestamp")
    }

    fn sample_nom(entity_ts: &str, block_ts: &str, body: &str) -> Vec<u8> {
        format!(
            "NOM 1.0.0\n\ndocument AbCdEf1234 {entity_ts} {{\n    doc_spec 0.1.0\n    text blk001 {block_ts} {{\n        body \"{body}\"\n    }}\n}}\n"
        )
        .into_bytes()
    }

    #[test]
    fn valid_conflict_id_accepts_canonical_and_rejects_traversal() {
        assert!(is_valid_conflict_id("sc-0123456789abcdef"));
        assert!(!is_valid_conflict_id(""));
        assert!(!is_valid_conflict_id("sc-"));
        assert!(!is_valid_conflict_id("sc-../escape"));
        assert!(!is_valid_conflict_id("other-0123456789abcdef"));
    }

    #[test]
    fn compute_nom_block_diffs_detects_modified_and_deletion_conflicts() {
        let base = sample_nom("2026-06-01T10:00:00Z", "2026-06-01T10:00:00Z", "Base");
        let local = sample_nom("2026-06-01T10:02:00Z", "2026-06-01T10:02:00Z", "Local");
        let remote = sample_nom("2026-06-01T10:03:00Z", "2026-06-01T10:03:00Z", "Remote");
        let report = SyncConflictReport::build(SyncConflictBuilder {
            base_bytes: Some(&base),
            block_ids: vec!["blk001".to_owned()],
            conflict_copy_path: None,
            detected_at: utc("2026-06-01T10:04:00Z"),
            detail: "Concurrent edit.",
            entity_id: Some("AbCdEf1234".to_owned()),
            handler_id: "nom-sync",
            kind: ConflictKind::BlockContentConflict,
            local_bytes: Some(&local),
            local_path: None,
            relative_path: "Notes/Spec.nom",
            remote_bytes: Some(&remote),
            remote_etag: Some("\"etag-r\"".to_owned()),
            remote_path: None,
        });
        let diffs = compute_nom_block_diffs(&report, Some(&base), Some(&local), Some(&remote));
        assert_eq!(diffs.len(), 1);
        assert_eq!(diffs[0].block_id, "blk001");
        assert_eq!(diffs[0].status, SyncConflictBlockStatus::ModifiedBoth);
        assert!(diffs[0]
            .local_text
            .as_deref()
            .is_some_and(|text| text.contains("Local")));
        assert!(diffs[0]
            .remote_text
            .as_deref()
            .is_some_and(|text| text.contains("Remote")));
    }

    #[test]
    fn apply_nom_block_resolutions_updates_blocks_and_tombstones_monotonically() {
        let local = "NOM 1.0.0\n\ndocument AbCdEf1234 2026-06-01T10:02:00Z {\n    doc_spec 0.1.0\n    text b1 2026-06-01T10:02:00Z {\n        body \"Local b1\"\n    }\n    text b2 2026-06-01T10:02:00Z {\n        body \"Local b2\"\n    }\n}\n";
        let remote = "NOM 1.0.0\n\ndocument AbCdEf1234 2026-06-01T10:05:00Z {\n    doc_spec 0.1.0\n    text b1 2026-06-01T10:05:00Z {\n        body \"Remote b1\"\n    }\n}\n\ndeleted {\n    block b2 2026-06-01T10:05:00Z\n}\n";
        let mut choices = BTreeMap::new();
        choices.insert("b1".to_owned(), SyncBlockMergeChoice::Remote);
        choices.insert("b2".to_owned(), SyncBlockMergeChoice::Delete);

        let merged = apply_nom_block_resolutions(
            local.as_bytes(),
            remote.as_bytes(),
            &choices,
            utc("2026-06-01T10:03:00Z"),
            4,
        )
        .expect("apply block resolutions");
        let parsed = parse_nom_base_str(&merged).expect("parse merged");
        assert_eq!(parsed.entity.modified, utc("2026-06-01T10:05:01Z"));
        assert_eq!(parsed.entity.blocks.len(), 1);
        assert_eq!(parsed.entity.blocks[0].id, "b1");
        assert_eq!(
            parsed.entity.blocks[0].modified,
            Some(utc("2026-06-01T10:05:01Z"))
        );
        assert_eq!(parsed.deleted.len(), 1);
        assert_eq!(parsed.deleted[0].block_id, "b2");
        assert_eq!(parsed.deleted[0].deleted_at, utc("2026-06-01T10:05:01Z"));
    }

    #[test]
    fn build_unique_conflict_copy_path_avoids_collisions() {
        let first = build_unique_conflict_copy_path("Docs/Report.pdf", b"remote", |_| false)
            .expect("first path");
        assert!(first.starts_with("Docs/Report.conflict-"));
        assert!(std::path::Path::new(&first)
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("pdf")));

        let second =
            build_unique_conflict_copy_path("Docs/Report.pdf", b"remote", |path| path == first)
                .expect("second path");
        assert!(second.contains("-2.pdf"));
    }

    #[test]
    fn stamp_nom_monotonically_tombstones_missing_live_peer_blocks_to_prevent_resurrection() {
        let local = "NOM 1.0.0\n\ndocument AbCdEf1234 2026-06-01T10:02:00Z {\n    doc_spec 0.1.0\n    text b1 2026-06-01T10:02:00Z {\n        body \"Kept block\"\n    }\n}\n";
        let remote = "NOM 1.0.0\n\ndocument AbCdEf1234 2026-06-01T10:01:00Z {\n    doc_spec 0.1.0\n    text b1 2026-06-01T10:01:00Z {\n        body \"Kept block\"\n    }\n    text old_sec 2026-06-01T10:01:00Z {\n        body \"Deleted long ago\"\n    }\n}\n";
        let now_utc = utc("2026-06-01T10:05:00Z");

        let stamped_source = stamp_nom_monotonically(
            local.as_bytes(),
            Some(remote.as_bytes()),
            &["old_sec".to_owned()],
            now_utc,
            4,
        )
        .expect("stamp monotonically");
        let stamped_ast = parse_nom_base_str(&stamped_source).expect("parse stamped");
        assert!(
            stamped_ast
                .deleted
                .iter()
                .any(|record| record.block_id == "old_sec"),
            "missing live peer block old_sec must be tombstoned in stamped.deleted"
        );

        let remote_ast = parse_nom_base_str(remote).expect("parse remote");
        let reconciled = crate::sync::nom_reconcile::reconcile_nom_files(
            None,
            &stamped_ast,
            &remote_ast,
            now_utc,
            30,
            &BTreeMap::new(),
            None,
        )
        .expect("reconcile stamped against remote");
        match reconciled {
            crate::sync::nom_reconcile::NomReconcileOutcome::Reconciled { file, .. } => {
                assert!(
                    file.entity.blocks.iter().all(|block| block.id != "old_sec"),
                    "old_sec must not resurrect on subsequent reconciliation"
                );
            }
            other => {
                assert!(
                    matches!(
                        other,
                        crate::sync::nom_reconcile::NomReconcileOutcome::Reconciled { .. }
                    ),
                    "expected Reconciled outcome, got {other:?}"
                );
            }
        }

        // Different entity identity must NOT import unrelated peer tombstones.
        let different_entity = "NOM 1.0.0\n\ndocument ZzYyXx9876 2026-06-01T10:01:00Z {\n    doc_spec 0.1.0\n    text alien 2026-06-01T10:01:00Z {\n        body \"Other entity\"\n    }\n}\n";
        let mismatch_stamped = stamp_nom_monotonically(
            local.as_bytes(),
            Some(different_entity.as_bytes()),
            &[],
            now_utc,
            4,
        )
        .expect("stamp with mismatched peer entity");
        let mismatch_ast = parse_nom_base_str(&mismatch_stamped).expect("parse mismatch stamped");
        assert!(
            mismatch_ast.deleted.is_empty(),
            "peer blocks from a different entity must not be tombstoned"
        );
    }

    #[test]
    fn monotonic_resolution_timestamp_rejects_max_timestamp_overflow_and_invalid_now_utc() {
        let local = "NOM 1.0.0\n\ndocument AbCdEf1234 2026-06-01T10:00:00Z {\n    doc_spec 0.1.0\n    text b1 2026-06-01T10:00:00Z {\n        body \"Local\"\n    }\n}\n";
        let remote_max = "NOM 1.0.0\n\ndocument AbCdEf1234 2026-06-01T10:00:00Z {\n    doc_spec 0.1.0\n}\n\ndeleted {\n    block b1 9999-12-31T23:59:59Z\n}\n";
        let mut choices = BTreeMap::new();
        choices.insert("b1".to_owned(), SyncBlockMergeChoice::Local);

        let block_resolution_overflow = apply_nom_block_resolutions(
            local.as_bytes(),
            remote_max.as_bytes(),
            &choices,
            utc("2026-06-01T10:05:00Z"),
            4,
        );
        assert!(
            matches!(
                block_resolution_overflow,
                Err(CoreError::NomBase(error))
                    if error.code == stratomicon_library::nom_base::NomBaseErrorCode::InvalidTimestamp
            ),
            "apply_nom_block_resolutions must reject 9999-12-31T23:59:59Z overflow, got {block_resolution_overflow:?}"
        );

        let stamp_overflow = stamp_nom_monotonically(
            local.as_bytes(),
            Some(remote_max.as_bytes()),
            &["b1".to_owned()],
            utc("2026-06-01T10:05:00Z"),
            4,
        );
        assert!(
            matches!(
                stamp_overflow,
                Err(CoreError::NomBase(error))
                    if error.code == stratomicon_library::nom_base::NomBaseErrorCode::InvalidTimestamp
            ),
            "stamp_nom_monotonically must reject 9999-12-31T23:59:59Z overflow, got {stamp_overflow:?}"
        );

        let invalid_now = NomUtcTimestamp {
            year: 0,
            month: 0,
            day: 0,
            hour: 0,
            minute: 0,
            second: 0,
        };
        let invalid_now_result =
            stamp_nom_monotonically(local.as_bytes(), None, &["b1".to_owned()], invalid_now, 4);
        assert!(
            matches!(
                invalid_now_result,
                Err(CoreError::NomBase(error))
                    if error.code == stratomicon_library::nom_base::NomBaseErrorCode::InvalidTimestamp
            ),
            "invalid now_utc must fail with InvalidTimestamp, got {invalid_now_result:?}"
        );
    }

    #[test]
    fn compute_nom_block_diffs_handles_max_blocks_per_file_without_quadratic_scan() {
        let max_blocks = stratomicon_library::nom_base::model::MAX_BLOCKS_PER_FILE;
        let block_ids: Vec<String> = (0..max_blocks)
            .map(|index| format!("blk{index:04}"))
            .collect();
        let report = SyncConflictReport::build(SyncConflictBuilder {
            base_bytes: None,
            block_ids,
            conflict_copy_path: None,
            detected_at: utc("2026-06-01T10:04:00Z"),
            detail: "Large conflict set.",
            entity_id: Some("AbCdEf1234".to_owned()),
            handler_id: "nom-sync",
            kind: ConflictKind::BlockContentConflict,
            local_bytes: None,
            local_path: None,
            relative_path: "Notes/Large.nom",
            remote_bytes: None,
            remote_etag: None,
            remote_path: None,
        });
        let diffs = compute_nom_block_diffs(&report, None, None, None);
        assert_eq!(diffs.len(), max_blocks);
    }

    #[test]
    fn build_unique_conflict_copy_path_bounds_deep_paths_multibyte_utf8_and_reserved_names() {
        // 1. Valid 1,015-byte nested path must stay <= MAX_RELATIVE_PATH_BYTES (1024).
        let deep_parent = vec!["abcdefghij"; 91].join("/");
        let long_nested_path = format!("{deep_parent}/file12345.nom");
        assert!(crate::runtime::RelativeVaultPath::parse(&long_nested_path).is_ok());
        let nested_copy =
            build_unique_conflict_copy_path(&long_nested_path, b"remote-bytes", |_| false)
                .expect("bounded conflict copy path for deep nested file");
        assert!(
            crate::runtime::RelativeVaultPath::parse(&nested_copy).is_ok(),
            "nested conflict copy path must pass RelativeVaultPath::parse (len={})",
            nested_copy.len()
        );
        assert!(
            crate::sync::remote::validate_remote_path(&nested_copy).is_ok(),
            "nested conflict copy path must pass validate_remote_path"
        );

        // 2. Valid 244-byte multi-byte UTF-8 filename must stay <= 255 bytes on valid UTF-8 boundary.
        let wide_utf8_name = format!("{}.nom", "漢".repeat(80));
        assert_eq!(wide_utf8_name.len(), 244);
        let wide_copy = build_unique_conflict_copy_path(&wide_utf8_name, b"remote-utf8", |_| false)
            .expect("bounded conflict copy path for multi-byte UTF-8 filename");
        let wide_file_name = extract_relative_file_name(&wide_copy);
        assert!(
            wide_file_name.len() <= 255,
            "conflict copy filename exceeded NAME_MAX (len={})",
            wide_file_name.len()
        );
        assert!(crate::runtime::RelativeVaultPath::parse(&wide_copy).is_ok());

        // 3. Stem truncation landing on a Windows reserved DOS device name must avoid reserved prefix.
        let reserved_parent = format!("{}/ab", vec!["abcdefghij"; 90].join("/"));
        let reserved_source = format!("{reserved_parent}/CONCEPT.nom");
        let reserved_copy =
            build_unique_conflict_copy_path(&reserved_source, b"remote-reserved", |_| false)
                .expect("reserved-name-safe conflict copy");
        assert!(
            crate::runtime::RelativeVaultPath::parse(&reserved_copy).is_ok(),
            "conflict copy `{reserved_copy}` must avoid Windows reserved device names"
        );

        // 4. Parent path leaving zero room for fixed suffix + extension must fail cleanly.
        let unfit_parent = format!("{}/abcd", vec!["abcdefghij"; 91].join("/"));
        let unfit_source = format!("{unfit_parent}/a.nom");
        assert!(crate::runtime::RelativeVaultPath::parse(&unfit_source).is_ok());
        assert!(
            build_unique_conflict_copy_path(&unfit_source, b"remote-unfit", |_| false).is_err(),
            "parent leaving insufficient room for conflict copy suffix must return Err"
        );
    }

    #[test]
    fn format_bounded_and_unique_conflict_copy_paths_never_equal_primary_path() {
        let remote_bytes = b"%PDF-1.5 distinct-copy";
        let digest = sha256_hex(remote_bytes);
        let short_hash = &digest[..8];
        let root_path = format!("{}.conflict-{short_hash}.pdf", "a".repeat(178));
        assert_eq!(root_path.len(), 200);
        assert!(
            format_bounded_conflict_copy_path(&root_path, &format!("conflict-{short_hash}"))
                .is_none(),
            "format_bounded_conflict_copy_path must never return base_relative_path"
        );
        let unique_copy = build_unique_conflict_copy_path(&root_path, remote_bytes, |_| false)
            .expect("attempt -2 must succeed when attempt 1 equals primary path");
        assert_ne!(unique_copy, root_path);
        assert!(unique_copy.contains(&format!(".conflict-{short_hash}-2.pdf")));
    }

    #[test]
    fn stamp_nom_monotonically_preserves_same_entity_peer_tombstones_to_prevent_resurrection() {
        let base = "NOM 1.0.0\n\ndocument AbCdEf1234 2026-06-01T10:00:00Z {\n    doc_spec 0.1.0\n    text b1 2026-06-01T10:00:00Z {\n        body \"base1\"\n    }\n    text b2 2026-06-01T10:00:00Z {\n        body \"base2\"\n    }\n}\n";
        let remote = "NOM 1.0.0\n\ndocument AbCdEf1234 2026-06-01T10:03:00Z {\n    doc_spec 0.1.0\n    text b1 2026-06-01T10:03:00Z {\n        body \"remote1\"\n    }\n}\n\ndeleted {\n    block b2 2026-06-01T10:03:00Z\n}\n";
        let manual_merge = "NOM 1.0.0\n\ndocument AbCdEf1234 2026-06-01T10:02:00Z {\n    doc_spec 0.1.0\n    text b1 2026-06-01T10:02:00Z {\n        body \"merged1\"\n    }\n}\n";
        let now_utc = utc("2026-06-01T10:05:00Z");

        let stamped_source = stamp_nom_monotonically(
            manual_merge.as_bytes(),
            Some(remote.as_bytes()),
            &["b1".to_owned()],
            now_utc,
            4,
        )
        .expect("stamp monotonically");
        let stamped_ast = parse_nom_base_str(&stamped_source).expect("parse stamped");
        assert!(
            stamped_ast.deleted.iter().any(|record| {
                record.block_id == "b2" && record.deleted_at == utc("2026-06-01T10:03:00Z")
            }),
            "active peer tombstone for omitted block b2 must be preserved, got {:?}",
            stamped_ast.deleted
        );

        // Offline third replica C still holding base reconciles against the pushed resolution: b2 must stay deleted.
        let base_ast = parse_nom_base_str(base).expect("parse base");
        let reconciled = crate::sync::nom_reconcile::reconcile_nom_files(
            Some(&base_ast),
            &base_ast,
            &stamped_ast,
            utc("2026-06-01T10:06:00Z"),
            30,
            &BTreeMap::new(),
            None,
        )
        .expect("reconcile offline replica against stamped manual merge");
        match reconciled {
            crate::sync::nom_reconcile::NomReconcileOutcome::Reconciled { file, .. } => {
                assert!(
                    file.entity.blocks.iter().all(|block| block.id != "b2"),
                    "recently deleted block b2 must not resurrect on offline replica C"
                );
            }
            other => {
                assert!(
                    matches!(
                        other,
                        crate::sync::nom_reconcile::NomReconcileOutcome::Reconciled { .. }
                    ),
                    "expected Reconciled outcome, got {other:?}"
                );
            }
        }

        // Newer peer tombstone timestamp must advance an older local tombstone for the same block.
        let local_older_tombstone = "NOM 1.0.0\n\ndocument AbCdEf1234 2026-06-01T10:02:00Z {\n    doc_spec 0.1.0\n    text b1 2026-06-01T10:02:00Z {\n        body \"merged1\"\n    }\n}\n\ndeleted {\n    block b2 2026-06-01T10:01:00Z\n}\n";
        let merged_tombstone_source = stamp_nom_monotonically(
            local_older_tombstone.as_bytes(),
            Some(remote.as_bytes()),
            &["b1".to_owned()],
            now_utc,
            4,
        )
        .expect("stamp with older local tombstone");
        let merged_tombstone_ast =
            parse_nom_base_str(&merged_tombstone_source).expect("parse merged tombstone");
        assert!(
            merged_tombstone_ast.deleted.iter().any(|record| {
                record.block_id == "b2" && record.deleted_at == utc("2026-06-01T10:03:00Z")
            }),
            "peer tombstone with newer deleted_at must win max(local, peer), got {:?}",
            merged_tombstone_ast.deleted
        );
    }

    #[test]
    fn allowed_strategies_for_conflict_requires_existing_local_for_keep_both() {
        let kinds = [
            ConflictKind::BinaryConflict,
            ConflictKind::BlockContentConflict,
            ConflictKind::DeletionConflict,
            ConflictKind::DuplicateEntityId,
            ConflictKind::EntityMismatch,
            ConflictKind::ExpiredTombstone,
            ConflictKind::FileEditDeleteConflict,
            ConflictKind::PathConflict,
            ConflictKind::PluginConflict,
            ConflictKind::SyncGenerationRollback,
        ];
        for kind in kinds {
            let report = SyncConflictReport::build(SyncConflictBuilder {
                base_bytes: None,
                block_ids: Vec::new(),
                conflict_copy_path: None,
                detected_at: utc("2026-06-01T10:00:00Z"),
                detail: "Conflict fixture.",
                entity_id: Some("AbCdEf1234".to_owned()),
                handler_id: "sync-engine",
                kind,
                local_bytes: Some(b"local"),
                local_path: None,
                relative_path: "Notes/Doc.nom",
                remote_bytes: Some(b"remote"),
                remote_etag: Some("etag-1".to_owned()),
                remote_path: None,
            });
            let without_local = allowed_strategies_for_conflict(&report, true, false, false);
            assert!(
                !without_local.contains(&SyncConflictResolutionStrategy::KeepBoth),
                "KeepBoth must be disallowed for {kind:?} when local file is absent: {without_local:?}"
            );
            let with_both = allowed_strategies_for_conflict(&report, true, true, false);
            assert!(
                with_both.contains(&SyncConflictResolutionStrategy::KeepBoth),
                "KeepBoth must be allowed for {kind:?} when both local and remote exist: {with_both:?}"
            );
        }
    }

    #[test]
    fn allowed_strategies_for_conflict_omits_keep_both_for_shared_settings_paths() {
        for shared_path in [
            ".stratomicon/settings.nom",
            ".stratomicon/settings/plugins/app-docs.nom",
        ] {
            let report = SyncConflictReport::build(SyncConflictBuilder {
                base_bytes: None,
                block_ids: Vec::new(),
                conflict_copy_path: None,
                detected_at: utc("2026-06-01T10:00:00Z"),
                detail: "Shared settings conflict.",
                entity_id: Some("VaultCfg01".to_owned()),
                handler_id: "sync-engine",
                kind: ConflictKind::SyncGenerationRollback,
                local_bytes: Some(b"local"),
                local_path: None,
                relative_path: shared_path,
                remote_bytes: Some(b"remote"),
                remote_etag: Some("etag-1".to_owned()),
                remote_path: None,
            });
            let allowed = allowed_strategies_for_conflict(&report, true, true, false);
            assert!(
                !allowed.contains(&SyncConflictResolutionStrategy::KeepBoth),
                "KeepBoth must be omitted for shared settings path `{shared_path}`: {allowed:?}"
            );
            assert!(allowed.contains(&SyncConflictResolutionStrategy::KeepLocal));
            assert!(allowed.contains(&SyncConflictResolutionStrategy::KeepRemote));
            assert!(allowed.contains(&SyncConflictResolutionStrategy::ApplyManualMerge));
        }
    }
}
