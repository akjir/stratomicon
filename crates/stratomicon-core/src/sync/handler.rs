// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Byte-based format-agnostic [`SyncHandler`] contract decoupling [`crate::SyncEngine`] from
//! concrete file formats (`.nom`, opaque binaries, and third-party plugin formats such as `.tdf`).

use std::collections::BTreeMap;

use stratomicon_library::NomUtcTimestamp;

use crate::revision::Revision;
use crate::sync::conflict::SyncConflictReport;
use crate::sync::error::SyncError;

/// Controls tombstone expiry pruning behavior during format reconciliation.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum CleanupMode {
    /// Preserve all tombstones without save-time expiry pruning (diagnostic inspection mode).
    PreserveAll,
    /// Prune expired tombstones per `NOM-SYNC-008` using `retention_days` (production default).
    #[default]
    PruneExpired,
}

/// Explicit user decision supplied to resolve one `NOM-SYNC-011` `DeletionConflict` `<block_id>`.
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub enum DeletionResolution {
    /// Confirm block deletion with `deleted_at = max(now_utc, live.modified + 1s, tombstone + 1s)`.
    Delete,
    /// Retain the live Top-Level Block with `modified = max(now_utc, live.modified + 1s, tombstone + 1s)`.
    Keep,
}

impl DeletionResolution {
    /// Returns the canonical lowercase string name (`"delete"` or `"keep"`).
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Delete => "delete",
            Self::Keep => "keep",
        }
    }

    /// Parses `"delete"` or `"keep"` into [`DeletionResolution`].
    #[must_use]
    pub fn from_str_name(raw: &str) -> Option<Self> {
        match raw {
            "delete" => Some(Self::Delete),
            "keep" => Some(Self::Keep),
            _ => None,
        }
    }
}

/// Secondary vault file produced alongside a primary merged result (for example a `keep_both`
/// binary conflict copy written through `MutationCoordinator`).
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ExtraLocalFileWrite {
    /// Exact raw bytes to persist at `relative_path`.
    pub bytes: Vec<u8>,
    /// Normalized vault-relative path for the secondary file.
    pub relative_path: String,
}

/// Format-neutral metadata extracted from a reconciled payload for baseline advancement and audit.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AcknowledgedMeta {
    /// Optional stable `<entity_id>` extracted from reconciled `.nom` content.
    pub entity_id: Option<String>,
    /// Optional Entity `<modified_utc>` extracted from reconciled `.nom` content.
    pub entity_modified: Option<NomUtcTimestamp>,
    /// Sorted Top-Level `<block_id>`s whose expired tombstones were pruned during reconciliation.
    pub expired_tombstones_pruned: Vec<String>,
    /// Optional secondary file (such as a `keep_both` conflict copy) to persist and sync.
    pub extra_local_write: Option<ExtraLocalFileWrite>,
    /// Highest observed Top-Level Block or Entity UTC timestamp in the reconciled payload.
    pub max_block_modified: Option<NomUtcTimestamp>,
    /// Sorted Top-Level `<block_id>`s surviving as newly added after tombstone expiry (`NOM-SYNC-008` #4).
    pub resurrected_block_ids: Vec<String>,
    /// Canonical `sha256:<64-lowercase-hex>` digest of the reconciled primary bytes.
    pub source_digest: Revision,
}

impl AcknowledgedMeta {
    /// Builds minimal metadata carrying only the canonical SHA-256 digest of `bytes`.
    #[must_use]
    pub fn from_bytes(bytes: &[u8]) -> Self {
        Self {
            entity_id: None,
            entity_modified: None,
            expired_tombstones_pruned: Vec::new(),
            extra_local_write: None,
            max_block_modified: None,
            resurrected_block_ids: Vec::new(),
            source_digest: Revision::from_bytes(bytes),
        }
    }
}

/// Byte-based 3-way reconciliation input supplied to [`SyncHandler::reconcile`].
#[derive(Clone, Copy, Debug)]
pub struct ReconcileInput<'a> {
    /// Common ancestor baseline bytes `B`, when previously synchronized.
    pub baseline: Option<&'a [u8]>,
    /// Explicit per-block `NOM-SYNC-011` `DeletionConflict` resolutions (`block_id -> Keep | Delete`).
    pub deletion_resolutions: &'a BTreeMap<String, DeletionResolution>,
    /// Exact local vault file bytes `L`.
    pub local: &'a [u8],
    /// Tombstone cleanup behavior (`PruneExpired` or `PreserveAll`).
    pub mode: CleanupMode,
    /// Explicit UTC instant in exact signed UTC seconds since `1970-01-01T00:00:00Z` (`NOM-SYNC-004`).
    pub now_utc: i64,
    /// Normalized vault-relative path of the file being reconciled.
    pub relative_path: &'a str,
    /// Exact remote object bytes `R`.
    pub remote: &'a [u8],
    /// Tombstone retention window in days (`1..=3650`, default `30`, `NOM-SYNC-007`).
    pub retention_days: i64,
}

/// Deterministic outcome returned by [`SyncHandler::reconcile`].
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum ReconcileResult {
    /// Unresolved conflict withholding overwrite; persisted to the local conflict store.
    Conflict(Box<SyncConflictReport>),
    /// Deterministically reconciled bytes ready for local OCC commit and CAS remote publish.
    Merged {
        /// Extracted metadata used to advance the local baseline store.
        acknowledged_meta: AcknowledgedMeta,
        /// Canonical reconciled raw bytes for the primary target path.
        bytes: Vec<u8>,
    },
}

/// Format-agnostic byte-based reconciliation contract implemented by built-in and plugin handlers.
///
/// Built-in implementations include [`crate::NomSyncHandler`] (`NOM Sync 1.0.0`),
/// [`crate::BinaryAtomicHandler`] (opaque binary/attachment files), and
/// [`crate::PluginSyncHandlerAdapter`] (delegating custom formats such as `.tdf` to plugins).
pub trait SyncHandler: Send + Sync {
    /// Stable lowercase identifier of this handler (for example `"nom-sync-1.0.0"` or `"binary-atomic"`).
    fn id(&self) -> &str;

    /// Deterministically reconciles `local` and `remote` bytes against optional `baseline`.
    ///
    /// # Errors
    ///
    /// Returns [`SyncError`] on invalid parameters, corrupt local inputs, or handler failure.
    fn reconcile(&self, input: ReconcileInput<'_>) -> Result<ReconcileResult, SyncError>;
}
