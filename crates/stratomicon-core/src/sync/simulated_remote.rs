// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Deterministic, thread-safe in-memory [`SyncRemote`] simulator with strong content/version
//! `ETags`, per-device offline simulation, write/read fault injection, payload corruption, and
//! point-in-time backup snapshot capture/restore.

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::sync::{Arc, Mutex, MutexGuard};

use stratomicon_library::{sha256_hex, NomUtcTimestamp};

use crate::clock::{SimulatedClock, SyncClock};
use crate::sync::remote::{
    is_allowed_shared_settings_remote_path, validate_remote_path, PutCondition, RemoteError,
    RemoteEtag, RemoteObject, RemoteObjectMeta, SyncRemote, MAX_REMOTE_OBJECTS,
    MAX_REMOTE_OBJECT_BYTES,
};

/// Default initial UTC timestamp when constructing a standalone simulated remote clock.
const DEFAULT_REMOTE_INITIAL_UTC: NomUtcTimestamp = NomUtcTimestamp {
    day: 1,
    hour: 0,
    minute: 0,
    month: 1,
    second: 0,
    year: 2026,
};

/// Maximum number of recorded audit log entries retained by [`SimulatedRemote`].
const MAX_OPERATION_LOG_ENTRIES: usize = 8_192;

/// Injected read fault mode triggered on the next matching [`SyncRemote::get_object`] call.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum ReadFailureMode {
    /// Fails the read with a sanitized [`RemoteError::Io`] error.
    IoError {
        /// Sanitized error message returned to the caller.
        message: String,
    },
    /// Fails the read with [`RemoteError::Unavailable`].
    NetworkDrop,
    /// Returns a truncated byte prefix of at most `max_bytes`, simulating an interrupted download.
    TruncatedDownload {
        /// Maximum number of leading bytes delivered before the stream cuts off.
        max_bytes: usize,
    },
}

/// High-level operation type recorded in [`RemoteOperationRecord`].
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub enum RemoteOperationKind {
    /// `SyncRemote::delete_object`.
    Delete,
    /// `SyncRemote::get_object`.
    Get,
    /// `SyncRemote::list_objects`.
    List,
    /// `SyncRemote::put_object`.
    Put,
}

/// Deterministic audit entry describing one call observed by [`SimulatedRemote`].
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RemoteOperationRecord {
    /// Optional device identifier for calls routed through [`SimulatedDeviceRemote`].
    pub device_id: Option<String>,
    /// Optional error or outcome detail when an operation failed or injected a fault.
    pub detail: Option<String>,
    /// Kind of [`SyncRemote`] operation invoked.
    pub kind: RemoteOperationKind,
    /// Target relative object path (`None` for `list_objects`).
    pub path: Option<String>,
    /// True when the remote operation completed without returning an error.
    pub succeeded: bool,
}

/// Point-in-time snapshot of all objects and metadata stored in [`SimulatedRemote`].
///
/// Captured via [`SimulatedRemote::capture_remote_snapshot`] and replayed via
/// [`SimulatedRemote::restore_remote_snapshot`] to deterministically simulate restoring an older
/// server backup.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RemoteSnapshot {
    objects: BTreeMap<String, StoredRemoteObject>,
    snapshot_revision: u64,
    write_sequence: u64,
}

impl RemoteSnapshot {
    /// Returns the number of remote objects captured inside this backup snapshot.
    #[must_use]
    pub fn object_count(&self) -> usize {
        self.objects.len()
    }

    /// Returns the remote write sequence number active when this snapshot was captured.
    #[must_use]
    pub const fn write_sequence(&self) -> u64 {
        self.write_sequence
    }
}

/// Injected write fault mode triggered on the next matching `put_object` or `delete_object` call.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum WriteFailureMode {
    /// Aborts the write mid-transfer with [`RemoteError::InterruptedWrite`] without mutating the
    /// remote store (atomic remote behavior).
    AbortedUpload {
        /// Simulated byte count transferred before the abort occurred.
        partial_bytes: usize,
    },
    /// Fails the write with a sanitized [`RemoteError::Io`] error without mutating remote state.
    IoError {
        /// Sanitized error message returned to the caller.
        message: String,
    },
    /// Fails the write with [`RemoteError::Unavailable`] without mutating remote state.
    NetworkDrop,
    /// Simulates a concurrent publication race by returning [`RemoteError::PreconditionFailed`]
    /// without mutating remote state.
    PreconditionFailed,
    /// Simulates a non-atomic remote server that persists only `max_bytes` truncated payload bytes
    /// and then aborts with [`RemoteError::InterruptedWrite`].
    TruncatedCommit {
        /// Maximum number of leading bytes left behind on the remote object.
        max_bytes: usize,
    },
}

/// Device-scoped handle onto a shared [`SimulatedRemote`] implementing [`SyncRemote`].
///
/// Enforces per-device offline status (`set_offline(device_id, true)`) and per-device fault queues
/// transparently without leaking simulator device IDs onto the [`SyncRemote`] trait.
#[derive(Clone)]
pub struct SimulatedDeviceRemote {
    device_id: String,
    remote: SimulatedRemote,
}

