// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Active open-vault handle ([`OpenVault`]) pairing [`FileStore`] and [`IndexService`], plus
//! the high-level [`VaultSnapshot`] response model.

use std::sync::Arc;

use stratomicon_library::PathExclusionSet;
use stratomicon_plugin::ActiveCoreVaultSeed;
use stratomicon_ruleset::CompiledRegistry;

use crate::error::CoreError;
use crate::history::HistoryStore;
use crate::index_health::IndexHealthSnapshot;
use crate::nom::{EntitySummary, IndexStats};
use crate::storage::files::{FileStore, VaultFileEntry};
use crate::storage::index::{IndexService, StartupRecoveryOutcome};
use crate::sync::store::SyncLocalStore;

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
    files: Arc<FileStore>,
    history: HistoryStore,
    index: IndexService,
    sync_store: SyncLocalStore,
}

impl OpenVault {
    /// Opens the vault root via [`FileStore`], seeds optional starter `.nom` files when empty,
    /// and initializes the disposable `SQLite` cache with automatic crash recovery.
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
        Self::open_with_exclusions(
            raw_vault_path,
            core_seeds,
            registry,
            Arc::new(PathExclusionSet::empty()),
        )
    }

    /// Opens the vault root via [`FileStore`] with compiled vault-level path exclusions, seeds
    /// optional starter `.nom` files when empty, and initializes the disposable `SQLite` cache
    /// with automatic crash recovery.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when path validation, directory setup, or seeding fails. `SQLite`
    /// index failures are recovered automatically or reported through [`StartupRecoveryOutcome`].
    pub(crate) fn open_with_exclusions(
        raw_vault_path: &str,
        core_seeds: &[ActiveCoreVaultSeed],
        registry: &CompiledRegistry,
        exclusions: Arc<PathExclusionSet>,
    ) -> Result<(Self, StartupRecoveryOutcome), CoreError> {
        let files = Arc::new(FileStore::open_with_exclusions(
            raw_vault_path,
            core_seeds,
            Arc::clone(&exclusions),
        )?);
        let history = HistoryStore::new(files.root_directory());
        let sync_store = SyncLocalStore::new(files.root_directory());
        let (index, recovery) = IndexService::open_with_recovery_and_exclusions(
            files.root_directory(),
            registry,
            exclusions,
        );
        Ok((
            Self {
                files,
                history,
                index,
                sync_store,
            },
            recovery,
        ))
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

    /// Borrows the encapsulated vault-local [`SyncLocalStore`] under `.stratomicon/sync/`.
    #[must_use]
    pub(crate) const fn sync_store(&self) -> &SyncLocalStore {
        &self.sync_store
    }
}
