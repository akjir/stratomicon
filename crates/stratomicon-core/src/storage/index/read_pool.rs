// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Bounded read-only `SQLite` WAL connection pool and Windows-safe drain gate ([`IndexReadPool`]).
//!
//! Parallel readers check out `SQLITE_OPEN_READ_ONLY` + `PRAGMA query_only = ON` connections
//! without touching the single-writer `CoreApi` mutex. Before an atomic staging index swap or
//! vault teardown (`close_vault`), the single writer calls [`IndexReadPool::begin_drain`] or
//! [`IndexReadPool::close_and_drain`], closing every idle handle and waiting until every active
//! reader has dropped its OS file descriptor (`active_readers == 0`) so Windows never encounters
//! `ERROR_SHARING_VIOLATION` and Linux readers never stay pinned to unlinked inodes.

use std::path::PathBuf;
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use crate::error::CoreError;
use crate::index_health::{IndexHealthSnapshot, IndexHealthStatus};

use super::store::ReadOnlyVaultIndex;

/// Maximum number of idle read-only `SQLite` WAL connections retained per open vault on Android.
#[cfg(target_os = "android")]
const MAX_POOLED_READ_CONNECTIONS: usize = 1;

/// Maximum number of idle read-only `SQLite` WAL connections retained per open vault on desktop.
#[cfg(not(target_os = "android"))]
const MAX_POOLED_READ_CONNECTIONS: usize = 2;

/// RAII drain guard held exclusively by the single writer during an atomic staging index swap.
///
/// While this guard is alive, `draining` is `true`, zero idle connections exist, and zero active
/// readers hold open file descriptors against `index.sqlite3`. Dropping without calling
/// [`Self::finish`] still releases the drain gate so waiting readers can never deadlock on early
/// error returns.
pub(crate) struct IndexReadDrainGuard<'a> {
    finished: bool,
    pool: &'a IndexReadPool,
}

impl IndexReadDrainGuard<'_> {
    /// Completes the swap drain, advancing the pool generation, publishing updated index
    /// availability and health, and waking any waiting readers.
    pub(crate) fn finish(mut self, index_available: bool, health: IndexHealthSnapshot) {
        self.finished = true;
        let mut state = lock_unpoisoned(&self.pool.state);
        state.draining = false;
        state.generation = state.generation.wrapping_add(1);
        state.index_available = index_available;
        state.health = health;
        self.pool.condvar.notify_all();
    }
}

impl Drop for IndexReadDrainGuard<'_> {
    fn drop(&mut self) {
        if self.finished {
            return;
        }
        let mut state = lock_unpoisoned(&self.pool.state);
        state.draining = false;
        state.generation = state.generation.wrapping_add(1);
        self.pool.condvar.notify_all();
    }
}

/// Thread-safe read-only `SQLite` WAL pool paired with a generation-guarded drain gate and live
/// [`IndexHealthSnapshot`] mirror for one open vault.
pub(crate) struct IndexReadPool {
    condvar: Condvar,
    database_path: PathBuf,
    state: Mutex<ReadPoolState>,
}

impl IndexReadPool {
    /// Creates a new read pool targeting `database_path` with initial availability and health.
    #[must_use]
    pub(crate) fn new(
        database_path: PathBuf,
        index_available: bool,
        health: IndexHealthSnapshot,
    ) -> Self {
        Self {
            condvar: Condvar::new(),
            database_path,
            state: Mutex::new(ReadPoolState {
                active_readers: 0,
                closed: false,
                draining: false,
                generation: 0,
                health,
                idle: Vec::new(),
                index_available,
            }),
        }
    }

