// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Shared thread-safe [`CoreBridge`] wrapping `Arc<Mutex<CoreApi>>` and projecting domain results
//! into `stratomicon-protocol` wire DTOs for both `stratomicon-app` and `stratomicon-server`.

mod cache;
mod change_groups;
mod entities;
mod files;
mod history;
mod plugins;
mod settings_logs;
mod sync;
mod thumbnails;
mod vault;
mod workspace_state;

use std::error::Error;
use std::fmt::{Display, Formatter, Result as FmtResult};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use stratomicon_core::{
    format_duration_ms, CoreApi, CoreError, CoreReadHandle, CoreReadSession, EventCallback,
    EventSubscriptionId, LogFilterGate, LogLevel, LogSubsystem, McpEnabledGate, MutationSource,
    PerfTraceSpan, RuntimeMode,
};

use crate::telemetry::{
    duration_to_ns, LockAccessKind, LockTelemetryRecorder, LockTelemetrySnapshotDto,
};

/// Minimum cooldown in milliseconds between consecutive `transport.bridge.slow_lock` warnings.
const SLOW_LOCK_LOG_COOLDOWN_MS: u64 = 1_000;

/// Mutex hold duration threshold in nanoseconds (`150 ms`) above which a slow-lock warning is emitted.
const SLOW_LOCK_HOLD_THRESHOLD_NS: u64 = 150_000_000;

/// Mutex wait duration threshold in nanoseconds (`25 ms`) above which a slow-lock warning is emitted.
const SLOW_LOCK_WAIT_THRESHOLD_NS: u64 = 25_000_000;

/// Shared transport-agnostic adapter delegating synchronized DTO operations to [`CoreApi`].
#[derive(Clone)]
pub struct CoreBridge {
    core: Arc<Mutex<CoreApi>>,
    index_rebuild_lock: Arc<Mutex<()>>,
    last_slow_lock_log_ms: Arc<AtomicU64>,
    log_filter_gate: Arc<OnceLock<LogFilterGate>>,
    mcp_enabled_gate: Arc<OnceLock<McpEnabledGate>>,
    read_handle: Arc<OnceLock<CoreReadHandle>>,
    source: MutationSource,
    telemetry: Arc<LockTelemetryRecorder>,
}

impl CoreBridge {
    /// Creates a new isolated [`CoreBridge`] backed by an owned [`CoreApi`].
    #[must_use]
    pub fn new(mode: RuntimeMode, source: MutationSource) -> Self {
        let api = CoreApi::new(mode);
        let log_filter_gate = api.log_filter_gate();
        let mcp_enabled_gate = api.mcp_enabled_gate();
        let read_handle = api.read_handle();
        let read_cell = Arc::new(OnceLock::new());
        let _ = read_cell.set(read_handle);
        let gate_cell = Arc::new(OnceLock::new());
        let _ = gate_cell.set(log_filter_gate);
        let mcp_cell = Arc::new(OnceLock::new());
        let _ = mcp_cell.set(mcp_enabled_gate);
        Self {
            core: Arc::new(Mutex::new(api)),
            index_rebuild_lock: Arc::new(Mutex::new(())),
            last_slow_lock_log_ms: Arc::new(AtomicU64::new(0)),
            log_filter_gate: gate_cell,
            mcp_enabled_gate: mcp_cell,
            read_handle: read_cell,
            source,
            telemetry: Arc::new(LockTelemetryRecorder::new()),
        }
    }

    /// Creates a [`CoreBridge`] sharing an existing synchronized [`CoreApi`] handle without
    /// acquiring the [`CoreApi`] mutex during construction.
    #[must_use]
    pub fn from_shared(core: Arc<Mutex<CoreApi>>, source: MutationSource) -> Self {
        Self {
            core,
            index_rebuild_lock: Arc::new(Mutex::new(())),
            last_slow_lock_log_ms: Arc::new(AtomicU64::new(0)),
            log_filter_gate: Arc::new(OnceLock::new()),
            mcp_enabled_gate: Arc::new(OnceLock::new()),
            read_handle: Arc::new(OnceLock::new()),
            source,
            telemetry: Arc::new(LockTelemetryRecorder::new()),
        }
    }

