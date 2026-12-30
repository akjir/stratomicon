// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Structured synchronization conflict classification ([`ConflictKind`]), persistent conflict
//! report contract ([`SyncConflictReport`]), and aggregate synchronization status snapshot
//! ([`SyncStatusSnapshot`]) shared between [`crate::SyncHandler`], [`crate::SyncEngine`], and
//! `stratomicon-protocol` wire DTOs.

use std::fmt::{Display, Formatter, Result as FmtResult};

use stratomicon_library::{
    sanitize_single_line_label, truncate_utf8, NomUtcTimestamp, PathExclusionSet, Sha256,
};

use crate::sync::credential_status::CredentialStorageStatus;
use crate::sync::webdav_config::{WebDavSyncMode, DEFAULT_WEBDAV_SYNC_INTERVAL_SECONDS};

/// Maximum UTF-8 byte length retained in each base/local/remote conflict preview excerpt (`1 KiB`).
pub const MAX_CONFLICT_EXCERPT_BYTES: usize = 1_024;

/// Maximum sanitized UTF-8 byte length retained in [`SyncConflictReport::detail`].
pub const MAX_CONFLICT_DETAIL_BYTES: usize = 512;

/// Canonical prefix for deterministic synchronization conflict identifiers (`sc-<16-hex>`).
pub const SYNC_CONFLICT_ID_PREFIX: &str = "sc-";

/// Machine-readable classification of an unresolved synchronization conflict or safety gate.
#[derive(Clone, Copy, Debug, Eq, Hash, Ord, PartialEq, PartialOrd)]
pub enum ConflictKind {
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
    /// Local and remote files at the same path disagree on `<entity_id>` or `<entity_directive>` (`NOM-SYNC-010`).
    EntityMismatch,
    /// Expired or pruned tombstone collided with an offline surviving Top-Level Block (`NOM-SYNC-008` #4).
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

impl ConflictKind {
    /// Returns the canonical lowercase `snake_case` discriminator string.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::BinaryConflict => "binary_conflict",
            Self::BlockContentConflict => "block_content_conflict",
            Self::CorruptRemoteFile => "corrupt_remote_file",
            Self::DeletionConflict => "deletion_conflict",
            Self::DuplicateEntityId => "duplicate_entity_id",
            Self::EntityMismatch => "entity_mismatch",
            Self::ExpiredTombstone => "expired_tombstone",
            Self::FileEditDeleteConflict => "file_edit_delete_conflict",
            Self::PathConflict => "path_conflict",
            Self::PluginConflict => "plugin_conflict",
            Self::SyncGenerationRollback => "sync_generation_rollback",
        }
    }

    /// Parses a canonical lowercase `snake_case` discriminator string into [`ConflictKind`].
    #[must_use]
    pub fn from_str_name(raw: &str) -> Option<Self> {
        match raw {
            "binary_conflict" => Some(Self::BinaryConflict),
            "block_content_conflict" => Some(Self::BlockContentConflict),
            "corrupt_remote_file" => Some(Self::CorruptRemoteFile),
            "deletion_conflict" => Some(Self::DeletionConflict),
            "duplicate_entity_id" => Some(Self::DuplicateEntityId),
            "entity_mismatch" => Some(Self::EntityMismatch),
            "expired_tombstone" => Some(Self::ExpiredTombstone),
            "file_edit_delete_conflict" => Some(Self::FileEditDeleteConflict),
            "path_conflict" => Some(Self::PathConflict),
            "plugin_conflict" => Some(Self::PluginConflict),
            "sync_generation_rollback" => Some(Self::SyncGenerationRollback),
            _ => None,
        }
    }
}

impl Display for ConflictKind {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        formatter.write_str(self.as_str())
    }
}