impl SimulatedDeviceRemote {
    /// Returns the device identifier associated with this remote client handle.
    #[must_use]
    pub fn device_id(&self) -> &str {
        self.device_id.as_str()
    }
}

impl SyncRemote for SimulatedDeviceRemote {
    fn list_objects(&self) -> Result<Vec<RemoteObjectMeta>, RemoteError> {
        self.remote.list_objects_for(Some(self.device_id.as_str()))
    }

    fn list_shared_settings_objects(&self) -> Result<Vec<RemoteObjectMeta>, RemoteError> {
        self.remote
            .list_shared_settings_objects_for(Some(self.device_id.as_str()))
    }

    fn get_object(&self, path: &str) -> Result<Option<RemoteObject>, RemoteError> {
        self.remote
            .get_object_for(Some(self.device_id.as_str()), path)
    }

    fn head_object(&self, path: &str) -> Result<Option<RemoteObjectMeta>, RemoteError> {
        self.remote
            .head_object_for(Some(self.device_id.as_str()), path)
    }

    fn put_object(
        &self,
        path: &str,
        bytes: &[u8],
        condition: PutCondition,
    ) -> Result<RemoteEtag, RemoteError> {
        self.remote
            .put_object_for(Some(self.device_id.as_str()), path, bytes, &condition)
    }

    fn delete_object(&self, path: &str, expected_etag: &RemoteEtag) -> Result<(), RemoteError> {
        self.remote
            .delete_object_for(Some(self.device_id.as_str()), path, expected_etag)
    }

    fn sync_generation(&self) -> Result<Option<u64>, RemoteError> {
        self.remote
            .sync_generation_for(Some(self.device_id.as_str()))
    }
}

/// Deterministic, thread-safe in-memory [`SyncRemote`] implementation with fault injection and
/// backup snapshot capture/restore.
#[derive(Clone)]
pub struct SimulatedRemote {
    clock: Arc<dyn SyncClock>,
    state: Arc<Mutex<SimulatedRemoteState>>,
}

impl SimulatedRemote {
    /// Creates an empty deterministic [`SimulatedRemote`] driven by `clock`.
    #[must_use]
    pub fn new(clock: Arc<dyn SyncClock>) -> Self {
        Self {
            clock,
            state: Arc::new(Mutex::new(SimulatedRemoteState::default())),
        }
    }

    /// Creates an empty deterministic [`SimulatedRemote`] backed by an internal [`SimulatedClock`]
    /// initialized to `2026-01-01T00:00:00Z`.
    #[must_use]
    pub fn with_default_clock() -> Self {
        Self::new(Arc::new(SimulatedClock::new(DEFAULT_REMOTE_INITIAL_UTC)))
    }

    /// Captures a complete point-in-time backup snapshot of all objects and `ETags` on this remote.
    ///
    /// # Errors
    ///
    /// Returns [`RemoteError::Unavailable`] if the internal state lock is poisoned.
    pub fn capture_remote_snapshot(&self) -> Result<RemoteSnapshot, RemoteError> {
        let state = self.lock_state()?;
        Ok(RemoteSnapshot {
            objects: state.objects.clone(),
            snapshot_revision: state.snapshot_revision,
            write_sequence: state.write_sequence,
        })
    }

    /// Clears the recorded operation audit log.
    ///
    /// # Errors
    ///
    /// Returns [`RemoteError::Unavailable`] if the internal state lock is poisoned.
    pub fn clear_operation_log(&self) -> Result<(), RemoteError> {
        let mut state = self.lock_state()?;
        state.operation_log.clear();
        Ok(())
    }

    /// Directly injects corrupted or truncated raw bytes at `path`, advancing the object's `ETag`
    /// as if corruption occurred on the server or during an unverified transfer.
    ///
    /// # Errors
    ///
    /// Returns [`RemoteError`] if `path` is invalid, `bytes` exceeds [`MAX_REMOTE_OBJECT_BYTES`],
    /// or the remote state lock is poisoned.
    pub fn corrupt_remote_object(
        &self,
        path: &str,
        bytes: Vec<u8>,
    ) -> Result<RemoteEtag, RemoteError> {
        let normalized_path = validate_remote_path(path)?;
        if bytes.len() > MAX_REMOTE_OBJECT_BYTES {
            return Err(RemoteError::LimitExceeded {
                limit: MAX_REMOTE_OBJECT_BYTES,
                path: normalized_path,
            });
        }
        let mut state = self.lock_state()?;
        if !state.objects.contains_key(&normalized_path)
            && state.objects.len() >= MAX_REMOTE_OBJECTS
        {
            return Err(RemoteError::LimitExceeded {
                limit: MAX_REMOTE_OBJECTS,
                path: normalized_path,
            });
        }
        let next_sequence = state.next_write_sequence();
        let etag = compute_deterministic_etag(&bytes, next_sequence);
        let size_bytes = u64::try_from(bytes.len()).unwrap_or(u64::MAX);
        state.objects.insert(
            normalized_path.clone(),
            StoredRemoteObject {
                bytes,
                etag: etag.clone(),
                modified_utc: self.clock.now_utc(),
                size_bytes,
            },
        );
        state.record_operation(RemoteOperationRecord {
            device_id: None,
            detail: Some("corrupt_remote_object".to_owned()),
            kind: RemoteOperationKind::Put,
            path: Some(normalized_path),
            succeeded: true,
        });
        Ok(etag)
    }