    /// Creates a [`CoreBridge`] sharing an existing synchronized [`CoreApi`] handle with a
    /// pre-populated [`LogFilterGate`] without acquiring the [`CoreApi`] mutex.
    #[must_use]
    pub fn from_shared_with_gate(
        core: Arc<Mutex<CoreApi>>,
        log_filter_gate: LogFilterGate,
        source: MutationSource,
    ) -> Self {
        let gate_cell = Arc::new(OnceLock::new());
        let _ = gate_cell.set(log_filter_gate);
        Self {
            core,
            index_rebuild_lock: Arc::new(Mutex::new(())),
            last_slow_lock_log_ms: Arc::new(AtomicU64::new(0)),
            log_filter_gate: gate_cell,
            mcp_enabled_gate: Arc::new(OnceLock::new()),
            read_handle: Arc::new(OnceLock::new()),
            source,
            telemetry: Arc::new(LockTelemetryRecorder::new()),
        }
    }

    /// Locks the underlying [`CoreApi`], mapping mutex poisoning to [`CoreBridgeError::StateUnavailable`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError::StateUnavailable`] when the mutex is poisoned.
    pub fn lock_core(&self) -> Result<MutexGuard<'_, CoreApi>, CoreBridgeError> {
        let guard = self
            .core
            .lock()
            .map_err(|_| CoreBridgeError::StateUnavailable)?;
        self.populate_cached_handles(&guard);
        Ok(guard)
    }

    /// Returns true when `server.mcp_enabled` is currently enabled, reading the shared atomic gate
    /// without blocking on [`CoreApi`] and failing closed when the gate cannot yet be observed.
    #[must_use]
    pub fn is_mcp_enabled(&self) -> bool {
        if self.core.is_poisoned() {
            return false;
        }
        self.cached_mcp_enabled_gate()
            .is_some_and(McpEnabledGate::is_enabled)
    }

    /// Returns a point-in-time snapshot of [`CoreBridge`] mutex wait/hold telemetry without locking [`CoreApi`].
    #[must_use]
    pub fn lock_telemetry_snapshot(&self) -> LockTelemetrySnapshotDto {
        self.telemetry.snapshot()
    }

    /// Clears all [`CoreBridge`] lock telemetry counters and rolling windows and returns the fresh snapshot.
    #[must_use]
    pub fn reset_lock_telemetry(&self) -> LockTelemetrySnapshotDto {
        self.telemetry.reset()
    }

    /// Returns a cloned handle to the underlying shared [`Arc<Mutex<CoreApi>>`].
    #[must_use]
    pub fn shared_core(&self) -> Arc<Mutex<CoreApi>> {
        Arc::clone(&self.core)
    }

    /// Returns true when core subsystem diagnostic logging currently accepts `level`,
    /// reading the shared atomic filter gate without blocking on [`CoreApi`].
    #[must_use]
    pub fn should_log_core(&self, level: LogLevel) -> bool {
        if self.core.is_poisoned() {
            return false;
        }
        self.log_filter_gate()
            .is_none_or(|gate| gate.allows_core(level))
    }

    /// Returns true when plugin diagnostic logging currently accepts `level`, reading the shared
    /// atomic filter gate without blocking on [`CoreApi`].
    #[must_use]
    pub fn should_log_plugin(&self, level: LogLevel, allow_crash_bypass: bool) -> bool {
        if self.core.is_poisoned() {
            return false;
        }
        self.log_filter_gate()
            .is_none_or(|gate| gate.allows_plugin(level, allow_crash_bypass))
    }

    /// Returns the [`MutationSource`] attributed to mutating calls executed through this bridge.
    #[must_use]
    pub const fn source(&self) -> MutationSource {
        self.source
    }

    /// Registers a non-blocking observer callback on the managed [`CoreApi`] event bus.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when locking fails or the subscriber cap is reached.
    pub fn subscribe_events(
        &self,
        callback: EventCallback,
    ) -> Result<EventSubscriptionId, CoreBridgeError> {
        self.mutate_core("subscribe_events", |api| api.subscribe_events(callback))
    }

    /// Returns a lightweight clone attributing mutations to `source` while sharing the same [`CoreApi`]
    /// and lock telemetry recorder.
    #[must_use]
    pub fn with_source(&self, source: MutationSource) -> Self {
        Self {
            core: Arc::clone(&self.core),
            index_rebuild_lock: Arc::clone(&self.index_rebuild_lock),
            last_slow_lock_log_ms: Arc::clone(&self.last_slow_lock_log_ms),
            log_filter_gate: Arc::clone(&self.log_filter_gate),
            mcp_enabled_gate: Arc::clone(&self.mcp_enabled_gate),
            read_handle: Arc::clone(&self.read_handle),
            source,
            telemetry: Arc::clone(&self.telemetry),
        }
    }

    /// Serializes [`Self::rebuild_index`] and [`Self::repair_index`] off the [`CoreApi`] mutex.
    pub(super) fn lock_index_rebuild(&self) -> MutexGuard<'_, ()> {
        match self.index_rebuild_lock.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        }
    }

    /// Returns the lazily cached lock-free [`LogFilterGate`], attempting a non-blocking probe
    /// when uninitialized so callers holding [`CoreApi`] on the same thread never deadlock.
    pub(super) fn log_filter_gate(&self) -> Option<&LogFilterGate> {
        if let Some(gate) = self.log_filter_gate.get() {
            return Some(gate);
        }
        if let Ok(core) = self.core.try_lock() {
            self.populate_cached_handles(&core);
        }
        self.log_filter_gate.get()
    }

    /// Returns the lazily cached lock-free [`McpEnabledGate`] via a non-blocking probe.
    pub(super) fn cached_mcp_enabled_gate(&self) -> Option<&McpEnabledGate> {
        if let Some(gate) = self.mcp_enabled_gate.get() {
            return Some(gate);
        }
        if let Ok(core) = self.core.try_lock() {
            self.populate_cached_handles(&core);
        }
        self.mcp_enabled_gate.get()
    }

    /// Populates all lock-free sidecar handles from an already-locked [`CoreApi`].
    fn populate_cached_handles(&self, core: &CoreApi) {
        if self.log_filter_gate.get().is_none() {
            let _ = self.log_filter_gate.set(core.log_filter_gate());
        }
        if self.mcp_enabled_gate.get().is_none() {
            let _ = self.mcp_enabled_gate.set(core.mcp_enabled_gate());
        }
        if self.read_handle.get().is_none() {
            let _ = self.read_handle.set(core.read_handle());
        }
    }

    /// Returns the lazily cached [`CoreReadHandle`] via a non-blocking probe when uninitialized.
    fn read_handle_nonblocking(&self) -> Option<&CoreReadHandle> {
        if let Some(handle) = self.read_handle.get() {
            return Some(handle);
        }
        if let Ok(core) = self.core.try_lock() {
            self.populate_cached_handles(&core);
        }
        self.read_handle.get()
    }

    /// Returns true when core subsystem diagnostic logging currently accepts `Trace` events,
    /// reading the lazily cached atomic filter gate without blocking on [`CoreApi`].
    #[must_use]
    pub(super) fn is_trace_enabled(&self) -> bool {
        if self.core.is_poisoned() {
            return false;
        }
        self.log_filter_gate()
            .is_some_and(|gate| gate.allows_core(LogLevel::Trace))
    }

    /// Executes a mutating [`CoreApi`] operation stamped with `self.source`, recording mutex wait
    /// and hold durations off-lock after releasing the guard.
    pub(super) fn mutate_core<T>(
        &self,
        operation_name: &'static str,
        operation: impl FnOnce(&mut CoreApi) -> Result<T, CoreError>,
    ) -> Result<T, CoreBridgeError> {
        let (outcome, ()) =
            self.mutate_core_with_side_output(operation_name, |api| (operation(api), ()))?;
        outcome
    }

    /// Executes a mutating [`CoreApi`] operation stamped with `self.source` that also produces a
    /// side output `S` (such as deferred off-lock credential clears) even on `Err`, while
    /// reporting the true `Result::is_ok()` status in bridge trace telemetry.
    pub(super) fn mutate_core_with_side_output<T, S>(
        &self,
        operation_name: &'static str,
        operation: impl FnOnce(&mut CoreApi) -> (Result<T, CoreError>, S),
    ) -> Result<(Result<T, CoreBridgeError>, S), CoreBridgeError> {
        let wait_started = Instant::now();
        let mut core = self.lock_core()?;
        let acquired = Instant::now();
        let wait_ns = duration_to_ns(acquired.saturating_duration_since(wait_started));
        let (outcome, side_output) = core.with_mutation_source(self.source, operation);
        drop(core);
        let hold_ns = duration_to_ns(acquired.elapsed());
        let ok = outcome.is_ok();
        self.telemetry
            .record(operation_name, LockAccessKind::Write, wait_ns, hold_ns);
        self.maybe_log_slow_lock(operation_name, LockAccessKind::Write, wait_ns, hold_ns);
        self.maybe_log_bridge_trace(operation_name, LockAccessKind::Write, wait_ns, hold_ns, ok);
        Ok((outcome.map_err(CoreBridgeError::from), side_output))
    }

    /// Executes a read-only [`CoreApi`] operation, recording mutex wait and hold durations
    /// off-lock after releasing the guard so DTO projection runs off-lock.
    pub(super) fn read_core<T>(
        &self,
        operation_name: &'static str,
        operation: impl FnOnce(&CoreApi) -> Result<T, CoreError>,
    ) -> Result<T, CoreBridgeError> {
        let wait_started = Instant::now();
        let core = self.lock_core()?;
        let acquired = Instant::now();
        let wait_ns = duration_to_ns(acquired.saturating_duration_since(wait_started));
        let outcome = operation(&core);
        drop(core);
        let hold_ns = duration_to_ns(acquired.elapsed());
        let ok = outcome.is_ok();
        self.telemetry
            .record(operation_name, LockAccessKind::Read, wait_ns, hold_ns);
        self.maybe_log_slow_lock(operation_name, LockAccessKind::Read, wait_ns, hold_ns);
        self.maybe_log_bridge_trace(operation_name, LockAccessKind::Read, wait_ns, hold_ns, ok);
        Ok(outcome?)
    }

    /// Emits a zero-allocation-when-disabled `Trace` latency record for non-logging bridge calls.
    fn maybe_log_bridge_trace(
        &self,
        operation_name: &'static str,
        access_kind: LockAccessKind,
        wait_ns: u64,
        hold_ns: u64,
        ok: bool,
    ) {
        if is_logging_bridge_operation(operation_name) || !self.is_trace_enabled() {
            return;
        }
        let wait_micros = wait_ns / 1_000;
        let hold_micros = hold_ns / 1_000;
        let total_micros = wait_micros.saturating_add(hold_micros);
        let formatted_ms = format_duration_ms(total_micros);
        let access_label = match access_kind {
            LockAccessKind::ParallelRead => "parallel_read",
            LockAccessKind::Read => "read",
            LockAccessKind::Write => "write",
        };
        let _ = self.log_event_lazy(
            LogLevel::Trace,
            LogSubsystem::Transport,
            "transport.bridge.call",
            None,
            |fields| {
                fields.insert("operation".to_owned(), operation_name.to_owned());
                fields.insert("access_kind".to_owned(), access_label.to_owned());
                fields.insert("wait_us".to_owned(), wait_micros.to_string());
                fields.insert("hold_us".to_owned(), hold_micros.to_string());
                fields.insert("duration_ms".to_owned(), formatted_ms);
                fields.insert("duration_us".to_owned(), total_micros.to_string());
                fields.insert("ok".to_owned(), ok.to_string());
            },
        );
    }

    /// Emits a cooldown-throttled `WARN` log when a non-logging `CoreApi` mutex wait or hold
    /// exceeds slow-lock thresholds, short-circuiting lock-free when logging is disabled.
    fn maybe_log_slow_lock(
        &self,
        operation_name: &'static str,
        access_kind: LockAccessKind,
        wait_ns: u64,
        hold_ns: u64,
    ) {
        if wait_ns < SLOW_LOCK_WAIT_THRESHOLD_NS && hold_ns < SLOW_LOCK_HOLD_THRESHOLD_NS {
            return;
        }
        if is_logging_bridge_operation(operation_name) || !self.should_log_core(LogLevel::Warn) {
            return;
        }
        let now_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| {
                u64::try_from(duration.as_millis()).unwrap_or(u64::MAX)
            });
        let previous_ms = self.last_slow_lock_log_ms.load(Ordering::Relaxed);
        if now_ms.saturating_sub(previous_ms) < SLOW_LOCK_LOG_COOLDOWN_MS {
            return;
        }
        if self
            .last_slow_lock_log_ms
            .compare_exchange(previous_ms, now_ms, Ordering::Relaxed, Ordering::Relaxed)
            .is_err()
        {
            return;
        }
        let wait_millis = wait_ns / 1_000_000;
        let hold_millis = hold_ns / 1_000_000;
        let access_label = match access_kind {
            LockAccessKind::ParallelRead => "parallel_read",
            LockAccessKind::Read => "read",
            LockAccessKind::Write => "write",
        };
        let _ = self.log_event_lazy(
            LogLevel::Warn,
            LogSubsystem::Transport,
            "transport.bridge.slow_lock",
            None,
            |fields| {
                fields.insert("operation".to_owned(), operation_name.to_owned());
                fields.insert("access_kind".to_owned(), access_label.to_owned());
                fields.insert("wait_ms".to_owned(), wait_millis.to_string());
                fields.insert("hold_ms".to_owned(), hold_millis.to_string());
            },
        );
    }

    /// Executes a decoupled read operation in parallel via [`CoreReadHandle`] without acquiring
    /// the single-writer [`CoreApi`] mutex, recording synchronization wait and `0` writer-lock hold
    /// time under [`LockAccessKind::ParallelRead`].
    ///
    /// Falls back once to [`Self::read_core`] only if constructed via [`Self::from_shared`] and the
    /// writer mutex is actively held before the first probe populates `read_handle`.
    pub(super) fn read_parallel<T>(
        &self,
        operation_name: &'static str,
        parallel_operation: impl FnOnce(&CoreReadSession) -> Result<T, CoreError>,
        fallback_operation: impl FnOnce(&CoreApi) -> Result<T, CoreError>,
    ) -> Result<T, CoreBridgeError> {
        if self.core.is_poisoned() {
            return Err(CoreBridgeError::StateUnavailable);
        }
        if let Some(handle) = self.read_handle_nonblocking() {
            let trace_span = PerfTraceSpan::start_if(
                !is_logging_bridge_operation(operation_name) && self.is_trace_enabled(),
            );
            let session = handle.begin_read();
            let outcome = parallel_operation(&session);
            let wait_ns = session.sync_wait_ns();
            let ok = outcome.is_ok();
            self.telemetry
                .record(operation_name, LockAccessKind::ParallelRead, wait_ns, 0);
            trace_span.finish_with(|elapsed_micros, formatted_ms| {
                let wait_micros = wait_ns / 1_000;
                let _ = self.log_event_lazy(
                    LogLevel::Trace,
                    LogSubsystem::Transport,
                    "transport.bridge.call",
                    None,
                    |fields| {
                        fields.insert("operation".to_owned(), operation_name.to_owned());
                        fields.insert("access_kind".to_owned(), "parallel_read".to_owned());
                        fields.insert("wait_us".to_owned(), wait_micros.to_string());
                        fields.insert("hold_us".to_owned(), "0".to_owned());
                        fields.insert("duration_ms".to_owned(), formatted_ms);
                        fields.insert("duration_us".to_owned(), elapsed_micros.to_string());
                        fields.insert("ok".to_owned(), ok.to_string());
                    },
                );
            });
            return Ok(outcome?);
        }
        self.read_core(operation_name, fallback_operation)
    }
}

