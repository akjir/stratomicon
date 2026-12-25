// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Explicit `SQLite` index consistency state machine types shared across `stratomicon-core`.
//!
//! Kept as a dependency-free leaf module so `nom`, `events`, `storage`, `mutation`, `services`,
//! and `api` can reference [`IndexHealthStatus`] and [`IndexHealthSnapshot`] without introducing
//! circular module dependencies.

use std::fmt::{Display, Formatter, Result as FmtResult};

/// Filename of the durable local recovery ledger stored inside `<vault_root>/.stratomicon/`.
pub const INDEX_RECOVERY_LEDGER_FILE_NAME: &str = "index-recovery.json";

/// Maximum permitted byte size of `index-recovery.json` when reading from disk (256 KiB).
pub const MAX_RECOVERY_LEDGER_BYTES: usize = 256 * 1024;

/// Maximum permitted total path and folder-prefix entries stored in `index-recovery.json`.
pub const MAX_RECOVERY_LEDGER_ENTRIES: usize = 4_096;

/// Explicit consistency status of the disposable local `SQLite` index relative to canonical `.nom` files.
#[derive(Clone, Copy, Debug, Default, Eq, Hash, Ord, PartialEq, PartialOrd)]
pub enum IndexHealthStatus {
    /// `SQLite` index matches the `.nom` files on disk with no pending recovery entries.
    #[default]
    Current,
    /// `SQLite` index cannot be reliably queried or updated; canonical `.nom` files remain intact.
    Degraded,
    /// One or more committed disk changes must still be synchronized into `SQLite`.
    Dirty,
    /// A full `SQLite` index rebuild from canonical `.nom` files on disk is currently running.
    Rebuilding,
}

impl IndexHealthStatus {
    /// Returns the canonical lowercase wire identifier for this status.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Current => "current",
            Self::Degraded => "degraded",
            Self::Dirty => "dirty",
            Self::Rebuilding => "rebuilding",
        }
    }

    /// Parses a lowercase wire identifier into [`IndexHealthStatus`].
    #[must_use]
    pub fn from_str_name(value: &str) -> Option<Self> {
        match value {
            "current" => Some(Self::Current),
            "degraded" => Some(Self::Degraded),
            "dirty" => Some(Self::Dirty),
            "rebuilding" => Some(Self::Rebuilding),
            _ => None,
        }
    }
}

impl Display for IndexHealthStatus {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        formatter.write_str(self.as_str())
    }
}

/// Detailed observable consistency report for the active vault's disposable `SQLite` index.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct IndexHealthSnapshot {
    /// Sorted unique vault-relative file paths awaiting single-file `SQLite` synchronization.
    pub dirty_paths: Vec<String>,
    /// Sorted unique vault-relative folder prefixes awaiting subtree `SQLite` reconciliation.
    pub dirty_prefixes: Vec<String>,
    /// True when targeted single-file repair is insufficient and a full rebuild is required.
    pub full_rebuild_required: bool,
    /// Sanitized diagnostic message describing the most recent index failure (`None` when `Current`).
    pub last_error: Option<String>,
    /// True when the index requires targeted repair or a full rebuild to reach [`IndexHealthStatus::Current`].
    pub recovery_required: bool,
    /// Monotonic counter incremented on every observable index health state change.
    pub revision: u64,
    /// Current `SQLite` index consistency state.
    pub status: IndexHealthStatus,
}

impl IndexHealthSnapshot {
    /// Returns a clean initial snapshot in [`IndexHealthStatus::Current`].
    #[must_use]
    pub fn current() -> Self {
        Self::default()
    }
}

/// Classification of the recovery action performed by [`crate::CoreApi::repair_index`].
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub enum IndexRepairAction {
    /// Executed a full atomic staging rebuild of `SQLite` from canonical `.nom` files on disk.
    FullRebuild,
    /// Index was already [`IndexHealthStatus::Current`] and required no recovery work.
    None,
    /// Repaired only the pending dirty file paths and folder prefixes without rebuilding the full vault.
    SingleFileRepair,
}

impl IndexRepairAction {
    /// Returns the canonical lowercase `snake_case` wire identifier for this action.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::FullRebuild => "full_rebuild",
            Self::None => "none",
            Self::SingleFileRepair => "single_file_repair",
        }
    }
}

impl Display for IndexRepairAction {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        formatter.write_str(self.as_str())
    }
}

/// Affected vault path or folder-subtree scope tracked across the Stage 3 to Stage 4 commit bracket.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub(crate) enum DirtyLedgerScope {
    /// One vault-relative folder subtree (for example `delete_folder`).
    FolderPrefix(String),
    /// Two vault-relative folder subtrees (source and destination of `rename_folder` or `move_folder`).
    FolderPrefixes(String, String),
    /// Mutation does not modify any `.nom` index entry.
    #[default]
    None,
    /// Two vault-relative `.nom` file paths (source and destination of `move_entity` or `move_vault_file`).
    PairPaths(String, String),
    /// Single vault-relative `.nom` file path.
    SinglePath(String),
}

impl DirtyLedgerScope {
    /// Returns true when this scope carries no indexed `.nom` file path or folder prefix.
    #[must_use]
    pub(crate) const fn is_empty(&self) -> bool {
        matches!(self, Self::None)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn index_health_status_and_action_wire_tokens_round_trip() {
        let statuses = [
            (IndexHealthStatus::Current, "current"),
            (IndexHealthStatus::Degraded, "degraded"),
            (IndexHealthStatus::Dirty, "dirty"),
            (IndexHealthStatus::Rebuilding, "rebuilding"),
        ];
        for (status, token) in statuses {
            assert_eq!(status.as_str(), token);
            assert_eq!(status.to_string(), token);
            assert_eq!(IndexHealthStatus::from_str_name(token), Some(status));
        }
        assert_eq!(IndexHealthStatus::from_str_name("unknown"), None);
        assert_eq!(IndexHealthStatus::default(), IndexHealthStatus::Current);

        assert_eq!(IndexRepairAction::FullRebuild.as_str(), "full_rebuild");
        assert_eq!(IndexRepairAction::None.as_str(), "none");
        assert_eq!(
            IndexRepairAction::SingleFileRepair.as_str(),
            "single_file_repair"
        );
        assert_eq!(
            IndexRepairAction::SingleFileRepair.to_string(),
            "single_file_repair"
        );

        let clean = IndexHealthSnapshot::current();
        assert_eq!(clean.status, IndexHealthStatus::Current);
        assert!(!clean.recovery_required);
        assert!(!clean.full_rebuild_required);
        assert_eq!(clean.dirty_paths, Vec::<String>::new());
        assert_eq!(clean.dirty_prefixes, Vec::<String>::new());
        assert!(clean.last_error.is_none());
        assert_eq!(clean.revision, 0);
        assert!(DirtyLedgerScope::None.is_empty());
        assert!(!DirtyLedgerScope::SinglePath("a.nom".to_owned()).is_empty());
    }
}
