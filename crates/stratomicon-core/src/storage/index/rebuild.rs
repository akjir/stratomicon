// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Off-lock staging `SQLite` index rebuild plan ([`PreparedIndexRebuild`]) and drop-guarded
//! staging database handle ([`BuiltIndexRebuild`]).

use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};
use std::process;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use stratomicon_library::PathExclusionSet;
use stratomicon_ruleset::CompiledRegistry;

use crate::error::CoreError;
use crate::fs_util::{is_symlink_or_reparse_point, remove_file_if_exists};
use crate::index_health::INDEX_RECOVERY_LEDGER_FILE_NAME;
use crate::logging::{DeferredLogQueue, LogLevel, LogSubsystem};
use crate::nom::IndexStats;
use crate::runtime::INTERNAL_METADATA_DIRECTORY;

use super::schema::{ensure_safe_internal_metadata_dir, INDEX_FILE_NAME};
use super::store::VaultIndex;

/// Filename prefix used for off-lock `SQLite` staging rebuild databases in the vault state directory.
const REBUILD_STAGING_PREFIX: &str = "rebuild-staging-";

/// Monotonic sequence counter disambiguating staging `SQLite` rebuild filenames within a process.
static REBUILD_STAGING_SEQUENCE: AtomicU64 = AtomicU64::new(0);

/// Filename prefix used for transient live-database swap backups in the vault state directory.
pub(super) const SWAP_BACKUP_PREFIX: &str = ".index-swap-backup-";

/// Completed off-lock staging `SQLite` database ready for atomic commit onto [`crate::CoreApi`].
///
/// Dropping this handle without committing automatically deletes temporary staging files on disk.
pub struct BuiltIndexRebuild {
    committed: bool,
    content_revision: u64,
    database_path: PathBuf,
    exclusion_fingerprint: String,
    rebuild_id: Option<u64>,
    staging_path: PathBuf,
    stats: IndexStats,
    vault_epoch: u64,
}

impl BuiltIndexRebuild {
    /// Returns the monotonic rebuild token assigned by [`crate::CoreApi::begin_index_rebuild`],
    /// or `None` when prepared read-only via [`crate::CoreApi::prepare_index_rebuild`].
    #[must_use]
    pub const fn rebuild_id(&self) -> Option<u64> {
        self.rebuild_id
    }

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