/// Returns `true` for bridge operations that read or write logs, preventing recursive slow-lock logging.
fn is_logging_bridge_operation(operation_name: &str) -> bool {
    operation_name.starts_with("log_")
        || operation_name.starts_with("plugin_log")
        || operation_name.starts_with("plugin_get_log")
        || matches!(
            operation_name,
            "clear_logs"
                | "get_logs"
                | "plugin_clear_logs"
                | "plugin_list_log_files"
                | "plugin_read_log_file"
                | "plugin_resolve_log_directory"
        )
}

/// Error returned when acquiring the shared [`CoreApi`] lock fails or a core operation errors.
#[derive(Debug)]
pub enum CoreBridgeError {
    /// Domain error propagated from `stratomicon-core`.
    Core(CoreError),
    /// Shared [`CoreApi`] mutex was poisoned and cannot be locked.
    StateUnavailable,
}

impl CoreBridgeError {
    /// Returns a stable machine-readable error code safe to expose across transport boundaries.
    #[must_use]
    pub const fn code(&self) -> &'static str {
        match self {
            Self::Core(error) => error.code(),
            Self::StateUnavailable => "state_unavailable",
        }
    }

    /// Returns a sanitized Sentence-case message safe to expose across transport boundaries.
    #[must_use]
    pub const fn public_message(&self) -> &'static str {
        match self {
            Self::Core(error) => error.public_message(),
            Self::StateUnavailable => "Core runtime state is unavailable.",
        }
    }
}