    /// Returns a [`SimulatedDeviceRemote`] bound to `device_id` sharing this remote store.
    #[must_use]
    pub fn device_client(&self, device_id: impl Into<String>) -> SimulatedDeviceRemote {
        SimulatedDeviceRemote {
            device_id: device_id.into(),
            remote: self.clone(),
        }
    }

    /// Queues a single-shot read fault for the next `get_object` call from any device.
    ///
    /// # Errors
    ///
    /// Returns [`RemoteError::Unavailable`] if the internal state lock is poisoned.
    pub fn inject_next_read_failure(&self, mode: ReadFailureMode) -> Result<(), RemoteError> {
        let mut state = self.lock_state()?;
        state.global_read_failures.push_back(mode);
        Ok(())
    }

    /// Queues a single-shot read fault for the next `get_object` call from `device_id`.
    ///
    /// # Errors
    ///
    /// Returns [`RemoteError::Unavailable`] if the internal state lock is poisoned.
    pub fn inject_next_read_failure_for_device(
        &self,
        device_id: &str,
        mode: ReadFailureMode,
    ) -> Result<(), RemoteError> {
        let mut state = self.lock_state()?;
        state
            .device_read_failures
            .entry(device_id.to_owned())
            .or_default()
            .push_back(mode);
        Ok(())
    }

    /// Queues a single-shot write fault for the next `put_object` or `delete_object` call from any device.
    ///
    /// # Errors
    ///
    /// Returns [`RemoteError::Unavailable`] if the internal state lock is poisoned.
    pub fn inject_next_write_failure(&self, mode: WriteFailureMode) -> Result<(), RemoteError> {
        let mut state = self.lock_state()?;
        state.global_write_failures.push_back(mode);
        Ok(())
    }

    /// Queues a single-shot write fault for the next `put_object` or `delete_object` call from `device_id`.
    ///
    /// # Errors
    ///
    /// Returns [`RemoteError::Unavailable`] if the internal state lock is poisoned.
    pub fn inject_next_write_failure_for_device(
        &self,
        device_id: &str,
        mode: WriteFailureMode,
    ) -> Result<(), RemoteError> {
        let mut state = self.lock_state()?;
        state
            .device_write_failures
            .entry(device_id.to_owned())
            .or_default()
            .push_back(mode);
        Ok(())
    }

    /// Returns `true` when `device_id` is currently marked offline.
    ///
    /// # Errors
    ///
    /// Returns [`RemoteError::Unavailable`] if the internal state lock is poisoned.
    pub fn is_offline(&self, device_id: &str) -> Result<bool, RemoteError> {
        let state = self.lock_state()?;
        Ok(state.offline_devices.contains(device_id))
    }

    /// Returns a cloned snapshot of the deterministic remote operation audit log.
    ///
    /// # Errors
    ///
    /// Returns [`RemoteError::Unavailable`] if the internal state lock is poisoned.
    pub fn operation_log(&self) -> Result<Vec<RemoteOperationRecord>, RemoteError> {
        let state = self.lock_state()?;
        Ok(state.operation_log.clone())
    }

    /// Restores the remote store to a previously captured [`RemoteSnapshot`], simulating a server
    /// backup rollback.
    ///
    /// # Errors
    ///
    /// Returns [`RemoteError::Unavailable`] if the internal state lock is poisoned.
    pub fn restore_remote_snapshot(&self, snapshot: &RemoteSnapshot) -> Result<(), RemoteError> {
        let mut state = self.lock_state()?;
        state.objects = snapshot.objects.clone();
        state.write_sequence = snapshot.write_sequence;
        state.snapshot_revision = snapshot.snapshot_revision;
        state.restore_count = state.restore_count.saturating_add(1);
        Ok(())
    }

    /// Returns how many times [`Self::restore_remote_snapshot`] has been executed on this remote.
    ///
    /// # Errors
    ///
    /// Returns [`RemoteError::Unavailable`] if the internal state lock is poisoned.
    pub fn restore_count(&self) -> Result<u64, RemoteError> {
        let state = self.lock_state()?;
        Ok(state.restore_count)
    }

    /// Sets the offline connectivity flag for `device_id`.
    ///
    /// # Errors
    ///
    /// Returns [`RemoteError::Unavailable`] if the internal state lock is poisoned.
    pub fn set_offline(&self, device_id: &str, offline: bool) -> Result<(), RemoteError> {
        let mut state = self.lock_state()?;
        if offline {
            state.offline_devices.insert(device_id.to_owned());
        } else {
            state.offline_devices.remove(device_id);
        }
        Ok(())
    }

    /// Returns the current remote write sequence counter (regresses when an older snapshot is restored).
    ///
    /// # Errors
    ///
    /// Returns [`RemoteError::Unavailable`] if the internal state lock is poisoned.
    pub fn write_sequence(&self) -> Result<u64, RemoteError> {
        let state = self.lock_state()?;
        Ok(state.write_sequence)
    }

