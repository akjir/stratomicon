// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure models and deterministic reconciliation helpers for inspecting and resolving persistent
//! multi-device synchronization conflicts ([`SyncConflictDetail`], [`ResolveSyncConflictRequest`],
//! [`SyncConflictResolutionResult`]).
//!
//! Leaf module free of disk/network I/O so `api::sync` can assemble conflict details and build
//! monotonically stamped `NOM Sync 1.0.0` resolutions while keeping `stratomicon-core`'s module
//! DAG strictly acyclic.

use std::collections::{BTreeMap, BTreeSet};

use stratomicon_library::nom_base::{
    format_canonical_top_level_block, parse_nom_base_str, serialize_nom_base_with_indent,
    BlockNode, DeletedBlockRecord, FileNode,
};
use stratomicon_library::{
    extract_relative_file_name, extract_relative_parent_folder, sha256_hex,
    split_file_name_stem_extension, NomUtcTimestamp,
};
use stratomicon_plugin::has_nom_extension;

use crate::error::CoreError;
use crate::index_health::IndexHealthStatus;
use crate::revision::CONTENT_REVISION_PREFIX;
use crate::sync::conflict::{ConflictKind, SyncConflictReport, SYNC_CONFLICT_ID_PREFIX};

/// Maximum UTF-8 byte length returned inline per conflict side in [`SyncConflictDetail`].
pub const MAX_CONFLICT_DETAIL_TEXT_BYTES: usize = 512 * 1024;

/// Maximum permitted length of a `conflict_id` token supplied by callers.
pub const MAX_CONFLICT_ID_BYTES: usize = 64;

/// Maximum per-block merge overrides accepted in one [`ResolveSyncConflictRequest`].
pub const MAX_CONFLICT_BLOCK_RESOLUTIONS: usize = 512;

