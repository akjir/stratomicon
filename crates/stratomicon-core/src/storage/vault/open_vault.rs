// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Active open-vault handle ([`OpenVault`]) pairing [`FileStore`] and [`IndexService`], plus
//! the high-level [`VaultSnapshot`] response model.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use stratomicon_library::PathExclusionSet;
use stratomicon_plugin::ActiveCoreVaultSeed;
use stratomicon_ruleset::CompiledRegistry;

use crate::error::CoreError;
use crate::history::HistoryStore;
use crate::index_health::IndexHealthSnapshot;
use crate::logging::DeferredLogQueue;
use crate::nom::{EntitySummary, IndexStats};
use crate::storage::files::{FileStore, VaultFileEntry};
use crate::storage::index::{IndexService, StartupRecoveryOutcome};
use crate::storage::layout::StorageLayout;
use crate::sync::store::SyncLocalStore;

/// Location strategy for per-vault device-local runtime state (`db/`, `history/`, `sync/`, `state/`).
pub(crate) enum VaultRuntimeStateTarget {
    /// Fixed per-vault directory `<local_app_data>/vaults/<vault_id>` (never falls back into vault).
    FixedDir(PathBuf),
    /// Standalone device-local root `<local_app_data>`, keyed deterministically by canonical vault root.
    LocalDataRoot(PathBuf),
}

/// High-level vault snapshot returned after opening or switching a vault.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VaultSnapshot {
    /// Indexed summaries for all Layer-1-valid `.nom` entities in the vault.
    pub entities: Vec<EntitySummary>,
    /// Sorted list of all non-hidden regular files in the vault (`.nom` and non-`.nom`).
    pub files: Vec<VaultFileEntry>,
    /// Sorted normalized relative paths of all non-hidden folders in the vault.
    pub folders: Vec<String>,
    /// Current `SQLite` index consistency status and pending recovery report.
    pub index_health: IndexHealthSnapshot,
    /// Aggregate `SQLite` index statistics.
    pub stats: IndexStats,
    /// Normalized local vault directory path.
    pub vault_path: String,
}

/// Active open-vault storage handle pairing physical [`FileStore`] access with [`IndexService`].
///
/// Exposes disjoint borrows of `files` and `index` so `QueryService`, `DocumentService`,
/// `MutationCoordinator`, and `VaultSession` operate without interior locking or circular imports.
pub(crate) struct OpenVault {
    db_dir: PathBuf,
    files: Arc<FileStore>,
    history: HistoryStore,
    index: IndexService,
    runtime_state_dir: PathBuf,
    sync_store: SyncLocalStore,
}

impl OpenVault {
    /// Opens the vault root via [`FileStore`], seeds optional starter `.nom` files when empty,
    /// and initializes the disposable `SQLite` cache with automatic crash recovery under an
    /// isolated test local-data root outside the vault.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when path validation, directory setup, or seeding fails. `SQLite`
    /// index failures are recovered automatically or reported through [`StartupRecoveryOutcome`].
    #[cfg(test)]
    pub(crate) fn open(
        raw_vault_path: &str,
        core_seeds: &[ActiveCoreVaultSeed],
        registry: &CompiledRegistry,
    ) -> Result<(Self, StartupRecoveryOutcome), CoreError> {
        let local_root = std::env::temp_dir().join(format!(
            "stratomicon-open-vault-test-{}",
            std::process::id()
        ));
        Self::open_with_exclusions(
            raw_vault_path,
            VaultRuntimeStateTarget::LocalDataRoot(local_root),
            core_seeds,
            registry,
            Arc::new(PathExclusionSet::empty()),
            None,
        )
    }