    /// Returns the remote write sequence generation after enforcing device online status.
    fn sync_generation_for(&self, device_id: Option<&str>) -> Result<Option<u64>, RemoteError> {
        let state = self.lock_state()?;
        check_device_online(&state, device_id)?;
        Ok(Some(state.write_sequence))
    }

    /// Executes CAS-protected deletion on behalf of an optional `device_id`.
    fn delete_object_for(
        &self,
        device_id: Option<&str>,
        path: &str,
        expected_etag: &RemoteEtag,
    ) -> Result<(), RemoteError> {
        let normalized_path = validate_remote_path(path)?;
        let mut state = self.lock_state()?;
        if let Err(error) = check_device_online(&state, device_id) {
            return state.fail_op(
                device_id,
                RemoteOperationKind::Delete,
                Some(normalized_path),
                error,
            );
        }

        if let Some(failure_mode) = state.take_write_failure(device_id) {
            let error = match failure_mode {
                WriteFailureMode::AbortedUpload { partial_bytes }
                | WriteFailureMode::TruncatedCommit {
                    max_bytes: partial_bytes,
                } => RemoteError::InterruptedWrite {
                    bytes_written: partial_bytes,
                    path: normalized_path.clone(),
                },
                WriteFailureMode::IoError { message } => RemoteError::Io { message },
                WriteFailureMode::NetworkDrop => RemoteError::Unavailable {
                    message: "injected network drop during delete".to_owned(),
                },
                WriteFailureMode::PreconditionFailed => RemoteError::PreconditionFailed {
                    actual: state
                        .objects
                        .get(&normalized_path)
                        .map(|entry| entry.etag.clone()),
                    expected: Some(expected_etag.clone()),
                    path: normalized_path.clone(),
                },
            };
            return state.fail_op(
                device_id,
                RemoteOperationKind::Delete,
                Some(normalized_path),
                error,
            );
        }

        let current_etag = state
            .objects
            .get(&normalized_path)
            .map(|entry| entry.etag.clone());
        if current_etag.as_ref() != Some(expected_etag) {
            let error = RemoteError::PreconditionFailed {
                actual: current_etag,
                expected: Some(expected_etag.clone()),
                path: normalized_path.clone(),
            };
            return state.fail_op(
                device_id,
                RemoteOperationKind::Delete,
                Some(normalized_path),
                error,
            );
        }

        state.objects.remove(&normalized_path);
        let _ = state.next_write_sequence();
        state.record_operation(RemoteOperationRecord {
            device_id: device_id.map(str::to_owned),
            detail: None,
            kind: RemoteOperationKind::Delete,
            path: Some(normalized_path),
            succeeded: true,
        });
        Ok(())
    }

    /// Probes object metadata without transferring body bytes or triggering read-body fault queues.
    fn head_object_for(
        &self,
        device_id: Option<&str>,
        path: &str,
    ) -> Result<Option<RemoteObjectMeta>, RemoteError> {
        let normalized_path = validate_remote_path(path)?;
        let state = self.lock_state()?;
        if let Some(id) = device_id {
            if state.offline_devices.contains(id) {
                return Err(RemoteError::Offline {
                    device_id: Some(id.to_owned()),
                });
            }
        }
        Ok(state
            .objects
            .get(&normalized_path)
            .map(|stored| stored.to_meta(&normalized_path)))
    }

    /// Lists all allowlisted synced shared settings objects on behalf of an optional `device_id`.
    fn list_shared_settings_objects_for(
        &self,
        device_id: Option<&str>,
    ) -> Result<Vec<RemoteObjectMeta>, RemoteError> {
        let state = self.lock_state()?;
        if let Some(id) = device_id {
            if state.offline_devices.contains(id) {
                return Err(RemoteError::Offline {
                    device_id: Some(id.to_owned()),
                });
            }
        }
        Ok(state
            .objects
            .iter()
            .filter(|(path, _)| is_allowed_shared_settings_remote_path(path))
            .map(|(path, stored)| stored.to_meta(path))
            .collect())
    }

    /// Executes object retrieval on behalf of an optional `device_id`.
    fn get_object_for(
        &self,
        device_id: Option<&str>,
        path: &str,
    ) -> Result<Option<RemoteObject>, RemoteError> {
        let normalized_path = validate_remote_path(path)?;
        let mut state = self.lock_state()?;
        if let Err(error) = check_device_online(&state, device_id) {
            return state.fail_op(
                device_id,
                RemoteOperationKind::Get,
                Some(normalized_path),
                error,
            );
        }

        if let Some(failure_mode) = state.take_read_failure(device_id) {
            match failure_mode {
                ReadFailureMode::IoError { message } => {
                    return state.fail_op(
                        device_id,
                        RemoteOperationKind::Get,
                        Some(normalized_path),
                        RemoteError::Io { message },
                    );
                }
                ReadFailureMode::NetworkDrop => {
                    return state.fail_op(
                        device_id,
                        RemoteOperationKind::Get,
                        Some(normalized_path),
                        RemoteError::Unavailable {
                            message: "injected network drop during get".to_owned(),
                        },
                    );
                }
                ReadFailureMode::TruncatedDownload { max_bytes } => {
                    let truncated = state.objects.get(&normalized_path).map(|entry| {
                        let cut = entry.bytes.len().min(max_bytes);
                        let bytes = entry.bytes.get(..cut).unwrap_or_default().to_vec();
                        RemoteObject {
                            bytes,
                            meta: entry.to_meta(&normalized_path),
                        }
                    });
                    state.record_operation(RemoteOperationRecord {
                        device_id: device_id.map(str::to_owned),
                        detail: Some(format!("truncated_download:{max_bytes}")),
                        kind: RemoteOperationKind::Get,
                        path: Some(normalized_path),
                        succeeded: true,
                    });
                    return Ok(truncated);
                }
            }
        }

        let found = state
            .objects
            .get(&normalized_path)
            .map(|entry| RemoteObject {
                bytes: entry.bytes.clone(),
                meta: entry.to_meta(&normalized_path),
            });
        state.record_operation(RemoteOperationRecord {
            device_id: device_id.map(str::to_owned),
            detail: None,
            kind: RemoteOperationKind::Get,
            path: Some(normalized_path),
            succeeded: true,
        });
        Ok(found)
    }

