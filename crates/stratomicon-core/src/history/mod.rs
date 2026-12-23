// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Local device-only document version history (`<vault_root>/.stratomicon/history/`).
//!
//! # Storage Isolation Boundary
//!
//! Local version history is strictly separated from canonical `.nom` files, the disposable
//! `SQLite` index, and `WebDAV` synchronization (`NOM Sync 1.0.0`):
//! - Snapshots live exclusively under `<vault_root>/.stratomicon/history/` as a bounded
//!   `manifest.json` index paired with content-addressed `blobs/<sha256-hex>.blob` files.
//! - Vault scans (`list_vault_files`, `list_folders`), `SQLite` index rebuilds, and `.nom`
//!   serializers never read or include `.stratomicon/history/`.
//! - No Git repository or external tool is required.

mod store;
mod types;

pub(crate) use self::store::{HistoryCaptureInput, HistoryStore};
pub(crate) use self::types::is_valid_history_exclusion_pattern;
pub use self::types::{
    is_history_path_excluded, HistoryDocumentTarget, HistoryEntryMeta, HistoryListRequest,
    HistoryListResult, HistoryOrigin, HistoryPurgeResult, HistoryRestoreRequest,
    HistoryRestoreResult, HistoryRetentionPolicy, HistorySnapshot, DEFAULT_HISTORY_LIST_LIMIT,
    DEFAULT_HISTORY_MAX_AGE_DAYS, DEFAULT_HISTORY_MAX_ENTRIES_PER_DOCUMENT,
    DEFAULT_HISTORY_MAX_TOTAL_BYTES, HISTORY_MANIFEST_SCHEMA_VERSION, MAX_HISTORY_AGE_DAYS,
    MAX_HISTORY_ENTRIES_PER_DOCUMENT, MAX_HISTORY_ENTRY_ID_BYTES, MAX_HISTORY_LIST_LIMIT,
    MAX_HISTORY_MANIFEST_BYTES, MAX_HISTORY_SNAPSHOT_BYTES, MAX_HISTORY_TOTAL_BYTES,
    MIN_HISTORY_AGE_DAYS, MIN_HISTORY_ENTRIES_PER_DOCUMENT, MIN_HISTORY_TOTAL_BYTES,
};