impl Display for CoreBridgeError {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        match self {
            Self::Core(error) => Display::fmt(error, formatter),
            Self::StateUnavailable => formatter.write_str("Core runtime state is unavailable."),
        }
    }
}

impl Error for CoreBridgeError {
    fn source(&self) -> Option<&(dyn Error + 'static)> {
        match self {
            Self::Core(error) => Some(error),
            Self::StateUnavailable => None,
        }
    }
}

impl From<CoreError> for CoreBridgeError {
    fn from(error: CoreError) -> Self {
        Self::Core(error)
    }
}

#[cfg(test)]
mod tests {
    use std::sync::mpsc;
    use std::thread;
    use std::time::Duration;

    use stratomicon_core::RuntimeMode;

    use super::*;

    #[test]
    fn core_bridge_reports_runtime_status_and_handles_poisoned_mutex() {
        let bridge = CoreBridge::new(RuntimeMode::LocalVault, MutationSource::Ui);
        let status = bridge.get_runtime_status().expect("runtime status");
        assert_eq!(status.application_name, "Stratomicon");
        assert_eq!(status.vault_state, "closed");

        let mcp_bridge = bridge.with_source(MutationSource::Mcp);
        assert_eq!(mcp_bridge.source(), MutationSource::Mcp);

        let shared = bridge.shared_core();
        let handle = thread::spawn(move || {
            let guard = shared.lock().expect("lock before poison");
            assert!(
                guard.get_runtime_status().vault_path.is_some(),
                "intentional failure while holding lock to poison state"
            );
        });
        assert!(handle.join().is_err(), "poisoning thread must abort");

        let error = bridge
            .get_runtime_status()
            .expect_err("poisoned lock must fail");
        assert!(matches!(error, CoreBridgeError::StateUnavailable));
        assert!(error.source().is_none());
        assert_eq!(error.to_string(), "Core runtime state is unavailable.");
    }