    /// Returns the compiled vault exclusion fingerprint captured when this rebuild started.
    #[must_use]
    pub(crate) fn exclusion_fingerprint(&self) -> &str {
        self.exclusion_fingerprint.as_str()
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
    exclusions: Arc<PathExclusionSet>,
    log_queue: Option<DeferredLogQueue>,
    rebuild_id: Option<u64>,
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
        let trace_span = self
            .log_queue
            .as_ref()
            .map(DeferredLogQueue::start_trace_span);
        let state_dir = self
            .staging_path
            .parent()
            .ok_or(CoreError::InvalidRelativeVaultPath)?;
        ensure_safe_internal_metadata_dir(state_dir, true)?;
        cleanup_sqlite_files(&self.staging_path);
        let mut staging_index = VaultIndex::open_staging_bulk(&self.staging_path)?;
        let stats = match staging_index.rebuild_staging_bulk_from_vault_directory(
            &self.root_directory,
            self.rulesets.as_ref(),
            self.exclusions.as_ref(),
            self.log_queue.as_ref(),
        ) {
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
        if let (Some(queue), Some(span)) = (self.log_queue.as_ref(), trace_span) {
            let entity_count = stats.entity_count;
            let block_count = stats.block_count;
            let link_count = stats.link_count;
            span.finish_with(|duration_us, duration_ms| {
                queue.record_lazy(
                    LogLevel::Trace,
                    LogSubsystem::Index,
                    "index.rebuild.staging",
                    None,
                    |fields| {
                        fields.insert("block_count".to_owned(), block_count.to_string());
                        fields.insert("duration_ms".to_owned(), duration_ms);
                        fields.insert("duration_us".to_owned(), duration_us.to_string());
                        fields.insert("entity_count".to_owned(), entity_count.to_string());
                        fields.insert("link_count".to_owned(), link_count.to_string());
                    },
                );
            });
        }
        Ok(BuiltIndexRebuild {
            committed: false,
            content_revision: self.content_revision,
            database_path: self.database_path,
            exclusion_fingerprint: self.exclusions.fingerprint().to_owned(),
            rebuild_id: self.rebuild_id,
            staging_path: self.staging_path,
            stats,
            vault_epoch: self.vault_epoch,
        })
    }

    /// Returns the monotonic rebuild token assigned by [`crate::CoreApi::begin_index_rebuild`],
    /// or `None` when prepared read-only via [`crate::CoreApi::prepare_index_rebuild`].
    #[must_use]
    pub const fn rebuild_id(&self) -> Option<u64> {
        self.rebuild_id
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
        rebuild_id: Option<u64>,
        root_directory: PathBuf,
        database_path: PathBuf,
        rulesets: Arc<CompiledRegistry>,
        exclusions: Arc<PathExclusionSet>,
    ) -> Self {
        let sequence = next_staging_sequence();
        let state_dir = database_path.parent().map_or_else(
            || root_directory.join(INTERNAL_METADATA_DIRECTORY),
            Path::to_path_buf,
        );
        let staging_path = state_dir.join(format!(
            "{REBUILD_STAGING_PREFIX}{}-{sequence}.sqlite3",
            process::id()
        ));
        Self {
            content_revision,
            database_path,
            exclusions,
            log_queue: None,
            rebuild_id,
            root_directory,
            rulesets,
            staging_path,
            vault_epoch,
        }
    }

    /// Attaches an optional deferred diagnostic log queue for off-lock rebuild tracing and warnings.
    #[must_use]
    pub(crate) fn with_log_queue(mut self, log_queue: Option<DeferredLogQueue>) -> Self {
        self.log_queue = log_queue;
        self
    }
}

/// Best-effort removes `index.sqlite3*`, `index-recovery.json`, and orphaned staging/backup
/// regular files inside a verified non-symlink per-vault runtime state directory.
pub(crate) fn cleanup_index_runtime_files(state_dir: &Path) {
    if ensure_safe_internal_metadata_dir(state_dir, false).is_err() {
        return;
    }
    cleanup_sqlite_files(&state_dir.join(INDEX_FILE_NAME));
    let _ = remove_regular_file_if_exists(&state_dir.join(INDEX_RECOVERY_LEDGER_FILE_NAME));
    cleanup_orphaned_staging_files(state_dir);
}

/// Best-effort removes orphaned `rebuild-staging-*.sqlite3*` and `.index-swap-backup-*.sqlite3*`
/// regular files left inside `state_dir` by an interrupted rebuild process.
pub(super) fn cleanup_orphaned_staging_files(state_dir: &Path) {
    if ensure_safe_internal_metadata_dir(state_dir, false).is_err() {
        return;
    }
    let Ok(entries) = fs::read_dir(state_dir) else {
        return;
    };
    for entry_result in entries {
        let Ok(entry) = entry_result else {
            continue;
        };
        let Ok(metadata) = entry.metadata() else {
            continue;
        };
        if is_symlink_or_reparse_point(&metadata) || !metadata.file_type().is_file() {
            continue;
        }
        let file_name = entry.file_name();
        let Some(name_str) = file_name.to_str() else {
            continue;
        };
        if is_orphaned_staging_sqlite_name(name_str) {
            let _ = remove_file_if_exists(&entry.path());
        }
    }
}

/// Best-effort removes a regular `SQLite` file and its optional `-wal`/`-shm`/`-journal` sidecar
/// files without traversing symlinked parent metadata directories or deleting symlinks.
pub(super) fn cleanup_sqlite_files(database_path: &Path) {
    let Some(metadata_dir) = database_path.parent() else {
        return;
    };
    if ensure_safe_internal_metadata_dir(metadata_dir, false).is_err() {
        return;
    }
    let _ = remove_regular_file_if_exists(database_path);
    let _ = remove_sqlite_sidecar_files(database_path);
}

/// Allocates the next process-unique staging/backup sequence number.
pub(super) fn next_staging_sequence() -> u64 {
    REBUILD_STAGING_SEQUENCE.fetch_add(1, Ordering::Relaxed)
}

/// Removes optional `SQLite` `-wal`/`-shm`/`-journal` regular sidecar files for `database_path`,
/// ignoring `NotFound`.
pub(super) fn remove_sqlite_sidecar_files(database_path: &Path) -> Result<(), CoreError> {
    for suffix in ["-wal", "-shm", "-journal"] {
        let mut sidecar = OsString::from(database_path.as_os_str());
        sidecar.push(suffix);
        remove_regular_file_if_exists(Path::new(&sidecar))?;
    }
    Ok(())
}

/// Returns true when `file_name` matches a transient rebuild staging or swap backup `SQLite` file.
fn is_orphaned_staging_sqlite_name(file_name: &str) -> bool {
    let matches_prefix =
        file_name.starts_with(REBUILD_STAGING_PREFIX) || file_name.starts_with(SWAP_BACKUP_PREFIX);
    if !matches_prefix {
        return false;
    }
    file_name.ends_with(".sqlite3")
        || file_name.ends_with(".sqlite3-wal")
        || file_name.ends_with(".sqlite3-shm")
        || file_name.ends_with(".sqlite3-journal")
}

/// Removes `path` only when it is a regular non-symlink, non-reparse file.
fn remove_regular_file_if_exists(path: &Path) -> Result<(), CoreError> {
    match fs::symlink_metadata(path) {
        Ok(metadata) => {
            if is_symlink_or_reparse_point(&metadata) || !metadata.file_type().is_file() {
                return Ok(());
            }
            remove_file_if_exists(path)
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(CoreError::Io(error)),
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    use super::*;

    static TEST_DIR_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    fn unique_temp_dir(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let sequence = TEST_DIR_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let directory = std::env::temp_dir().join(format!(
            "stratomicon-rebuild-{tag}-{}-{nanos}-{sequence}",
            process::id()
        ));
        fs::create_dir_all(&directory).expect("create temp dir");
        directory
    }

    #[test]
    fn cleanup_orphaned_staging_files_and_sidecar_cleanup_remove_journal_files() {
        let vault_root = unique_temp_dir("journal-sidecar-cleanup");
        let metadata_dir = vault_root.join(INTERNAL_METADATA_DIRECTORY);
        fs::create_dir_all(&metadata_dir).expect("create metadata dir");

        let database_path = metadata_dir.join("index.sqlite3");
        let wal_sidecar = metadata_dir.join("index.sqlite3-wal");
        let shm_sidecar = metadata_dir.join("index.sqlite3-shm");
        let journal_sidecar = metadata_dir.join("index.sqlite3-journal");
        fs::write(&wal_sidecar, b"wal").expect("write wal sidecar");
        fs::write(&shm_sidecar, b"shm").expect("write shm sidecar");
        fs::write(&journal_sidecar, b"journal").expect("write journal sidecar");

        remove_sqlite_sidecar_files(&database_path).expect("remove sqlite sidecars");
        assert!(!wal_sidecar.exists(), "-wal sidecar must be removed");
        assert!(!shm_sidecar.exists(), "-shm sidecar must be removed");
        assert!(
            !journal_sidecar.exists(),
            "-journal sidecar must be removed"
        );

        let orphan_staging_journal = metadata_dir.join("rebuild-staging-1-0.sqlite3-journal");
        let orphan_backup_journal = metadata_dir.join(".index-swap-backup-1-0.sqlite3-journal");
        fs::write(&orphan_staging_journal, b"staging-journal")
            .expect("write orphan staging journal");
        fs::write(&orphan_backup_journal, b"backup-journal").expect("write orphan backup journal");

        cleanup_orphaned_staging_files(&metadata_dir);
        assert!(
            !orphan_staging_journal.exists(),
            "orphaned rebuild-staging-*.sqlite3-journal must be cleaned up"
        );
        assert!(
            !orphan_backup_journal.exists(),
            "orphaned .index-swap-backup-*.sqlite3-journal must be cleaned up"
        );

        let _ = fs::remove_dir_all(&vault_root);
    }

    #[cfg(unix)]
    #[test]
    fn symlinked_metadata_dir_blocks_staging_cleanup_and_build_staging() {
        use std::os::unix::fs::symlink;

        let base = unique_temp_dir("dot-stratomicon-symlink");
        let vault_root = base.join("vault");
        let outside_dir = base.join("outside");
        fs::create_dir_all(&vault_root).expect("create vault dir");
        fs::create_dir_all(&outside_dir).expect("create outside dir");
        let victim = outside_dir.join("rebuild-staging-1-0.sqlite3");
        fs::write(&victim, b"do not delete").expect("write victim file");
        let linked_meta_dir = vault_root.join(".stratomicon");
        symlink(&outside_dir, &linked_meta_dir).expect("symlink .stratomicon");

        cleanup_orphaned_staging_files(&linked_meta_dir);
        assert!(
            victim.exists(),
            "cleanup_orphaned_staging_files must not delete files outside vault_root"
        );

        let prepared = PreparedIndexRebuild::new(
            1,
            0,
            None,
            vault_root.clone(),
            vault_root.join(".stratomicon").join("index.sqlite3"),
            Arc::new(CompiledRegistry::empty()),
            Arc::new(PathExclusionSet::empty()),
        );
        assert!(
            prepared.build_staging().is_err(),
            "build_staging must reject symlinked .stratomicon metadata directory"
        );
        let outside_entries: Vec<String> = fs::read_dir(&outside_dir)
            .expect("read outside dir")
            .filter_map(Result::ok)
            .filter_map(|entry| entry.file_name().to_str().map(str::to_owned))
            .collect();
        assert_eq!(
            outside_entries,
            vec!["rebuild-staging-1-0.sqlite3".to_owned()],
            "build_staging must not create staging files outside vault_root"
        );

        let _ = fs::remove_dir_all(&base);
    }
}