    /// Opens the vault root via [`FileStore`] with compiled vault-level path exclusions, seeds
    /// optional starter `.nom` files when empty, and initializes the disposable `SQLite` cache
    /// (`db/`), local history store (`history/`), and sync store (`sync/`) strictly under
    /// `runtime_state_target` (`LOCAL_APP_DATA/vaults/<vault_id>/`), never inside `<vault>/.stratomicon`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when path validation, directory setup, or seeding fails. `SQLite`
    /// index failures are recovered automatically or reported through [`StartupRecoveryOutcome`].
    pub(crate) fn open_with_exclusions(
        raw_vault_path: &str,
        runtime_state_target: VaultRuntimeStateTarget,
        core_seeds: &[ActiveCoreVaultSeed],
        registry: &CompiledRegistry,
        exclusions: Arc<PathExclusionSet>,
        log_queue: Option<&DeferredLogQueue>,
    ) -> Result<(Self, StartupRecoveryOutcome), CoreError> {
        let files = Arc::new(
            FileStore::open_with_exclusions(raw_vault_path, core_seeds, Arc::clone(&exclusions))?
                .with_log_queue(log_queue.cloned()),
        );
        let runtime_state_dir = match runtime_state_target {
            VaultRuntimeStateTarget::FixedDir(dir) => dir,
            VaultRuntimeStateTarget::LocalDataRoot(local_root) => {
                let key = StorageLayout::deterministic_vault_path_key(files.canonical_root());
                StorageLayout::vault_app_data_dir_under(&local_root, &key)
            }
        };
        let db_dir = StorageLayout::vault_db_dir_under(&runtime_state_dir);
        let history = HistoryStore::new(&runtime_state_dir).with_log_queue(log_queue.cloned());
        let sync_store = SyncLocalStore::new(&runtime_state_dir);
        let (index, recovery) = IndexService::open_with_recovery_and_exclusions(
            files.root_directory(),
            &db_dir,
            registry,
            exclusions,
            log_queue,
        );
        Ok((
            Self {
                db_dir,
                files,
                history,
                index,
                runtime_state_dir,
                sync_store,
            },
            recovery,
        ))
    }

    /// Returns the device-local `db/` directory hosting `index.sqlite3` and `index-recovery.json`.
    #[must_use]
    pub(crate) fn db_dir(&self) -> &Path {
        self.db_dir.as_path()
    }

    /// Replaces the compiled vault-level path exclusion matcher on both [`FileStore`] and
    /// [`IndexService`], returning `true` only when the exclusion fingerprint changed.
    pub(crate) fn update_exclusions(&mut self, exclusions: Arc<PathExclusionSet>) -> bool {
        if self.files.exclusions().fingerprint() == exclusions.fingerprint() {
            return false;
        }
        self.files = Arc::new(self.files.with_exclusions(Arc::clone(&exclusions)));
        self.index.set_exclusions(exclusions);
        true
    }

    /// Borrows the encapsulated [`FileStore`] for physical vault operations.
    #[must_use]
    pub(crate) fn files(&self) -> &FileStore {
        self.files.as_ref()
    }

    /// Clones a shared immutable [`Arc<FileStore>`] for parallel read-only vault operations.
    #[must_use]
    pub(crate) fn files_arc(&self) -> Arc<FileStore> {
        Arc::clone(&self.files)
    }

    /// Borrows the encapsulated [`HistoryStore`] for read-only history queries.
    #[must_use]
    pub(crate) const fn history(&self) -> &HistoryStore {
        &self.history
    }

    /// Mutably borrows the encapsulated [`HistoryStore`] for snapshot capture or purge mutations.
    #[must_use]
    pub(crate) fn history_mut(&mut self) -> &mut HistoryStore {
        &mut self.history
    }

    /// Borrows the encapsulated [`IndexService`] for read-only `SQLite` queries.
    #[must_use]
    pub(crate) const fn index(&self) -> &IndexService {
        &self.index
    }

    /// Mutably borrows the encapsulated [`IndexService`] for index updates or maintenance.
    #[must_use]
    pub(crate) fn index_mut(&mut self) -> &mut IndexService {
        &mut self.index
    }

    /// Returns disjoint references to `(&FileStore, &mut IndexService, &mut HistoryStore)` for [`crate::mutation::MutationCoordinator`].
    #[must_use]
    pub(crate) fn parts_mut(&mut self) -> (&FileStore, &mut IndexService, &mut HistoryStore) {
        (self.files.as_ref(), &mut self.index, &mut self.history)
    }

    /// Returns the device-local runtime state directory backing `SQLite`, history, and sync stores.
    #[must_use]
    pub(crate) fn runtime_state_dir(&self) -> &Path {
        self.runtime_state_dir.as_path()
    }

    /// Borrows the encapsulated per-vault [`SyncLocalStore`] under `<runtime_state_dir>/sync/`.
    #[must_use]
    pub(crate) const fn sync_store(&self) -> &SyncLocalStore {
        &self.sync_store
    }
}