    /// Executes remote object listing on behalf of an optional `device_id`.
    fn list_objects_for(
        &self,
        device_id: Option<&str>,
    ) -> Result<Vec<RemoteObjectMeta>, RemoteError> {
        let mut state = self.lock_state()?;
        if let Err(error) = check_device_online(&state, device_id) {
            return state.fail_op(device_id, RemoteOperationKind::List, None, error);
        }
        let entries = state
            .objects
            .iter()
            .map(|(path, entry)| entry.to_meta(path))
            .collect();
        state.record_operation(RemoteOperationRecord {
            device_id: device_id.map(str::to_owned),
            detail: None,
            kind: RemoteOperationKind::List,
            path: None,
            succeeded: true,
        });
        Ok(entries)
    }

    /// Acquires the internal remote state mutex, mapping lock poisoning cleanly without panicking.
    fn lock_state(&self) -> Result<MutexGuard<'_, SimulatedRemoteState>, RemoteError> {
        self.state.lock().map_err(|_| RemoteError::Unavailable {
            message: "simulated remote state lock is poisoned".to_owned(),
        })
    }

    /// Executes CAS-protected object upload on behalf of an optional `device_id`.
    fn put_object_for(
        &self,
        device_id: Option<&str>,
        path: &str,
        bytes: &[u8],
        condition: &PutCondition,
    ) -> Result<RemoteEtag, RemoteError> {
        let normalized_path = validate_remote_path(path)?;
        if bytes.len() > MAX_REMOTE_OBJECT_BYTES {
            return Err(RemoteError::LimitExceeded {
                limit: MAX_REMOTE_OBJECT_BYTES,
                path: normalized_path,
            });
        }

        let mut state = self.lock_state()?;
        if let Err(error) = check_device_online(&state, device_id) {
            return state.fail_op(
                device_id,
                RemoteOperationKind::Put,
                Some(normalized_path),
                error,
            );
        }

        if let Some(failure_mode) = state.take_write_failure(device_id) {
            return self.apply_write_failure(
                &mut state,
                device_id,
                normalized_path,
                bytes,
                condition,
                failure_mode,
            );
        }

        if let Err(error) =
            validate_put_preconditions(&state, &normalized_path, condition, MAX_REMOTE_OBJECTS)
        {
            if matches!(error, RemoteError::LimitExceeded { .. }) {
                return Err(error);
            }
            return state.fail_op(
                device_id,
                RemoteOperationKind::Put,
                Some(normalized_path),
                error,
            );
        }

        let next_sequence = state.next_write_sequence();
        let etag = compute_deterministic_etag(bytes, next_sequence);
        let size_bytes = u64::try_from(bytes.len()).unwrap_or(u64::MAX);
        state.objects.insert(
            normalized_path.clone(),
            StoredRemoteObject {
                bytes: bytes.to_vec(),
                etag: etag.clone(),
                modified_utc: self.clock.now_utc(),
                size_bytes,
            },
        );
        state.record_operation(RemoteOperationRecord {
            device_id: device_id.map(str::to_owned),
            detail: None,
            kind: RemoteOperationKind::Put,
            path: Some(normalized_path),
            succeeded: true,
        });
        Ok(etag)
    }

    /// Applies an injected [`WriteFailureMode`] during `put_object_for`.
    fn apply_write_failure(
        &self,
        state: &mut SimulatedRemoteState,
        device_id: Option<&str>,
        normalized_path: String,
        bytes: &[u8],
        condition: &PutCondition,
        failure_mode: WriteFailureMode,
    ) -> Result<RemoteEtag, RemoteError> {
        let error = match failure_mode {
            WriteFailureMode::AbortedUpload { partial_bytes } => RemoteError::InterruptedWrite {
                bytes_written: bytes.len().min(partial_bytes),
                path: normalized_path.clone(),
            },
            WriteFailureMode::IoError { message } => RemoteError::Io { message },
            WriteFailureMode::NetworkDrop => RemoteError::Unavailable {
                message: "injected network drop during put".to_owned(),
            },
            WriteFailureMode::PreconditionFailed => RemoteError::PreconditionFailed {
                actual: state
                    .objects
                    .get(&normalized_path)
                    .map(|entry| entry.etag.clone()),
                expected: match condition {
                    PutCondition::IfMatch(etag) => Some(etag.clone()),
                    PutCondition::IfNoneMatch => None,
                },
                path: normalized_path.clone(),
            },
            WriteFailureMode::TruncatedCommit { max_bytes } => {
                if let Err(error) = validate_put_preconditions(
                    state,
                    &normalized_path,
                    condition,
                    MAX_REMOTE_OBJECTS,
                ) {
                    if matches!(error, RemoteError::LimitExceeded { .. }) {
                        return Err(error);
                    }
                    return state.fail_op(
                        device_id,
                        RemoteOperationKind::Put,
                        Some(normalized_path),
                        error,
                    );
                }
                let cut = bytes.len().min(max_bytes);
                let partial = bytes.get(..cut).unwrap_or_default().to_vec();
                let next_sequence = state.next_write_sequence();
                let etag = compute_deterministic_etag(&partial, next_sequence);
                let size_bytes = u64::try_from(partial.len()).unwrap_or(u64::MAX);
                state.objects.insert(
                    normalized_path.clone(),
                    StoredRemoteObject {
                        bytes: partial,
                        etag,
                        modified_utc: self.clock.now_utc(),
                        size_bytes,
                    },
                );
                RemoteError::InterruptedWrite {
                    bytes_written: cut,
                    path: normalized_path.clone(),
                }
            }
        };
        state.fail_op(
            device_id,
            RemoteOperationKind::Put,
            Some(normalized_path),
            error,
        )
    }
}

