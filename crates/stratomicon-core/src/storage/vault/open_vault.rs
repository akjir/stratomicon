// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Active open-vault handle ([`OpenVault`]) pairing [`FileStore`] and [`IndexService`], plus
//! the high-level [`VaultSnapshot`] response model.

use stratomicon_plugin::ActiveCoreVaultSeed;
use stratomicon_ruleset::CompiledRegistry;

use crate::error::CoreError;
use crate::nom::{EntitySummary, IndexStats};
use crate::storage::files::{FileStore, VaultFileEntry};
use crate::storage::index::IndexService;

/// High-level vault snapshot returned after opening or switching a vault.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VaultSnapshot {
    /// Indexed summaries for all Layer-1-valid `.nom` entities in the vault.
    pub entities: Vec<EntitySummary>,
    /// Sorted list of all non-hidden regular files in the vault (`.nom` and non-`.nom`).
    pub files: Vec<VaultFileEntry>,
    /// Sorted normalized relative paths of all non-hidden folders in the vault.
    pub folders: Vec<String>,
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
    files: FileStore,
    index: IndexService,
}

impl OpenVault {
    /// Opens the vault root via [`FileStore`], seeds optional starter `.nom` files when empty,
    /// and synchronizes the disposable `SQLite` cache via [`IndexService`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when path validation, directory setup, seeding, or indexing fails.
    pub(crate) fn open(
        raw_vault_path: &str,
        core_seeds: &[ActiveCoreVaultSeed],
        registry: &CompiledRegistry,
    ) -> Result<Self, CoreError> {
        let files = FileStore::open(raw_vault_path, core_seeds)?;
        let index = IndexService::open_and_sync(files.root_directory(), registry)?;
        Ok(Self { files, index })
    }

    /// Borrows the encapsulated [`FileStore`] for physical vault operations.
    #[must_use]
    pub(crate) const fn files(&self) -> &FileStore {
        &self.files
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

    /// Returns disjoint references to `(&FileStore, &mut IndexService)` for [`crate::mutation::MutationCoordinator`].
    #[must_use]
    pub(crate) fn parts_mut(&mut self) -> (&FileStore, &mut IndexService) {
        (&self.files, &mut self.index)
    }
}
