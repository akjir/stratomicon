// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Transport-agnostic synchronization engine ([`SyncEngine`]), byte-based [`SyncHandler`]
//! contract ([`NomSyncHandler`], [`BinaryAtomicHandler`], [`PluginSyncHandlerAdapter`]),
//! durable vault-local baseline and conflict storage (`.stratomicon/sync/`), remote transport
//! traits ([`SyncRemote`]), and multi-device local simulator harness ([`SyncSimulator`]).

pub(crate) mod conflict;
mod device;
mod engine;
pub(crate) mod error;
mod handler;
mod handlers_builtin;
pub(crate) mod nom_reconcile;
pub(crate) mod remote;
pub(crate) mod resolution;
mod simulated_remote;
mod simulator;
pub(crate) mod store;
mod verify;

pub use self::conflict::{
    ConflictKind, SyncConflictBuilder, SyncConflictReport, SyncStatusSnapshot,
    MAX_CONFLICT_DETAIL_BYTES, MAX_CONFLICT_EXCERPT_BYTES, SYNC_CONFLICT_ID_PREFIX,
};
pub use self::device::{DeviceConfig, SimulatedDevice, SimulatorError};
pub use self::engine::{
    SyncCycleSummary, SyncEngine, SyncEngineConfig, MAX_PUBLISH_RETRIES, SYNC_ENGINE_HANDLER_ID,
};
pub use self::error::SyncError;
pub use self::handler::{
    AcknowledgedMeta, CleanupMode, DeletionResolution, ExtraLocalFileWrite, ReconcileInput,
    ReconcileResult, SyncHandler,
};
pub use self::handlers_builtin::{
    BinaryAtomicHandler, PluginSyncHandlerAdapter, PluginSyncInvoker, BINARY_ATOMIC_HANDLER_ID,
    PLUGIN_SYNC_HANDLER_PREFIX,
};
pub use self::nom_reconcile::{
    reconcile_nom_files, Layer2BlockMergeOutcome, Layer2BlockMerger, NomReconcileError,
    NomReconcileOutcome, NomSyncHandler, NOM_SYNC_HANDLER_ID,
};
pub use self::remote::{
    validate_remote_path, PutCondition, RemoteError, RemoteEtag, RemoteObject, RemoteObjectMeta,
    SyncRemote, MAX_REMOTE_OBJECTS, MAX_REMOTE_OBJECT_BYTES, MAX_REMOTE_PATH_BYTES,
};
pub use self::resolution::{
    allowed_strategies_for_conflict, apply_nom_block_resolutions, build_side_snapshot,
    build_unique_conflict_copy_path, compute_nom_block_diffs, is_valid_conflict_id,
    revision_matches_bytes, stamp_nom_monotonically, ResolveSyncConflictRequest,
    SyncBlockMergeChoice, SyncConflictBlockDiff, SyncConflictBlockStatus, SyncConflictDetail,
    SyncConflictResolutionResult, SyncConflictResolutionStrategy, SyncConflictSideSnapshot,
    MAX_CONFLICT_BLOCK_RESOLUTIONS, MAX_CONFLICT_DETAIL_TEXT_BYTES, MAX_CONFLICT_ID_BYTES,
};
pub use self::simulated_remote::{
    ReadFailureMode, RemoteOperationKind, RemoteOperationRecord, RemoteSnapshot,
    SimulatedDeviceRemote, SimulatedRemote, WriteFailureMode,
};
pub use self::simulator::SyncSimulator;
pub use self::store::{
    PersistentBaselineEntry, PersistentBaselineState, MAX_PREVIOUS_REMOTE_ETAGS,
    MAX_STORED_SYNC_CONFLICTS, MAX_SYNC_BASELINE_BLOB_BYTES, MAX_SYNC_BASELINE_ENTRIES,
    MAX_SYNC_BASELINE_FILE_BYTES, MAX_SYNC_CONFLICT_FILE_BYTES, SYNC_STORE_SCHEMA_VERSION,
};
pub use self::verify::{
    ConvergenceViolation, IntegrityViolation, VaultConvergenceReport, VaultIntegrityReport,
};