    #[test]
    fn from_shared_succeeds_while_core_mutex_is_held_on_same_and_other_threads() {
        let shared = Arc::new(Mutex::new(CoreApi::new(RuntimeMode::LocalVault)));
        let guard = shared.lock().expect("hold CoreApi mutex on current thread");

        // Must never acquire CoreApi mutex on the same thread during construction.
        let same_thread_bridge = CoreBridge::from_shared(Arc::clone(&shared), MutationSource::Ui);
        assert_eq!(same_thread_bridge.source(), MutationSource::Ui);
        // Non-blocking fallback when gate has not yet been initialized under a held mutex.
        assert!(same_thread_bridge.should_log_core(LogLevel::Info));

        // Must also construct immediately from another thread while the lock is held here.
        let (sender, receiver) = mpsc::channel();
        let cloned = Arc::clone(&shared);
        let worker = thread::spawn(move || {
            let bridge = CoreBridge::from_shared(cloned, MutationSource::Api);
            let _ = sender.send(bridge.source());
        });
        let outcome = receiver.recv_timeout(Duration::from_millis(250));
        drop(guard);
        worker.join().expect("join construction thread");
        assert_eq!(
            outcome,
            Ok(MutationSource::Api),
            "from_shared must construct without waiting for CoreApi mutex"
        );

        // Once unlocked, lazy initialization populates the shared atomic gate lock-free.
        assert!(!same_thread_bridge.should_log_core(LogLevel::Info));
        let _held_again = shared.lock().expect("re-lock CoreApi mutex");
        assert!(!same_thread_bridge.should_log_core(LogLevel::Info));
    }