impl SyncRemote for SimulatedRemote {
    fn list_objects(&self) -> Result<Vec<RemoteObjectMeta>, RemoteError> {
        self.list_objects_for(None)
    }

    fn list_shared_settings_objects(&self) -> Result<Vec<RemoteObjectMeta>, RemoteError> {
        self.list_shared_settings_objects_for(None)
    }

    fn get_object(&self, path: &str) -> Result<Option<RemoteObject>, RemoteError> {
        self.get_object_for(None, path)
    }

    fn head_object(&self, path: &str) -> Result<Option<RemoteObjectMeta>, RemoteError> {
        self.head_object_for(None, path)
    }

    fn put_object(
        &self,
        path: &str,
        bytes: &[u8],
        condition: PutCondition,
    ) -> Result<RemoteEtag, RemoteError> {
        self.put_object_for(None, path, bytes, &condition)
    }

    fn delete_object(&self, path: &str, expected_etag: &RemoteEtag) -> Result<(), RemoteError> {
        self.delete_object_for(None, path, expected_etag)
    }

    fn sync_generation(&self) -> Result<Option<u64>, RemoteError> {
        self.sync_generation_for(None)
    }
}

/// Internal mutex-protected state of [`SimulatedRemote`].
#[derive(Default)]
struct SimulatedRemoteState {
    device_read_failures: BTreeMap<String, VecDeque<ReadFailureMode>>,
    device_write_failures: BTreeMap<String, VecDeque<WriteFailureMode>>,
    global_read_failures: VecDeque<ReadFailureMode>,
    global_write_failures: VecDeque<WriteFailureMode>,
    objects: BTreeMap<String, StoredRemoteObject>,
    offline_devices: BTreeSet<String>,
    operation_log: Vec<RemoteOperationRecord>,
    restore_count: u64,
    snapshot_revision: u64,
    write_sequence: u64,
}

impl SimulatedRemoteState {
    /// Increments and returns the deterministic remote write sequence counter.
    fn next_write_sequence(&mut self) -> u64 {
        self.write_sequence = self.write_sequence.saturating_add(1);
        self.snapshot_revision = self.snapshot_revision.saturating_add(1);
        self.write_sequence
    }

    /// Appends one failed remote operation record to the bounded audit log and returns `Err(error)`.
    fn fail_op<T>(
        &mut self,
        device_id: Option<&str>,
        kind: RemoteOperationKind,
        path: Option<String>,
        error: RemoteError,
    ) -> Result<T, RemoteError> {
        self.record_operation(RemoteOperationRecord {
            device_id: device_id.map(str::to_owned),
            detail: Some(error.to_string()),
            kind,
            path,
            succeeded: false,
        });
        Err(error)
    }

    /// Appends one entry to the bounded deterministic operation log.
    fn record_operation(&mut self, record: RemoteOperationRecord) {
        if self.operation_log.len() >= MAX_OPERATION_LOG_ENTRIES {
            self.operation_log.remove(0);
        }
        self.operation_log.push(record);
    }

    /// Pops the next queued read failure matching `device_id`, falling back to global faults.
    fn take_read_failure(&mut self, device_id: Option<&str>) -> Option<ReadFailureMode> {
        if let Some(id) = device_id {
            if let Some(queue) = self.device_read_failures.get_mut(id) {
                if let Some(mode) = queue.pop_front() {
                    return Some(mode);
                }
            }
        }
        self.global_read_failures.pop_front()
    }