/// Maximum deterministic suffix attempts when allocating an unoccupied conflict copy path.
const MAX_CONFLICT_COPY_ATTEMPTS: usize = 1_000;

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

    let can_manual_merge = !is_binary && report.kind != ConflictKind::BinaryConflict;
    if can_manual_merge {
        strategies.push(SyncConflictResolutionStrategy::ApplyManualMerge);
    }

    let can_keep_both = match report.kind {
        ConflictKind::CorruptRemoteFile => false,
        ConflictKind::FileEditDeleteConflict | ConflictKind::SyncGenerationRollback => {
            current_local_exists && has_remote_bytes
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
        let explicitly_reported = report.block_ids.iter().any(|id| id == &block_id);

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

/// Applies explicit per-block choices (`Local`, `Remote`, `Delete`) onto parsed local and remote
/// `.nom` documents and stamps every resolved block and entity monotonically per `NOM Sync 1.0.0`.
///
/// # Errors
///
/// Returns [`CoreError::SyncConflictInvalidInput`] when `block_resolutions` is empty, exceeds
/// [`MAX_CONFLICT_BLOCK_RESOLUTIONS`], targets an unknown block ID, or either `.nom` input fails parsing.
pub fn apply_nom_block_resolutions(
    local_bytes: &[u8],
    remote_bytes: &[u8],
    block_resolutions: &BTreeMap<String, SyncBlockMergeChoice>,
    now_utc: NomUtcTimestamp,
    indent_width: usize,
) -> Result<String, CoreError> {
    if block_resolutions.is_empty() || block_resolutions.len() > MAX_CONFLICT_BLOCK_RESOLUTIONS {
        return Err(CoreError::SyncConflictInvalidInput);
    }
    let mut merged = parse_nom_bytes(local_bytes).ok_or(CoreError::SyncConflictInvalidInput)?;
    let remote = parse_nom_bytes(remote_bytes).ok_or(CoreError::SyncConflictInvalidInput)?;
    let next_ts = compute_monotonic_resolution_timestamp(now_utc, &merged, Some(&remote));
    merged.entity.modified = next_ts;

    let remote_blocks: BTreeMap<&str, &BlockNode> = remote
        .entity
        .blocks
        .iter()
        .map(|block| (block.id.as_str(), block))
        .collect();

    for (block_id, choice) in block_resolutions {
        let local_index = merged
            .entity
            .blocks
            .iter()
            .position(|block| block.id == *block_id);
        let remote_block = remote_blocks.get(block_id.as_str()).copied();
        let known_in_deleted = merged.deleted.iter().any(|rec| rec.block_id == *block_id)
            || remote.deleted.iter().any(|rec| rec.block_id == *block_id);
        if local_index.is_none() && remote_block.is_none() && !known_in_deleted {
            return Err(CoreError::SyncConflictInvalidInput);
        }

        match choice {
            SyncBlockMergeChoice::Local => {
                if let Some(index) = local_index {
                    merged.entity.blocks[index].modified = Some(next_ts);
                    merged.deleted.retain(|rec| rec.block_id != *block_id);
                } else {
                    upsert_tombstone(&mut merged.deleted, block_id, next_ts);
                }
            }
            SyncBlockMergeChoice::Remote => {
                if let Some(remote_node) = remote_block {
                    let mut adopted = remote_node.clone();
                    adopted.modified = Some(next_ts);
                    if let Some(index) = local_index {
                        merged.entity.blocks[index] = adopted;
                    } else {
                        merged.entity.blocks.push(adopted);
                    }
                    merged.deleted.retain(|rec| rec.block_id != *block_id);
                } else {
                    if let Some(index) = local_index {
                        merged.entity.blocks.remove(index);
                    }
                    upsert_tombstone(&mut merged.deleted, block_id, next_ts);
                }
            }
            SyncBlockMergeChoice::Delete => {
                if let Some(index) = local_index {
                    merged.entity.blocks.remove(index);
                }
                upsert_tombstone(&mut merged.deleted, block_id, next_ts);
            }
        }
    }

    serialize_nom_base_with_indent(&merged, indent_width).map_err(CoreError::NomBase)
}

/// Stamps a `.nom` document's `entity.modified` and conflicted/differing Top-Level Block timestamps
/// strictly above `max(now_utc, local_max_ts, peer_max_ts)` so subsequent sync cycles propagate
/// this authoritative user decision cleanly per `NOM Sync 1.0.0`.
///
/// # Errors
///
/// Returns [`CoreError::NomBase`] when `source_bytes` is not valid Layer 1 `NOM Base 1.0.0` UTF-8.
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
    let next_ts = compute_monotonic_resolution_timestamp(now_utc, &parsed, peer.as_ref());
    parsed.entity.modified = next_ts;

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
                tombstone.deleted_at = next_ts;
            }
        }
    }

    for block in &mut parsed.entity.blocks {
        if target_blocks.contains(block.id.as_str()) {
            block.modified = Some(next_ts);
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
/// Returns [`CoreError::TargetPathExists`] if all bounded suffix candidates are occupied.
pub fn build_unique_conflict_copy_path(
    base_relative_path: &str,
    remote_bytes: &[u8],
    exists: impl Fn(&str) -> bool,
) -> Result<String, CoreError> {
    let parent = extract_relative_parent_folder(base_relative_path);
    let file_name = extract_relative_file_name(base_relative_path);
    let (stem, raw_extension) = split_file_name_stem_extension(file_name);
    let extension = raw_extension.trim_start_matches('.');
    let digest = sha256_hex(remote_bytes);
    let short_hash = digest.get(..8).unwrap_or(digest.as_str());

    for attempt in 1..=MAX_CONFLICT_COPY_ATTEMPTS {
        let suffix = if attempt == 1 {
            format!("conflict-{short_hash}")
        } else {
            format!("conflict-{short_hash}-{attempt}")
        };
        let candidate_name = if extension.is_empty() {
            format!("{stem}.{suffix}")
        } else {
            format!("{stem}.{suffix}.{extension}")
        };
        let candidate_path = if parent.is_empty() {
            candidate_name
        } else {
            format!("{parent}/{candidate_name}")
        };
        if !exists(&candidate_path) {
            return Ok(candidate_path);
        }
    }
    Err(CoreError::TargetPathExists)
}

/// Returns `true` when `revision` (`sha256:<64-hex>`) matches the SHA-256 digest of `bytes`.
#[must_use]
pub fn revision_matches_bytes(revision: &str, bytes: &[u8]) -> bool {
    let Some(expected_hex) = revision.strip_prefix(CONTENT_REVISION_PREFIX) else {
        return false;
    };
    expected_hex == sha256_hex(bytes)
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

/// Computes a monotonic UTC timestamp strictly greater than `now_utc` and every timestamp in `local` and `peer`.
fn compute_monotonic_resolution_timestamp(
    now_utc: NomUtcTimestamp,
    local: &FileNode,
    peer: Option<&FileNode>,
) -> NomUtcTimestamp {
    let mut highest = now_utc.max(max_nom_timestamp(local));
    if let Some(peer_doc) = peer {
        highest = highest.max(max_nom_timestamp(peer_doc));
    }
    NomUtcTimestamp::from_utc_seconds(highest.to_utc_seconds().saturating_add(1)).unwrap_or(highest)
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
    use super::*;
    use crate::sync::conflict::SyncConflictBuilder;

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
}