    #[test]
    fn core_bridge_records_concurrent_lock_wait_hold_and_resets_cleanly() {
        let bridge = CoreBridge::new(RuntimeMode::LocalVault, MutationSource::Ui);
        let mcp_bridge = bridge.with_source(MutationSource::Mcp);
        let _ = bridge.get_runtime_status().expect("initial status");
        let _ = mcp_bridge.clear_logs().expect("write op");

        let held_guard = bridge.lock_core().expect("hold mutex to induce contention");
        let (ready_sender, ready_receiver) = mpsc::channel();
        let contender = mcp_bridge.clone();
        let worker = thread::spawn(move || {
            let _ = ready_sender.send(());
            let _ = contender
                .get_runtime_status()
                .expect("contended status read");
        });
        ready_receiver
            .recv_timeout(Duration::from_secs(2))
            .expect("contender thread must signal readiness before lock wait");
        thread::sleep(Duration::from_millis(25));
        drop(held_guard);
        worker.join().expect("join contender");

        let snapshot = bridge.lock_telemetry_snapshot();
        assert_eq!(snapshot.overall.count, 3);
        assert_eq!(snapshot.reads.count, 2);
        assert_eq!(snapshot.writes.count, 1);
        assert!(
            snapshot.reads.wait_over_5ms_count >= 1,
            "contended read must trip the >5ms contention counter: {snapshot:?}"
        );
        assert!(
            snapshot.reads.max_wait_ms >= 5.0,
            "contended read max_wait_ms must reflect lock hold delay"
        );
        assert!(snapshot
            .operations
            .iter()
            .any(|entry| entry.operation == "get_runtime_status" && entry.access_kind == "read"));
        assert!(snapshot
            .operations
            .iter()
            .any(|entry| entry.operation == "clear_logs" && entry.access_kind == "write"));

        let reset_snapshot = bridge.reset_lock_telemetry();
        assert_eq!(reset_snapshot.overall.count, 0);
        assert_eq!(reset_snapshot.operations, Vec::new());
    }

