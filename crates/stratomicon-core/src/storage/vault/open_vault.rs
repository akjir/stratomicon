// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Active open-vault handle ([`OpenVault`]) pairing [`FileStore`] and [`IndexService`], plus
//! the high-level [`VaultSnapshot`] response model.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use stratomicon_library::{PathExclusionSet, Sha256};
use stratomicon_plugin::ActiveCoreVaultSeed;
use stratomicon_ruleset::CompiledRegistry;

use crate::error::CoreError;
use crate::history::HistoryStore;
use crate::index_health::IndexHealthSnapshot;
use crate::nom::{EntitySummary, IndexStats};
use crate::runtime::INTERNAL_METADATA_DIRECTORY;
use crate::storage::files::{FileStore, VaultFileEntry};
use crate::storage::index::{IndexService, StartupRecoveryOutcome};
use crate::sync::store::SyncLocalStore;

/// Prefix for deterministic per-vault state directory names when no persisted vault registry exists.
const PATH_STATE_KEY_PREFIX: &str = "path-";

/// Subdirectory under `<app_local_data_dir>` storing per-vault device-local state directories.
const VAULTS_LOCAL_SUBDIRECTORY: &str = "vaults";

/// Location strategy for per-vault device-local runtime state (`index.sqlite3`,
/// `index-recovery.json`, `history/`, `sync/`).
pub(crate) enum VaultRuntimeStateTarget {
    /// Fixed per-vault directory `<config_parent>/vaults/<vault_id>` (never falls back into vault).
    FixedDir(PathBuf),
    /// Standalone device-local root `<local_data_dir>`, keyed deterministically by canonical vault root.
    LocalDataRoot(PathBuf),
    /// Fallback `<vault_root>/.stratomicon` for unconfigured in-memory library/test sessions only.
    VaultInternal,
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
    files: Arc<FileStore>,
    history: HistoryStore,
    index: IndexService,
    runtime_state_dir: PathBuf,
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
            VaultRuntimeStateTarget::VaultInternal,
            core_seeds,
            registry,
            Arc::new(PathExclusionSet::empty()),
        )
    }

    /// Opens the vault root via [`FileStore`] with compiled vault-level path exclusions, seeds
    /// optional starter `.nom` files when empty, and initializes the disposable `SQLite` cache,
    /// local history store, and sync store under `runtime_state_target` (normally
    /// `<app_local_data_dir>/vaults/<vault_id>/`).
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
    ) -> Result<(Self, StartupRecoveryOutcome), CoreError> {
        let files = Arc::new(FileStore::open_with_exclusions(
            raw_vault_path,
            core_seeds,
            Arc::clone(&exclusions),
        )?);
        let runtime_state_dir = match runtime_state_target {
            VaultRuntimeStateTarget::FixedDir(dir) => dir,
            VaultRuntimeStateTarget::LocalDataRoot(local_root) => local_root
                .join(VAULTS_LOCAL_SUBDIRECTORY)
                .join(deterministic_vault_path_state_key(files.canonical_root())),
            VaultRuntimeStateTarget::VaultInternal => {
                files.root_directory().join(INTERNAL_METADATA_DIRECTORY)
            }
        };
        let history = HistoryStore::new(&runtime_state_dir);
        let sync_store = SyncLocalStore::new(&runtime_state_dir);
        let (index, recovery) = IndexService::open_with_recovery_and_exclusions(
            files.root_directory(),
            &runtime_state_dir,
            registry,
            exclusions,
        );
        Ok((
            Self {
                files,
                history,
                index,
                runtime_state_dir,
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

/// Computes a deterministic `path-<16-hex>` state directory name from a verified canonical vault root.
fn deterministic_vault_path_state_key(canonical_root: &Path) -> String {
    let mut normalized = canonical_root.to_string_lossy().replace('\\', "/");
    if cfg!(windows) {
        normalized = normalized.to_lowercase();
    }
    let mut hasher = Sha256::new();
    hasher.update(normalized.as_bytes());
    let digest = hasher.finalize_hex();
    let prefix = digest.get(..16).unwrap_or(&digest);
    format!("{PATH_STATE_KEY_PREFIX}{prefix}")
}