    /// Pops the next queued write failure matching `device_id`, falling back to global faults.
    fn take_write_failure(&mut self, device_id: Option<&str>) -> Option<WriteFailureMode> {
        if let Some(id) = device_id {
            if let Some(queue) = self.device_write_failures.get_mut(id) {
                if let Some(mode) = queue.pop_front() {
                    return Some(mode);
                }
            }
        }
        self.global_write_failures.pop_front()
    }
}

/// Stored representation of one remote object inside [`SimulatedRemoteState`].
#[derive(Clone, Debug, Eq, PartialEq)]
struct StoredRemoteObject {
    bytes: Vec<u8>,
    etag: RemoteEtag,
    modified_utc: NomUtcTimestamp,
    size_bytes: u64,
}

impl StoredRemoteObject {
    /// Converts this stored entry into public [`RemoteObjectMeta`].
    fn to_meta(&self, path: &str) -> RemoteObjectMeta {
        RemoteObjectMeta {
            etag: self.etag.clone(),
            modified_utc: Some(self.modified_utc),
            path: path.to_owned(),
            size_bytes: self.size_bytes,
        }
    }
}

/// Checks whether `device_id` is currently online in `state`.
fn check_device_online(
    state: &SimulatedRemoteState,
    device_id: Option<&str>,
) -> Result<(), RemoteError> {
    if let Some(id) = device_id {
        if state.offline_devices.contains(id) {
            return Err(RemoteError::Offline {
                device_id: Some(id.to_owned()),
            });
        }
    }
    Ok(())
}

/// Computes a deterministic content- and version-dependent strong [`RemoteEtag`].
fn compute_deterministic_etag(bytes: &[u8], write_sequence: u64) -> RemoteEtag {
    let digest = sha256_hex(bytes);
    RemoteEtag::from_trusted_ascii(format!("sha256:{digest}:v{write_sequence}"))
}