    #[test]
    fn core_bridge_is_mcp_enabled_reads_atomic_gate_off_lock_and_tracks_settings_changes() {
        let bridge = CoreBridge::new(RuntimeMode::LocalVault, MutationSource::Ui);
        let shared_mcp_bridge = bridge.with_source(MutationSource::Mcp);
        assert!(bridge.is_mcp_enabled());
        assert!(shared_mcp_bridge.is_mcp_enabled());

        let scope = crate::SettingsScopeDto {
            kind: "global".to_owned(),
            name: "server".to_owned(),
        };
        let _ = bridge
            .settings_set(crate::SettingsSetRequestDto {
                bucket: "device".to_owned(),
                expected_vault_epoch: None,
                key: "mcp_enabled".to_owned(),
                scope: scope.clone(),
                value: serde_json::json!(false),
            })
            .expect("disable mcp_enabled");

        // Must read the updated atomic gate without locking CoreApi.
        let held_guard = bridge.lock_core().expect("hold CoreApi mutex");
        assert!(!bridge.is_mcp_enabled());
        assert!(!shared_mcp_bridge.is_mcp_enabled());
        drop(held_guard);

        let _ = bridge
            .settings_remove(crate::SettingsRemoveRequestDto {
                bucket: "device".to_owned(),
                expected_vault_epoch: None,
                key: "mcp_enabled".to_owned(),
                scope,
            })
            .expect("reset mcp_enabled to default true");
        let held_again = bridge.lock_core().expect("hold CoreApi mutex again");
        assert!(bridge.is_mcp_enabled());
        assert!(shared_mcp_bridge.is_mcp_enabled());
        drop(held_again);
    }

