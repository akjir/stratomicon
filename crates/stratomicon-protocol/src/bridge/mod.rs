// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Shared thread-safe [`CoreBridge`] wrapping `Arc<Mutex<CoreApi>>` and projecting domain results
//! into `stratomicon-protocol` wire DTOs for both `stratomicon-app` and `stratomicon-server`.

mod config_logs;
mod entities;
mod files;
mod plugins;
mod vault;
mod workspace_state;

use std::error::Error;
use std::fmt::{Display, Formatter, Result as FmtResult};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};

use stratomicon_core::{
    CoreApi, CoreError, EventCallback, EventSubscriptionId, LogFilterGate, LogLevel,
    MutationSource, RuntimeMode,
};

/// Shared transport-agnostic adapter delegating synchronized DTO operations to [`CoreApi`].
#[derive(Clone)]
pub struct CoreBridge {
    core: Arc<Mutex<CoreApi>>,
    log_filter_gate: Arc<OnceLock<LogFilterGate>>,
    source: MutationSource,
}

impl CoreBridge {
    /// Creates a new isolated [`CoreBridge`] backed by an owned [`CoreApi`].
    #[must_use]
    pub fn new(mode: RuntimeMode, source: MutationSource) -> Self {
        let api = CoreApi::new(mode);
        let log_filter_gate = api.log_filter_gate();
        Self::from_shared_with_gate(Arc::new(Mutex::new(api)), log_filter_gate, source)
    }

    /// Creates a [`CoreBridge`] sharing an existing synchronized [`CoreApi`] handle without
    /// acquiring the [`CoreApi`] mutex during construction.
    #[must_use]
    pub fn from_shared(core: Arc<Mutex<CoreApi>>, source: MutationSource) -> Self {
        Self {
            core,
            log_filter_gate: Arc::new(OnceLock::new()),
            source,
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
            log_filter_gate: gate_cell,
            source,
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
        if self.log_filter_gate.get().is_none() {
            let _ = self.log_filter_gate.set(guard.log_filter_gate());
        }
        Ok(guard)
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
        self.mutate_core(|api| api.subscribe_events(callback))
    }

    /// Returns a lightweight clone attributing mutations to `source` while sharing the same [`CoreApi`].
    #[must_use]
    pub fn with_source(&self, source: MutationSource) -> Self {
        Self {
            core: Arc::clone(&self.core),
            log_filter_gate: Arc::clone(&self.log_filter_gate),
            source,
        }
    }

    /// Returns the lazily cached lock-free [`LogFilterGate`], attempting a non-blocking probe
    /// when uninitialized so callers holding [`CoreApi`] on the same thread never deadlock.
    pub(super) fn log_filter_gate(&self) -> Option<&LogFilterGate> {
        if let Some(gate) = self.log_filter_gate.get() {
            return Some(gate);
        }
        if let Ok(core) = self.core.try_lock() {
            let _ = self.log_filter_gate.set(core.log_filter_gate());
        }
        self.log_filter_gate.get()
    }

    /// Executes a mutating [`CoreApi`] operation stamped with `self.source`, releasing the mutex
    /// before returning so DTO projection runs off-lock.
    pub(super) fn mutate_core<T>(
        &self,
        operation: impl FnOnce(&mut CoreApi) -> Result<T, CoreError>,
    ) -> Result<T, CoreBridgeError> {
        let mut core = self.lock_core()?;
        Ok(core.with_mutation_source(self.source, operation)?)
    }

    /// Executes a read-only [`CoreApi`] operation, releasing the mutex before returning so DTO
    /// projection runs off-lock.
    pub(super) fn read_core<T>(
        &self,
        operation: impl FnOnce(&CoreApi) -> Result<T, CoreError>,
    ) -> Result<T, CoreBridgeError> {
        let core = self.lock_core()?;
        Ok(operation(&core)?)
    }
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
}
