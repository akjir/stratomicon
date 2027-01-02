// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Transport-agnostic synchronization engine ([`SyncEngine`]), byte-based [`SyncHandler`]
//! contract ([`NomSyncHandler`], [`BinaryAtomicHandler`], [`PluginSyncHandlerAdapter`]),
//! durable vault-local baseline and conflict storage (`.stratomicon/sync/`), remote transport
//! traits ([`SyncRemote`]), and multi-device local simulator harness ([`SyncSimulator`]).

pub(crate) mod conflict;
pub(crate) mod credentials;
mod device;
mod engine;
pub(crate) mod error;
mod handler;
mod handlers_builtin;
pub(crate) mod nom_reconcile;
mod orchestrator;
pub(crate) mod remote;
pub(crate) mod resolution;
mod simulated_remote;
mod simulator;
pub(crate) mod store;
mod store_json;
mod verify;
pub(crate) mod webdav_config;
pub(crate) mod webdav_remote;
pub(crate) mod webdav_xml;
mod xmp_merge;

pub use self::conflict::{
    ConflictKind, SyncConflictBuilder, SyncConflictReport, SyncStatusSnapshot,
    MAX_CONFLICT_DETAIL_BYTES, MAX_CONFLICT_EXCERPT_BYTES, SYNC_CONFLICT_ID_PREFIX,
};
pub use self::credentials::{
    webdav_account_key, CredentialStorageBackend, CredentialStorageStatus,
    DefaultSyncCredentialProvider, HostSecretStore, HostSecretStoreError, InMemoryCredentialStore,
    OsKeyringCredentialProvider, SecretString, SyncCredentialProvider, WebDavAuth,
    ENV_WEBDAV_BEARER_TOKEN, ENV_WEBDAV_PASSWORD, ENV_WEBDAV_USERNAME,
    MAX_CREDENTIAL_FALLBACK_REASON_BYTES, MAX_HOST_SECRET_RECORD_BYTES, MAX_WEBDAV_SECRET_BYTES,
    OS_KEYRING_RETRY_COOLDOWN_SECS, WEBDAV_SECRET_NAMESPACE,
};
pub use self::device::{DeviceConfig, SimulatedDevice, SimulatorError};
pub use self::engine::{
    SyncCoreAccess, SyncCycleSummary, SyncEngine, SyncEngineConfig, MAX_PUBLISH_RETRIES,
    SYNC_ENGINE_HANDLER_ID,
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
pub use self::orchestrator::PreparedSyncRun;
pub use self::remote::{
    is_allowed_shared_settings_remote_path, shared_plugin_settings_remote_path,
    shared_settings_plugin_id_from_remote_path, validate_remote_path, PutCondition, RemoteError,
    RemoteEtag, RemoteObject, RemoteObjectMeta, SyncRemote, MAX_REMOTE_OBJECTS,
    MAX_REMOTE_OBJECT_BYTES, MAX_REMOTE_PATH_BYTES, SHARED_VAULT_PLUGIN_SETTINGS_REMOTE_PREFIX,
    SHARED_VAULT_SETTINGS_REMOTE_PATH,
};
pub use self::resolution::{
    allowed_strategies_for_conflict, apply_nom_block_resolutions,
    apply_nom_block_resolutions_with_baseline, build_side_snapshot,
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
    MAX_SYNC_BASELINE_FILE_BYTES, MAX_SYNC_CONFLICT_BLOCK_IDS, MAX_SYNC_CONFLICT_FILE_BYTES,
    SYNC_STORE_SCHEMA_VERSION,
};
pub use self::verify::{
    ConvergenceViolation, IntegrityViolation, VaultConvergenceReport, VaultIntegrityReport,
};
pub use self::webdav_config::{
    normalize_webdav_base_path, sanitize_webdav_error_text, validate_sync_interval,
    validate_webdav_object_path, validate_webdav_url, validate_webdav_username,
    ConfigureWebDavSyncRequest, TestWebDavConnectionRequest, ValidatedWebDavEndpoint, WebDavConfig,
    WebDavConnectionTestResult, WebDavSyncConfigSnapshot, WebDavSyncMode,
    DEFAULT_WEBDAV_CONNECT_TIMEOUT_MS, DEFAULT_WEBDAV_MAX_RETRIES,
    DEFAULT_WEBDAV_REQUEST_TIMEOUT_MS, DEFAULT_WEBDAV_RETRY_BASE_DELAY_MS,
    DEFAULT_WEBDAV_SYNC_INTERVAL_SECONDS, MAX_WEBDAV_BASE_PATH_BYTES,
    MAX_WEBDAV_CONNECT_TIMEOUT_MS, MAX_WEBDAV_ERROR_BYTES, MAX_WEBDAV_REQUEST_TIMEOUT_MS,
    MAX_WEBDAV_RETRIES, MAX_WEBDAV_RETRY_BASE_DELAY_MS, MAX_WEBDAV_SYNC_INTERVAL_SECONDS,
    MAX_WEBDAV_URL_BYTES, MAX_WEBDAV_USERNAME_BYTES, MIN_WEBDAV_CONNECT_TIMEOUT_MS,
    MIN_WEBDAV_REQUEST_TIMEOUT_MS, MIN_WEBDAV_SYNC_INTERVAL_SECONDS,
};
pub use self::webdav_remote::{normalize_webdav_etag, WebDavRemote, WebDavRetryDiagnostic};
pub use self::webdav_xml::{
    parse_http_or_iso_timestamp, parse_propfind_multistatus, DavPropfindEntry,
    MAX_PROPFIND_XML_BYTES,
};
pub use self::xmp_merge::{XmpTagMergeHandler, XMP_TAG_MERGE_HANDLER_ID};