    #[test]
    fn from_shared_is_mcp_enabled_fails_closed_when_uninitialized_and_contended() {
        let shared = Arc::new(Mutex::new(CoreApi::new(RuntimeMode::LocalVault)));
        let server_scope = stratomicon_core::SettingsScope::global("server").expect("server scope");
        let device_opts =
            stratomicon_core::SettingsWriteOptions::new(stratomicon_core::SettingsBucket::Device);
        {
            let mut core = shared.lock().expect("lock core");
            core.settings_set(
                &server_scope,
                "mcp_enabled",
                stratomicon_core::SettingsValue::Bool(false),
                device_opts,
            )
            .expect("disable server.mcp_enabled");
        }

        // Hold CoreApi mutex to simulate a concurrent vault open, index repair, or sync step.
        let held_disabled = shared.lock().expect("hold mutex while mcp disabled");
        let bridge = CoreBridge::from_shared(Arc::clone(&shared), MutationSource::Api);
        assert!(
            !bridge.is_mcp_enabled(),
            "is_mcp_enabled must fail closed when server.mcp_enabled is false and mutex is held"
        );
        drop(held_disabled);

        // Once unlocked, lazy probe caches the atomic gate and preserves disabled state.
        assert!(!bridge.is_mcp_enabled());

        // Re-enable server.mcp_enabled and verify cached gate observes true even while locked,
        // whereas a brand-new uninitialized bridge under contention still fails closed until probed.
        {
            let mut core = shared.lock().expect("lock core to re-enable mcp");
            core.settings_remove(&server_scope, "mcp_enabled", device_opts)
                .expect("reset server.mcp_enabled");
        }
        let held_enabled = shared.lock().expect("hold mutex while mcp enabled");
        assert!(bridge.is_mcp_enabled());
        let uninitialized = CoreBridge::from_shared(Arc::clone(&shared), MutationSource::Api);
        assert!(
            !uninitialized.is_mcp_enabled(),
            "uninitialized bridge under contention must fail closed until gate is observed"
        );
        drop(held_enabled);
        assert!(uninitialized.is_mcp_enabled());
    }
}