    /// Acquires a read-only `SQLite` WAL connection for parallel query execution, returning both
    /// the checked-out handle and the synchronization wait duration (including any swap drain).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::VaultNotOpen`] if the pool was closed, [`CoreError::IndexDegraded`]
    /// if the index is degraded or unavailable, or [`CoreError::IndexFailure`] if opening a new
    /// read-only connection fails.
    pub(crate) fn acquire(self: &Arc<Self>) -> Result<(PooledReadConnection, Duration), CoreError> {
        let wait_started = Instant::now();
        let (cached, generation, health_status) = {
            let mut state = lock_unpoisoned(&self.state);
            while state.draining && !state.closed {
                state = wait_unpoisoned(&self.condvar, state);
            }
            if state.closed {
                return Err(CoreError::VaultNotOpen);
            }
            if !state.index_available || state.health.status == IndexHealthStatus::Degraded {
                return Err(CoreError::IndexDegraded);
            }
            state.active_readers = state.active_readers.saturating_add(1);
            let generation = state.generation;
            let health_status = state.health.status;
            let cached = state.idle.pop();
            (cached, generation, health_status)
        };
        let wait_duration = wait_started.elapsed();

        // Register the RAII active-reader guard immediately so even a failed open decrements
        // `active_readers` and notifies any draining writer.
        let mut handle = PooledReadConnection {
            connection: cached,
            generation,
            health_status,
            pool: Arc::clone(self),
        };
        if handle.connection.is_none() {
            let opened = ReadOnlyVaultIndex::open(&self.database_path)?;
            handle.connection = Some(opened);
        }
        Ok((handle, wait_duration))
    }

    /// Atomically checks pool health and either returns the degraded [`IndexHealthSnapshot`] or
    /// checks out a read-only `SQLite` WAL connection paired with the exact [`IndexHealthSnapshot`]
    /// observed in the same critical section.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::VaultNotOpen`] when the pool was closed, or [`CoreError::IndexFailure`]
    /// if opening a new read-only connection fails.
    pub(crate) fn acquire_for_vault_snapshot(
        self: &Arc<Self>,
    ) -> Result<(VaultReadCheckout, Duration), CoreError> {
        let wait_started = Instant::now();
        let (cached, generation, health) = {
            let mut state = lock_unpoisoned(&self.state);
            while state.draining && !state.closed {
                state = wait_unpoisoned(&self.condvar, state);
            }
            if state.closed {
                return Err(CoreError::VaultNotOpen);
            }
            if !state.index_available || state.health.status == IndexHealthStatus::Degraded {
                return Ok((
                    VaultReadCheckout::Degraded(state.health.clone()),
                    wait_started.elapsed(),
                ));
            }
            state.active_readers = state.active_readers.saturating_add(1);
            let generation = state.generation;
            let health = state.health.clone();
            let cached = state.idle.pop();
            (cached, generation, health)
        };
        let wait_duration = wait_started.elapsed();

        let mut handle = PooledReadConnection {
            connection: cached,
            generation,
            health_status: health.status,
            pool: Arc::clone(self),
        };
        if handle.connection.is_none() {
            let opened = ReadOnlyVaultIndex::open(&self.database_path)?;
            handle.connection = Some(opened);
        }
        Ok((
            VaultReadCheckout::Healthy(Box::new(handle), health),
            wait_duration,
        ))
    }

    /// Blocks new readers, closes all idle handles, and waits until every in-flight reader drops
    /// its OS file handle so the single writer can atomically replace `index.sqlite3` on disk.
    #[must_use]
    pub(crate) fn begin_drain(&self) -> IndexReadDrainGuard<'_> {
        let idle_to_drop = {
            let mut state = lock_unpoisoned(&self.state);
            state.draining = true;
            std::mem::take(&mut state.idle)
        };
        drop(idle_to_drop);

        let mut state = lock_unpoisoned(&self.state);
        while state.active_readers > 0 {
            state = wait_unpoisoned(&self.condvar, state);
        }
        drop(state);