/// Persistent, queryable conflict report describing one unresolved synchronization conflict.
///
/// Stored durably in `<vault_root>/.stratomicon/sync/conflicts.json` and serialized to
/// `stratomicon-protocol` DTOs for downstream conflict-resolution UI workflows.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SyncConflictReport {
    /// Optional bounded UTF-8 excerpt of the common ancestor baseline `B`.
    pub base_excerpt: Option<String>,
    /// Optional canonical `sha256:<64-lowercase-hex>` revision of baseline `B`.
    pub base_revision: Option<String>,
    /// Sorted ascending ASCII list of affected Top-Level `<block_id>`s when applicable.
    pub block_ids: Vec<String>,
    /// Optional conflict copy relative path created by `keep_both` strategies.
    pub conflict_copy_path: Option<String>,
    /// Deterministic conflict identifier (`sc-<16-lowercase-hex>`).
    pub conflict_id: String,
    /// UTC timestamp when the conflict was detected (`NOM-TYPE-001`).
    pub detected_at: NomUtcTimestamp,
    /// Sanitized Sentence-case explanation safe to display in UI and logs.
    pub detail: String,
    /// Optional stable 10-character Base62 `<entity_id>` of the affected `.nom` entity.
    pub entity_id: Option<String>,
    /// Identifier of the [`crate::SyncHandler`] or engine subsystem that reported this conflict.
    pub handler_id: String,
    /// Typed classification of this conflict.
    pub kind: ConflictKind,
    /// Optional bounded UTF-8 excerpt of the local revision `L`.
    pub local_excerpt: Option<String>,
    /// Optional local vault-relative path (differs from `remote_path` on path/ID conflicts).
    pub local_path: Option<String>,
    /// Optional canonical `sha256:<64-lowercase-hex>` revision of local `L`.
    pub local_revision: Option<String>,
    /// Primary normalized vault-relative path affected by this conflict.
    pub relative_path: String,
    /// Optional strong `ETag` observed on the remote object.
    pub remote_etag: Option<String>,
    /// Optional bounded UTF-8 excerpt of the remote revision `R`.
    pub remote_excerpt: Option<String>,
    /// Optional remote vault-relative path (differs from `local_path` on path/ID conflicts).
    pub remote_path: Option<String>,
    /// Optional canonical `sha256:<64-lowercase-hex>` revision of remote `R`.
    pub remote_revision: Option<String>,
}

/// Inputs used to construct a deterministic [`SyncConflictReport`] with bounded excerpts and hash ID.
#[derive(Clone, Debug)]
pub struct SyncConflictBuilder<'a> {
    /// Optional raw baseline bytes `B` for revision hashing and bounded UTF-8 excerpt extraction.
    pub base_bytes: Option<&'a [u8]>,
    /// Optional affected Top-Level `<block_id>`s (sorted and deduplicated automatically).
    pub block_ids: Vec<String>,
    /// Optional conflict copy path created for `keep_both`.
    pub conflict_copy_path: Option<String>,
    /// Explicit UTC timestamp when the conflict was observed.
    pub detected_at: NomUtcTimestamp,
    /// Concise Sentence-case explanation (sanitized and clamped automatically).
    pub detail: &'a str,
    /// Optional stable `.nom` `<entity_id>`.
    pub entity_id: Option<String>,
    /// Identifier of the reporting handler or subsystem.
    pub handler_id: &'a str,
    /// Typed conflict classification.
    pub kind: ConflictKind,
    /// Optional raw local bytes `L` for revision hashing and bounded UTF-8 excerpt extraction.
    pub local_bytes: Option<&'a [u8]>,
    /// Optional explicit local path when differing from `relative_path`.
    pub local_path: Option<String>,
    /// Primary normalized vault-relative path affected.
    pub relative_path: &'a str,
    /// Optional raw remote bytes `R` for revision hashing and bounded UTF-8 excerpt extraction.
    pub remote_bytes: Option<&'a [u8]>,
    /// Optional observed remote strong `ETag`.
    pub remote_etag: Option<String>,
    /// Optional explicit remote path when differing from `relative_path`.
    pub remote_path: Option<String>,
}

impl SyncConflictReport {
    /// Constructs a deterministic, bounded [`SyncConflictReport`] from `builder`.
    #[must_use]
    pub fn build(mut builder: SyncConflictBuilder<'_>) -> Self {
        builder.block_ids.sort_unstable();
        builder.block_ids.dedup();
        let base_revision = builder.base_bytes.map(revision_hex_from_bytes);
        let local_revision = builder.local_bytes.map(revision_hex_from_bytes);
        let remote_revision = builder.remote_bytes.map(revision_hex_from_bytes);
        let conflict_id = compute_conflict_id(
            &builder,
            local_revision.as_deref(),
            remote_revision.as_deref(),
        );
        Self {
            base_excerpt: builder.base_bytes.and_then(bounded_utf8_excerpt),
            base_revision,
            block_ids: builder.block_ids,
            conflict_copy_path: builder.conflict_copy_path,
            conflict_id,
            detected_at: builder.detected_at,
            detail: sanitize_single_line_label(builder.detail, MAX_CONFLICT_DETAIL_BYTES),
            entity_id: builder.entity_id,
            handler_id: sanitize_single_line_label(builder.handler_id, 64),
            kind: builder.kind,
            local_excerpt: builder.local_bytes.and_then(bounded_utf8_excerpt),
            local_path: builder.local_path,
            local_revision,
            relative_path: builder.relative_path.to_owned(),
            remote_etag: builder.remote_etag,
            remote_excerpt: builder.remote_bytes.and_then(bounded_utf8_excerpt),
            remote_path: builder.remote_path,
            remote_revision,
        }
    }