/// Validates Compare-And-Swap [`PutCondition`] and `max_objects` ceiling before mutating remote state.
fn validate_put_preconditions(
    state: &SimulatedRemoteState,
    normalized_path: &str,
    condition: &PutCondition,
    max_objects: usize,
) -> Result<(), RemoteError> {
    let current_etag = state
        .objects
        .get(normalized_path)
        .map(|entry| entry.etag.clone());
    match condition {
        PutCondition::IfNoneMatch => {
            if current_etag.is_some() {
                return Err(RemoteError::PreconditionFailed {
                    actual: current_etag,
                    expected: None,
                    path: normalized_path.to_owned(),
                });
            }
            if state.objects.len() >= max_objects {
                return Err(RemoteError::LimitExceeded {
                    limit: max_objects,
                    path: normalized_path.to_owned(),
                });
            }
        }
        PutCondition::IfMatch(expected_etag) => {
            if current_etag.as_ref() != Some(expected_etag) {
                return Err(RemoteError::PreconditionFailed {
                    actual: current_etag,
                    expected: Some(expected_etag.clone()),
                    path: normalized_path.to_owned(),
                });
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cas_put_and_delete_enforce_if_none_match_and_if_match_strictly() {
        let remote = SimulatedRemote::with_default_clock();

        let etag_v1 = remote
            .put_object("Notes/Alpha.nom", b"v1", PutCondition::IfNoneMatch)
            .expect("initial create must succeed");
        assert!(etag_v1.as_str().ends_with(":v1"));

        // Duplicate IfNoneMatch must fail with PreconditionFailed.
        assert!(matches!(
            remote.put_object("Notes/Alpha.nom", b"v2", PutCondition::IfNoneMatch),
            Err(RemoteError::PreconditionFailed {
                expected: None,
                actual: Some(_),
                ..
            })
        ));

        // Stale IfMatch must fail with PreconditionFailed.
        let wrong_etag = RemoteEtag::new("sha256:stale:v0").expect("valid stale etag");
        assert!(matches!(
            remote.put_object(
                "Notes/Alpha.nom",
                b"v2",
                PutCondition::IfMatch(wrong_etag.clone()),
            ),
            Err(RemoteError::PreconditionFailed { .. })
        ));

        // Matching IfMatch advances ETag deterministically.
        let etag_v2 = remote
            .put_object(
                "Notes/Alpha.nom",
                b"v2",
                PutCondition::IfMatch(etag_v1.clone()),
            )
            .expect("matching CAS update must succeed");
        assert_ne!(etag_v1, etag_v2);

        // Stale delete fails; matching delete removes object.
        assert!(matches!(
            remote.delete_object("Notes/Alpha.nom", &etag_v1),
            Err(RemoteError::PreconditionFailed { .. })
        ));
        remote
            .delete_object("Notes/Alpha.nom", &etag_v2)
            .expect("matching CAS delete must succeed");
        assert!(remote
            .get_object("Notes/Alpha.nom")
            .expect("get after delete")
            .is_none());
    }

    #[test]
    fn fault_injection_offline_corruption_and_snapshot_restore_are_deterministic() {
        let remote = SimulatedRemote::with_default_clock();
        let client_a = remote.device_client("vault-a");
        let client_b = remote.device_client("vault-b");

        let etag_v1 = client_a
            .put_object("Doc.nom", b"version-1", PutCondition::IfNoneMatch)
            .expect("initial put");
        let backup_v1 = remote.capture_remote_snapshot().expect("capture backup");

        // Offline isolation affects only the toggled device.
        remote.set_offline("vault-b", true).expect("set offline");
        assert!(matches!(
            client_b.list_objects(),
            Err(RemoteError::Offline {
                device_id: Some(ref id)
            }) if id == "vault-b"
        ));
        assert_eq!(
            client_a.list_objects().expect("vault-a stays online").len(),
            1
        );
        remote.set_offline("vault-b", false).expect("set online");

        // Injected AbortedUpload leaves v1 intact; retry commits v2.
        remote
            .inject_next_write_failure_for_device(
                "vault-a",
                WriteFailureMode::AbortedUpload { partial_bytes: 4 },
            )
            .expect("inject abort");
        assert!(matches!(
            client_a.put_object(
                "Doc.nom",
                b"version-2",
                PutCondition::IfMatch(etag_v1.clone())
            ),
            Err(RemoteError::InterruptedWrite {
                bytes_written: 4,
                ..
            })
        ));
        assert_eq!(
            client_b
                .get_object("Doc.nom")
                .expect("read after aborted upload")
                .expect("object exists")
                .bytes,
            b"version-1"
        );

        let etag_v2 = client_a
            .put_object("Doc.nom", b"version-2", PutCondition::IfMatch(etag_v1))
            .expect("retry put succeeds");
        assert_ne!(etag_v2.as_str(), "");

        // Truncated download returns partial bytes once, then full bytes on retry.
        remote
            .inject_next_read_failure_for_device(
                "vault-b",
                ReadFailureMode::TruncatedDownload { max_bytes: 3 },
            )
            .expect("inject truncated download");
        assert_eq!(
            client_b
                .get_object("Doc.nom")
                .expect("truncated read")
                .expect("object exists")
                .bytes,
            b"ver"
        );
        assert_eq!(
            client_b
                .get_object("Doc.nom")
                .expect("retry full read")
                .expect("object exists")
                .bytes,
            b"version-2"
        );

        // Corruption injects arbitrary bytes; backup restore rolls remote back to v1.
        let corrupt_etag = remote
            .corrupt_remote_object("Doc.nom", vec![0xFF, 0x00, 0x42])
            .expect("corrupt remote");
        assert_ne!(corrupt_etag, etag_v2);

        remote
            .restore_remote_snapshot(&backup_v1)
            .expect("restore backup");
        assert_eq!(remote.restore_count().expect("restore count"), 1);
        assert_eq!(
            client_a
                .get_object("Doc.nom")
                .expect("read restored")
                .expect("object restored")
                .bytes,
            b"version-1"
        );
    }

    #[test]
    fn truncated_commit_must_respect_cas_preconditions() {
        let remote = SimulatedRemote::with_default_clock();
        let _etag_v1 = remote
            .put_object("Doc.nom", b"intact-v1", PutCondition::IfNoneMatch)
            .expect("create initial object");
        let stale = RemoteEtag::new("sha256:stale:v0").expect("valid stale etag");

        // Stale IfMatch must fail with PreconditionFailed without corrupting Doc.nom.
        remote
            .inject_next_write_failure(WriteFailureMode::TruncatedCommit { max_bytes: 3 })
            .expect("inject truncated commit");
        let stale_result =
            remote.put_object("Doc.nom", b"corrupt", PutCondition::IfMatch(stale.clone()));
        assert!(matches!(
            stale_result,
            Err(RemoteError::PreconditionFailed { .. })
        ));
        assert_eq!(
            remote
                .get_object("Doc.nom")
                .expect("read intact")
                .expect("object exists")
                .bytes,
            b"intact-v1"
        );

        // Duplicate IfNoneMatch must fail with PreconditionFailed without corrupting Doc.nom.
        remote
            .inject_next_write_failure(WriteFailureMode::TruncatedCommit { max_bytes: 3 })
            .expect("inject truncated commit");
        let duplicate_result = remote.put_object("Doc.nom", b"dup", PutCondition::IfNoneMatch);
        assert!(matches!(
            duplicate_result,
            Err(RemoteError::PreconditionFailed { .. })
        ));
        assert_eq!(
            remote
                .get_object("Doc.nom")
                .expect("read intact after duplicate")
                .expect("object exists")
                .bytes,
            b"intact-v1"
        );

        // IfMatch on a non-existent object must not create the object under TruncatedCommit.
        remote
            .inject_next_write_failure(WriteFailureMode::TruncatedCommit { max_bytes: 3 })
            .expect("inject truncated commit");
        let absent_result = remote.put_object("Ghost.nom", b"ghost", PutCondition::IfMatch(stale));
        assert!(matches!(
            absent_result,
            Err(RemoteError::PreconditionFailed { .. })
        ));
        assert!(remote
            .get_object("Ghost.nom")
            .expect("check absent")
            .is_none());

        // Object-count limit enforcement must reject new inserts at ceiling.
        let remote_state = remote.lock_state().expect("lock state");
        let limit_result = validate_put_preconditions(
            &remote_state,
            "Overflow.nom",
            &PutCondition::IfNoneMatch,
            remote_state.objects.len(),
        );
        assert!(matches!(
            limit_result,
            Err(RemoteError::LimitExceeded { .. })
        ));
    }
}