        IndexReadDrainGuard {
            finished: false,
            pool: self,
        }
    }

    /// Drops all idle pooled read-only connections off-lock to reclaim `SQLite` page cache memory.
    pub(crate) fn clear_idle(&self) {
        let idle_to_drop = {
            let mut state = lock_unpoisoned(&self.state);
            std::mem::take(&mut state.idle)
        };
        drop(idle_to_drop);
    }

    /// Permanently closes this pool for vault teardown, waking blocked readers with
    /// [`CoreError::VaultNotOpen`], closing all idle handles, and waiting until `active_readers == 0`.
    pub(crate) fn close_and_drain(&self) {
        let idle_to_drop = {
            let mut state = lock_unpoisoned(&self.state);
            state.closed = true;
            state.index_available = false;
            let idle = std::mem::take(&mut state.idle);
            self.condvar.notify_all();
            idle
        };
        drop(idle_to_drop);

        let mut state = lock_unpoisoned(&self.state);
        while state.active_readers > 0 {
            state = wait_unpoisoned(&self.condvar, state);
        }
    }

    /// Returns a cloned snapshot of the latest published [`IndexHealthSnapshot`] without I/O.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::VaultNotOpen`] when the pool has already been closed.
    pub(crate) fn health_snapshot(&self) -> Result<(IndexHealthSnapshot, Duration), CoreError> {
        let wait_started = Instant::now();
        let state = lock_unpoisoned(&self.state);
        let wait_duration = wait_started.elapsed();
        if state.closed {
            return Err(CoreError::VaultNotOpen);
        }
        Ok((state.health.clone(), wait_duration))
    }

    /// Publishes updated index availability and [`IndexHealthSnapshot`] from the single writer,
    /// closing idle connections immediately when the index becomes unavailable or `Degraded`.
    pub(crate) fn update_state(&self, index_available: bool, health: IndexHealthSnapshot) {
        let idle_to_drop = {
            let mut state = lock_unpoisoned(&self.state);
            if state.closed {
                return;
            }
            let drop_idle = !index_available || health.status == IndexHealthStatus::Degraded;
            state.index_available = index_available;
            state.health = health;
            if drop_idle {
                std::mem::take(&mut state.idle)
            } else {
                Vec::new()
            }
        };
        drop(idle_to_drop);
    }

    /// Returns the count of currently checked-out active readers (unit tests only).
    #[cfg(test)]
    fn active_reader_count(&self) -> usize {
        lock_unpoisoned(&self.state).active_readers
    }

    /// Returns the count of currently cached idle connections (unit tests only).
    #[cfg(test)]
    fn idle_connection_count(&self) -> usize {
        lock_unpoisoned(&self.state).idle.len()
    }
}

/// Atomic checkout outcome returned by [`IndexReadPool::acquire_for_vault_snapshot`].
pub(crate) enum VaultReadCheckout {
    Degraded(IndexHealthSnapshot),
    Healthy(Box<PooledReadConnection>, IndexHealthSnapshot),
}

/// Checked-out read-only `SQLite` WAL connection automatically returned or closed on [`Drop`].
pub(crate) struct PooledReadConnection {
    connection: Option<ReadOnlyVaultIndex>,
    generation: u64,
    health_status: IndexHealthStatus,
    pool: Arc<IndexReadPool>,
}

impl PooledReadConnection {
    /// Borrows the checked-out [`ReadOnlyVaultIndex`] handle for read-only `SQLite` queries.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexDegraded`] if the internal handle is unexpectedly absent.
    pub(crate) fn index(&self) -> Result<&ReadOnlyVaultIndex, CoreError> {
        self.connection.as_ref().ok_or(CoreError::IndexDegraded)
    }

    /// Returns the [`IndexHealthStatus`] observed when this read connection was checked out.
    #[must_use]
    pub(crate) const fn health_status(&self) -> IndexHealthStatus {
        self.health_status
    }
}

impl Drop for PooledReadConnection {
    fn drop(&mut self) {
        if let Some(connection) = self.connection.as_ref() {
            connection.shrink_memory();
        }
        let connection_to_close = {
            let mut state = lock_unpoisoned(&self.pool.state);
            match self.connection.take() {
                Some(connection)
                    if !state.closed
                        && !state.draining
                        && state.generation == self.generation
                        && state.index_available
                        && state.health.status != IndexHealthStatus::Degraded
                        && state.idle.len() < MAX_POOLED_READ_CONNECTIONS =>
                {
                    state.idle.push(connection);
                    state.active_readers = state.active_readers.saturating_sub(1);
                    if state.active_readers == 0 && (state.draining || state.closed) {
                        self.pool.condvar.notify_all();
                    }
                    return;
                }
                Some(connection) => {
                    // Keep `active_readers` incremented until `connection` is fully dropped off-lock
                    // so Windows OS file handles are guaranteed closed before a drainer wakes.
                    Some(connection)
                }
                None => {
                    state.active_readers = state.active_readers.saturating_sub(1);
                    if state.active_readers == 0 && (state.draining || state.closed) {
                        self.pool.condvar.notify_all();
                    }
                    return;
                }
            }
        };

        drop(connection_to_close);

        let mut state = lock_unpoisoned(&self.pool.state);
        state.active_readers = state.active_readers.saturating_sub(1);
        if state.active_readers == 0 && (state.draining || state.closed) {
            self.pool.condvar.notify_all();
        }
    }
}