    /// Returns `true` when any path referenced by this conflict matches active vault `exclusions`.
    #[must_use]
    pub(crate) fn matches_exclusions(&self, exclusions: &PathExclusionSet) -> bool {
        if exclusions.is_empty() {
            return false;
        }
        exclusions.is_file_excluded(&self.relative_path)
            || self
                .local_path
                .as_deref()
                .is_some_and(|path| exclusions.is_file_excluded(path))
            || self
                .remote_path
                .as_deref()
                .is_some_and(|path| exclusions.is_file_excluded(path))
            || self
                .conflict_copy_path
                .as_deref()
                .is_some_and(|path| exclusions.is_file_excluded(path))
    }
}

/// Summary status snapshot of a vault's local synchronization and `WebDAV` runtime state.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SyncStatusSnapshot {
    /// Number of files currently tracked in the local baseline store.
    pub baseline_entry_count: usize,
    /// True when a non-empty `WebDAV` endpoint URL is configured for the active vault.
    pub configured: bool,
    /// Non-secret backend and fallback status for stored `WebDAV` credentials.
    pub credential_storage: CredentialStorageStatus,
    /// True when `WebDAV` synchronization is enabled for the active vault.
    pub enabled: bool,
    /// True when credentials are available in the active credential provider or environment.
    pub has_credentials: bool,
    /// Sanitized diagnostic message from the most recent failed sync cycle, if any.
    pub last_error: Option<String>,
    /// Highest observed monotonic remote sync generation watermark.
    pub last_sync_generation: u64,
    /// UTC timestamp of the most recently completed synchronization cycle, when available.
    pub last_synced_at: Option<NomUtcTimestamp>,
    /// True while a synchronization cycle is actively running for the open vault.
    pub sync_in_progress: bool,
    /// Configured periodic synchronization interval in seconds (`30..=86400`).
    pub sync_interval_seconds: u64,
    /// Configured synchronization trigger mode (`manual` or `interval`).
    pub sync_mode: WebDavSyncMode,
    /// Number of unresolved conflicts currently persisted in the local conflict store.
    pub unresolved_conflict_count: usize,
}

impl Default for SyncStatusSnapshot {
    fn default() -> Self {
        Self {
            baseline_entry_count: 0,
            configured: false,
            credential_storage: CredentialStorageStatus::default(),
            enabled: false,
            has_credentials: false,
            last_error: None,
            last_sync_generation: 0,
            last_synced_at: None,
            sync_in_progress: false,
            sync_interval_seconds: DEFAULT_WEBDAV_SYNC_INTERVAL_SECONDS,
            sync_mode: WebDavSyncMode::Manual,
            unresolved_conflict_count: 0,
        }
    }
}

/// Extracts a bounded UTF-8 preview excerpt from raw bytes, returning `None` for non-UTF-8 binaries.
#[must_use]
pub(crate) fn bounded_utf8_excerpt(bytes: &[u8]) -> Option<String> {
    let text = std::str::from_utf8(bytes).ok()?;
    let trimmed = truncate_utf8(text, MAX_CONFLICT_EXCERPT_BYTES);
    Some(trimmed.to_owned())
}

/// Computes a deterministic `sc-<16-hex>` conflict identifier with length-delimited domain framing.
fn compute_conflict_id(
    builder: &SyncConflictBuilder<'_>,
    local_revision: Option<&str>,
    remote_revision: Option<&str>,
) -> String {
    let mut hasher = Sha256::new();
    hash_field(&mut hasher, b"sync-conflict-v1");
    hash_field(&mut hasher, builder.kind.as_str().as_bytes());
    hash_field(&mut hasher, builder.relative_path.as_bytes());
    hash_field(
        &mut hasher,
        builder.entity_id.as_deref().unwrap_or("").as_bytes(),
    );
    for block_id in &builder.block_ids {
        hash_field(&mut hasher, block_id.as_bytes());
    }
    hash_field(&mut hasher, b"\0paths\0");
    hash_field(
        &mut hasher,
        builder.local_path.as_deref().unwrap_or("").as_bytes(),
    );
    hash_field(
        &mut hasher,
        builder.remote_path.as_deref().unwrap_or("").as_bytes(),
    );
    hash_field(&mut hasher, local_revision.unwrap_or("").as_bytes());
    hash_field(&mut hasher, remote_revision.unwrap_or("").as_bytes());
    let hex = hasher.finalize_hex();
    let short = hex.get(..16).unwrap_or(hex.as_str());
    format!("{SYNC_CONFLICT_ID_PREFIX}{short}")
}

/// Feeds one length-prefixed field into `hasher` to prevent boundary concatenation collisions.
fn hash_field(hasher: &mut Sha256, bytes: &[u8]) {
    let length = u64::try_from(bytes.len()).unwrap_or(u64::MAX);
    hasher.update(&length.to_be_bytes());
    hasher.update(bytes);
}

/// Computes canonical `sha256:<64-lowercase-hex>` revision string for raw bytes.
fn revision_hex_from_bytes(bytes: &[u8]) -> String {
    format!("sha256:{}", stratomicon_library::sha256_hex(bytes))
}
