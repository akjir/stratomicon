// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Off-lock staging `SQLite` index rebuild plan ([`PreparedIndexRebuild`]) and drop-guarded
//! staging database handle ([`BuiltIndexRebuild`]).

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use stratomicon_ruleset::CompiledRegistry;

use crate::error::CoreError;
use crate::fs_util::remove_file_if_exists;
use crate::nom::IndexStats;
use crate::runtime::INTERNAL_METADATA_DIRECTORY;

use super::store::VaultIndex;

/// Monotonic sequence counter disambiguating staging `SQLite` rebuild filenames within a process.
static REBUILD_STAGING_SEQUENCE: AtomicU64 = AtomicU64::new(0);

/// Completed off-lock staging `SQLite` database ready for atomic commit onto [`crate::CoreApi`].
///
/// Dropping this handle without committing automatically deletes temporary staging files on disk.
pub struct BuiltIndexRebuild {
    committed: bool,
    content_revision: u64,
    database_path: PathBuf,
    staging_path: PathBuf,
    stats: IndexStats,
    vault_epoch: u64,
}

impl BuiltIndexRebuild {
    /// Returns aggregate entity, block, and link counts produced by the staging build.
    #[must_use]
    pub const fn stats(&self) -> &IndexStats {
        &self.stats
    }

    /// Returns the vault lifecycle epoch captured when this rebuild started.
    #[must_use]
    pub const fn vault_epoch(&self) -> u64 {
        self.vault_epoch
    }

    /// Returns the vault content revision captured when this rebuild started.
    #[must_use]
    pub(crate) const fn content_revision(&self) -> u64 {
        self.content_revision
    }

    /// Returns the target live `SQLite` index path.
    #[must_use]
    pub(crate) fn database_path(&self) -> &Path {
        self.database_path.as_path()
    }

    /// Marks the staging file as atomically moved into place so `Drop` skips cleanup.
    pub(crate) const fn mark_committed(&mut self) {
        self.committed = true;
    }

    /// Returns the temporary staging `SQLite` path on disk.
    #[must_use]
    pub(crate) fn staging_path(&self) -> &Path {
        self.staging_path.as_path()
    }
}

impl Drop for BuiltIndexRebuild {
    fn drop(&mut self) {
        if !self.committed {
            cleanup_sqlite_files(&self.staging_path);
        }
    }
}

/// Off-lock staging rebuild plan capturing vault paths, active rulesets, and consistency tokens.
pub struct PreparedIndexRebuild {
    content_revision: u64,
    database_path: PathBuf,
    root_directory: PathBuf,
    rulesets: Arc<CompiledRegistry>,
    staging_path: PathBuf,
    vault_epoch: u64,
}

impl PreparedIndexRebuild {
    /// Executes the full parallel `.nom` scan and `SQLite` staging build completely off-lock.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when scanning, parsing, building, or finalizing the staging database fails,
    /// removing any temporary staging files before returning.
    pub fn build_staging(self) -> Result<BuiltIndexRebuild, CoreError> {
        cleanup_sqlite_files(&self.staging_path);
        let mut staging_index = VaultIndex::open(self.staging_path.clone())?;
        let stats = match staging_index
            .rebuild_from_vault_directory(&self.root_directory, self.rulesets.as_ref())
        {
            Ok(stats) => stats,
            Err(error) => {
                drop(staging_index);
                cleanup_sqlite_files(&self.staging_path);
                return Err(error);
            }
        };
        if let Err(error) = staging_index.finalize_for_rename() {
            cleanup_sqlite_files(&self.staging_path);
            return Err(error);
        }
        Ok(BuiltIndexRebuild {
            committed: false,
            content_revision: self.content_revision,
            database_path: self.database_path,
            staging_path: self.staging_path,
            stats,
            vault_epoch: self.vault_epoch,
        })
    }

    /// Returns the vault lifecycle epoch captured when this rebuild plan was prepared.
    #[must_use]
    pub const fn vault_epoch(&self) -> u64 {
        self.vault_epoch
    }

    /// Captures an immutable off-lock staging rebuild plan for an open vault.
    pub(crate) fn new(
        vault_epoch: u64,
        content_revision: u64,
        root_directory: PathBuf,
        database_path: PathBuf,
        rulesets: Arc<CompiledRegistry>,
    ) -> Self {
        let sequence = next_staging_sequence();
        let staging_path = root_directory
            .join(INTERNAL_METADATA_DIRECTORY)
            .join(format!(
                "rebuild-staging-{}-{sequence}.sqlite3",
                process::id()
            ));
        Self {
            content_revision,
            database_path,
            root_directory,
            rulesets,
            staging_path,
            vault_epoch,
        }
    }
}

/// Best-effort removes a `SQLite` file and its optional `-wal`/`-shm` sidecar files.
pub(super) fn cleanup_sqlite_files(database_path: &Path) {
    let _ = remove_file_if_exists(database_path);
    let _ = remove_sqlite_sidecar_files(database_path);
}

/// Allocates the next process-unique staging/backup sequence number.
pub(super) fn next_staging_sequence() -> u64 {
    REBUILD_STAGING_SEQUENCE.fetch_add(1, Ordering::Relaxed)
}

/// Removes optional `SQLite` WAL/SHM sidecar files for `database_path`, ignoring `NotFound`.
pub(super) fn remove_sqlite_sidecar_files(database_path: &Path) -> Result<(), CoreError> {
    for suffix in ["-wal", "-shm"] {
        let mut sidecar = OsString::from(database_path.as_os_str());
        sidecar.push(suffix);
        remove_file_if_exists(Path::new(&sidecar))?;
    }
    Ok(())
}