/// Internal synchronized pool state protected by [`IndexReadPool::state`].
struct ReadPoolState {
    active_readers: usize,
    closed: bool,
    draining: bool,
    generation: u64,
    health: IndexHealthSnapshot,
    idle: Vec<ReadOnlyVaultIndex>,
    index_available: bool,
}

/// Locks a mutex, recovering the inner guard deterministically if a thread panicked previously.
fn lock_unpoisoned<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    match mutex.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    }
}

/// Waits on a condition variable, recovering the inner guard deterministically if poisoned.
fn wait_unpoisoned<'a, T>(condvar: &Condvar, guard: MutexGuard<'a, T>) -> MutexGuard<'a, T> {
    match condvar.wait(guard) {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    }
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::mpsc;
    use std::thread;
    use std::time::{SystemTime, UNIX_EPOCH};

    use stratomicon_library::nom_base::parse_nom_base_str;
    use stratomicon_ruleset::CompiledRegistry;

    use crate::fs_util::FileStatSignature;
    use crate::runtime::RelativeNomPath;
    use crate::storage::index::schema::INDEX_FILE_NAME;
    use crate::storage::index::store::VaultIndex;

    use super::*;

    static POOL_TEST_SEQ: AtomicU64 = AtomicU64::new(0);

    fn temp_db_path(label: &str) -> (PathBuf, PathBuf) {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let seq = POOL_TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "stratomicon-read-pool-{label}-{}-{nanos}-{seq}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).expect("create temp dir");
        let db = dir.join(INDEX_FILE_NAME);
        (dir, db)
    }

    #[test]
    fn read_only_connection_enforces_query_only_and_reads_wal_updates() {
        let (dir, db_path) = temp_db_path("query-only");
        let mut writer = VaultIndex::open(&db_path).expect("open WAL writer");
        let pool = Arc::new(IndexReadPool::new(
            db_path.clone(),
            true,
            IndexHealthSnapshot::current(),
        ));

        let (conn, _) = pool.acquire().expect("acquire read-only conn");
        let write_attempt = conn
            .index()
            .expect("index ref")
            .execute_test_sql("DELETE FROM entities;");
        assert!(
            write_attempt.is_err(),
            "PRAGMA query_only = ON must reject mutating SQL statements"
        );
        assert_eq!(
            conn.index()
                .expect("index")
                .get_stats()
                .expect("stats")
                .entity_count,
            0
        );
        drop(conn);
        assert_eq!(pool.idle_connection_count(), 1);

        // Writer commits a new entity in WAL mode -> pooled reader immediately observes it.
        let file =
            parse_nom_base_str("NOM 1.0.0\n\ndocument 4wAlTeSt01 2026-12-23T00:00:00Z {\n}\n")
                .expect("parse nom");
        let rel = RelativeNomPath::parse("WalTest.nom").expect("rel path");
        writer
            .upsert_entity(
                &rel,
                &file,
                &CompiledRegistry::empty(),
                FileStatSignature::default(),
                "sha256:waltest",
            )
            .expect("writer upsert");

        let (conn2, _) = pool.acquire().expect("re-acquire pooled conn");
        assert_eq!(
            conn2
                .index()
                .expect("index")
                .find_relative_path("4wAlTeSt01")
                .expect("lookup"),
            Some(rel)
        );
        drop(conn2);

        pool.close_and_drain();
        assert_eq!(pool.idle_connection_count(), 0);
        assert_eq!(pool.active_reader_count(), 0);
        assert!(matches!(pool.acquire(), Err(CoreError::VaultNotOpen)));
        drop(writer);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn drain_waits_for_active_readers_closes_handles_and_resumes_after_finish() {
        let (dir, db_path) = temp_db_path("drain");
        let writer = VaultIndex::open(&db_path).expect("open WAL writer");
        let pool = Arc::new(IndexReadPool::new(
            db_path.clone(),
            true,
            IndexHealthSnapshot::current(),
        ));

        // Populate idle pool then hold one active connection.
        let first = pool.acquire().expect("first conn").0;
        let second = pool.acquire().expect("second conn").0;
        drop(first);
        assert_eq!(pool.idle_connection_count(), 1);
        assert_eq!(pool.active_reader_count(), 1);

        let drain_pool = Arc::clone(&pool);
        let (drain_started_tx, drain_started_rx) = mpsc::channel();
        let (drain_done_tx, drain_done_rx) = mpsc::channel();
        let drainer = thread::spawn(move || {
            let _ = drain_started_tx.send(());
            let guard = drain_pool.begin_drain();
            let _ = drain_done_tx.send(());
            guard.finish(true, IndexHealthSnapshot::current());
        });

        drain_started_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("drainer started");
        // Drain must wait while `second` is still checked out.
        assert!(
            drain_done_rx
                .recv_timeout(Duration::from_millis(30))
                .is_err(),
            "begin_drain must block while an active reader holds a connection"
        );

        // Dropping `second` closes its handle and unblocks `begin_drain`.
        drop(second);
        drain_done_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("drainer must complete once active reader drops");
        drainer.join().expect("join drainer");

        assert_eq!(pool.active_reader_count(), 0);
        assert_eq!(pool.idle_connection_count(), 0);

        // Subsequent reader succeeds with a fresh connection on the new generation.
        let (after, _) = pool.acquire().expect("acquire after drain");
        assert_eq!(
            after
                .index()
                .expect("index")
                .get_stats()
                .expect("stats")
                .entity_count,
            0
        );
        drop(after);
        pool.close_and_drain();
        drop(writer);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn degraded_state_rejects_acquire_and_evicts_idle_handles() {
        let (dir, db_path) = temp_db_path("degraded");
        let writer = VaultIndex::open(&db_path).expect("open WAL writer");
        let pool = Arc::new(IndexReadPool::new(
            db_path.clone(),
            true,
            IndexHealthSnapshot::current(),
        ));

        let (conn, _) = pool.acquire().expect("initial acquire");
        drop(conn);
        assert_eq!(pool.idle_connection_count(), 1);

        let degraded = IndexHealthSnapshot {
            full_rebuild_required: true,
            last_error: Some("Corrupt index.".to_owned()),
            recovery_required: true,
            revision: 1,
            status: IndexHealthStatus::Degraded,
            ..IndexHealthSnapshot::default()
        };
        pool.update_state(false, degraded.clone());
        assert_eq!(pool.idle_connection_count(), 0);
        assert!(matches!(pool.acquire(), Err(CoreError::IndexDegraded)));
        assert_eq!(pool.health_snapshot().expect("health").0, degraded);

        pool.close_and_drain();
        drop(writer);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn in_flight_reader_dropped_after_degraded_state_update_does_not_repopulate_idle_pool() {
        let (dir, db_path) = temp_db_path("degraded-inflight-drop");
        let writer = VaultIndex::open(&db_path).expect("open WAL writer");
        let pool = Arc::new(IndexReadPool::new(
            db_path.clone(),
            true,
            IndexHealthSnapshot::current(),
        ));

        let (connection, _) = pool.acquire().expect("acquire active reader");
        let degraded = IndexHealthSnapshot {
            full_rebuild_required: true,
            last_error: Some("Corrupt index.".to_owned()),
            recovery_required: true,
            revision: 1,
            status: IndexHealthStatus::Degraded,
            ..IndexHealthSnapshot::default()
        };
        pool.update_state(true, degraded);
        drop(connection);

        assert_eq!(
            pool.idle_connection_count(),
            0,
            "dropping an in-flight reader while Degraded must close it instead of returning it to idle"
        );

        pool.close_and_drain();
        drop(writer);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn idle_pool_capacity_is_capped_at_platform_limit() {
        let (dir, db_path) = temp_db_path("pool-cap");
        let writer = VaultIndex::open(&db_path).expect("open WAL writer");
        let pool = Arc::new(IndexReadPool::new(
            db_path.clone(),
            true,
            IndexHealthSnapshot::current(),
        ));

        let mut active = Vec::with_capacity(6);
        for _ in 0..6 {
            active.push(pool.acquire().expect("acquire reader").0);
        }
        assert_eq!(pool.active_reader_count(), 6);
        drop(active);

        assert_eq!(
            pool.idle_connection_count(),
            MAX_POOLED_READ_CONNECTIONS,
            "idle WAL read pool must cap retained connections at MAX_POOLED_READ_CONNECTIONS to bound SQLite page cache RAM"
        );

        pool.close_and_drain();
        drop(writer);
        let _ = fs::remove_dir_all(&dir);
    }
}
