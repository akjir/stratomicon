// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Transport-agnostic synchronization remote contracts ([`SyncRemote`]), deterministic fault-injectable
//! local remote simulator ([`SimulatedRemote`]), `NOM Sync 1.0.0` divergence/handoff classifiers,
//! and multi-device vault simulator harness ([`SyncSimulator`]).

mod contract;
mod cycle;
mod device;
mod remote;
mod simulated_remote;
mod simulator;

pub use self::contract::{
    classify_nom_divergence, ConvergenceViolation, DeviceBaselineStore, IntegrityViolation,
    Step18HandoffContract, SyncBaselineEntry, SyncConflictKind, SyncCycleSummary,
    VaultConvergenceReport, VaultIntegrityReport, MILESTONE_FUTURE_VAULT_SYNC_SPEC,
    MILESTONE_STEP_18_MERGE_ENGINE,
};
pub use self::device::{DeviceConfig, SimulatedDevice, SimulatorError};
pub use self::remote::{
    validate_remote_path, PutCondition, RemoteError, RemoteEtag, RemoteObject, RemoteObjectMeta,
    SyncRemote, MAX_REMOTE_OBJECTS, MAX_REMOTE_OBJECT_BYTES, MAX_REMOTE_PATH_BYTES,
};
pub use self::simulated_remote::{
    ReadFailureMode, RemoteOperationKind, RemoteOperationRecord, RemoteSnapshot,
    SimulatedDeviceRemote, SimulatedRemote, WriteFailureMode,
};
pub use self::simulator::SyncSimulator;
