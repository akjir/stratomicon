// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Isolated, entity-blind library crate providing Stratomicon's Layer 1 `NOM Base 1.0.0` storage,
//! `NOM Sync 1.0.0` local reconciliation, `STRAT-RULESET 0.5.0` schema compilation and validation,
//! universal `SQLite` indexing, file dispatch classification, plugin runtime integration, and local
//! vault operations through a single public facade ([`CoreApi`]).
//!
//! External crates (such as `stratomicon-app` and `stratomicon-server`) must communicate with
//! `stratomicon-core` exclusively through [`CoreApi`] and the re-exported request, response,
//! model, and error types. Internal modules are private to preserve strict crate isolation.
//!
//! ```compile_fail
//! use stratomicon_core::index::VaultIndex;
//! ```
//!
//! ```compile_fail
//! use stratomicon_core::vault::VaultService;
//! ```
//!
//! ```compile_fail
//! use stratomicon_core::nom_sync::reconcile_local_save;
//! ```
//!
//! ```compile_fail
//! use stratomicon_core::VaultService;
//! ```

#![forbid(unsafe_code)]

mod api;
mod cache;
mod change_group;
mod clock;
mod error;
mod events;
mod fs_util;
mod history;
mod index_health;
mod logging;
mod mutation;
mod nom;
mod query_engine;
mod revision;
mod runtime;
mod secret_store;
mod services;
mod settings;
mod storage;
mod sync;
mod thumbnails;
mod workspace_state;

pub use serde_json::Value as JsonValue;
pub use stratomicon_library::{
    decode_base64_strict, encode_base64, if_none_match_matches, parse_single_byte_range,
    Base64DecodeError, ByteRangeResult, MediaProbeAudioTrack, MediaProbeFollowUp,
    MediaProbeImageInfo, MediaProbeKind, MediaProbeReport, MediaProbeVideoTrack, NomBaseError,
    NomBaseErrorCode, NomUtcTimestamp, ThumbnailBucket, MAX_HTTP_RANGE_CHUNK_BYTES,
};
pub use stratomicon_plugin::{
    is_builtin_view_field, parse_declarative_view, verify_dev_plugin_root, ActiveCoreVaultSeed,
    ActivePluginRuleset, BlockHandlerSpec, ConditionalPluginAssetRead, ConfigSectionSpec,
    ConflictResolutionPolicy, CorePluginLoadReport, CorePluginWhitelist, CorePluginWhitelistEntry,
    DeclarativeActionKind, DeclarativeFieldRenderer, DeclarativeFieldToken, DeclarativeFilterOp,
    DeclarativeFilterValue, DeclarativeFloat, DeclarativeSortBy, DeclarativeSortDirection,
    DeclarativeTokenKind, DeclarativeViewActionSpec, DeclarativeViewColumnSpec,
    DeclarativeViewDiagnostic, DeclarativeViewFilterSpec, DeclarativeViewSortSpec,
    DeclarativeViewSourceSpec, DeclarativeViewSpec, DeclarativeViewTarget, DeclarativeViewType,
    EntityHandlerSpec, ExternalChangePolicy, ExternalPluginLoadReport, FileDispatchResult,
    FileHandlerMode, FileHandlerSpec, IgnoredOlderPluginCandidate, LinkHandlerCandidate,
    LinkHandlerSpec, LinkTargetKind, MemoryAuthority, PluginCodeAuditability, PluginDescriptor,
    PluginError, PluginExecutionModel, PluginIsolationLevel, PluginOrigin, PluginPackageFormat,
    PluginPermission, PluginStatus, PluginSyncReconcileRequest, PluginTrustProfile,
    PluginTrustRequirement, PreparedWasmInvocation, RejectedCorePlugin, ResolvedBlockHandler,
    ResolvedEntityHandler, ResolvedLinkHandler, ResolvedPluginAsset, ResolvedSyncRules,
    ResolvedThumbnailProvider, RiskLevel, RulesetDeclSpec, SettingsSectionBucket,
    SkippedPluginCandidate, SlotPlacement, SyncDecision, SyncFileState, SyncHookContext,
    SyncRuleSpec, SyncStrategy, ThumbnailProviderSpec, UiRegion, UiSlotSpec, UiSpec, VaultSeedSpec,
    ViewDeclSpec, WasmDependencyMode, WasmEngine, WasmMode, WindowCapability, WindowMode,
    DEFAULT_VIEW_ORDER, DEFAULT_VIEW_PAGE_SIZE, DEFAULT_WINDOW_MIN_HEIGHT,
    DEFAULT_WINDOW_MIN_WIDTH, EXCLUDE_REQUIRED_CORE_PLUGINS, KNOWN_LINK_TARGETS,
    MAX_MANIFEST_BLOCK_HANDLERS, MAX_MANIFEST_CONFIG_SECTIONS, MAX_MANIFEST_ENTITY_HANDLERS,
    MAX_MANIFEST_GLOBAL_DOMAINS, MAX_MANIFEST_LINK_HANDLERS, MAX_MANIFEST_RULESETS,
    MAX_MANIFEST_SLOT_CAPABILITIES, MAX_MANIFEST_THUMBNAIL_PROVIDERS, MAX_MANIFEST_UI_SLOTS,
    MAX_MANIFEST_VAULT_SEEDS, MAX_MANIFEST_VIEWS, MAX_RULESET_FILE_BYTES, MAX_SEED_FILE_BYTES,
    MAX_VIEW_ACTIONS, MAX_VIEW_COLUMNS, MAX_VIEW_DEPTH, MAX_VIEW_DESCRIPTION_SCALARS,
    MAX_VIEW_FILE_BYTES, MAX_VIEW_FILTERS, MAX_VIEW_FILTER_IN_VALUES, MAX_VIEW_GROUP_ORDER,
    MAX_VIEW_LABEL_SCALARS, MAX_VIEW_PAGE_SIZE, MAX_VIEW_PATH_BYTES, MAX_VIEW_SORTS,
    MAX_VIEW_TITLE_SCALARS, MAX_VIEW_VALUE_BYTES, MAX_WINDOW_MIN_HEIGHT, MAX_WINDOW_MIN_WIDTH,
    MIN_WINDOW_MIN_HEIGHT, MIN_WINDOW_MIN_WIDTH, PLUGIN_PACKAGE_EXTENSION, PLUGIN_SPEC_VERSION,
    VIEW_SPEC_VERSION, WASM_ABI_VERSION,
};
pub use stratomicon_ruleset::{
    ArgSlotKind, ArgSlotRule, BlockRefBound, BlockRule, BlocksMode, CompileError, CompileErrorCode,
    CompiledRegistry, CompiledRulesetMeta, DefaultValue, DiagnosticCode, DiagnosticSeverity,
    EntityRule, EntityValidationStatus, FieldRule, FloatRange, IntRange, LengthRange,
    PrimitiveType, RulesetOrigin, SubBlockRule, TargetSelector, UnknownMemberPolicy,
    ValidationDiagnostic, ValidationReport, WildcardFieldRule, MAX_ACTIVE_RULESETS,
    MAX_DESCRIPTION_SCALARS, MAX_DIAGNOSTICS_PER_FILE, MAX_ENUM_VALUES, MAX_FIELDS_PER_RULE,
    MAX_IDENT_LENGTH_BYTES, MAX_NAMESPACE_BYTES, MAX_RULES_PER_RULESET, MAX_RULE_FILE_DEPTH,
    MAX_SEMVER_BYTES, MAX_STRING_LENGTH_SCALARS, MAX_SUB_BLOCK_REFS_PER_RULE, MAX_URL_BYTES,
    RULESET_SPEC_VERSION,
};

pub use crate::api::{CoreApi, RuntimeStatus};
pub use crate::cache::{
    validate_cache_content_type, validate_cache_key, validate_cache_prefix, CacheAccessGuard,
    CacheClearReport, CacheClearScope, CacheDeleteReport, CacheEntry, CacheEntryMeta,
    CacheListResult, CacheNamespace, CacheRuntime, CacheScope, CacheStats, CacheWriteParams,
    PluginCachePartitionStats, PluginCacheStats, PreparedPluginCacheAccess,
    DEFAULT_CACHE_CONTENT_TYPE, MAX_CACHE_CONTENT_TYPE_BYTES, MAX_CACHE_ENTRIES_PER_NAMESPACE,
    MAX_CACHE_ENTRY_BYTES_CORE, MAX_CACHE_ENTRY_BYTES_EXTERNAL, MAX_CACHE_KEY_BYTES,
    MAX_CACHE_LIST_PREFIX_BYTES, MAX_PLUGIN_CACHE_BYTES_CORE, MAX_PLUGIN_CACHE_BYTES_EXTERNAL,
    MAX_VAULT_CACHE_TOTAL_BYTES, MAX_VAULT_TEMP_CACHE_TOTAL_BYTES,
};
pub use crate::change_group::{
    BeginChangeGroupRequest, ChangeGroupEntry, ChangeGroupStatus, ChangeGroupStepOutcome,
    ChangeGroupSummary, MAX_CHANGE_GROUP_CANCEL_REASON_BYTES, MAX_CHANGE_GROUP_DESCRIPTION_BYTES,
    MAX_CHANGE_GROUP_ORIGIN_BYTES, MAX_CHANGE_GROUP_TITLE_BYTES, MAX_ENTRIES_PER_CHANGE_GROUP,
    MAX_RETAINED_CHANGE_GROUPS,
};
pub use crate::clock::{SimulatedClock, SyncClock, SystemClock};
pub use crate::error::CoreError;
pub use crate::events::{
    CoreEvent, CoreEventEnvelope, EventCallback, EventReplay, EventSubscriptionId,
    ExternalFileReconcileOutcome, ExternalVaultChangeBatch, ExternalVaultReconcileReport,
    MutationSource, SystemDeviceChangeEvent, VaultFileChangeKind, VaultWatchTarget,
    MAX_EVENT_SUBSCRIBERS, MAX_EXTERNAL_INCREMENTAL_BATCH_PATHS, MAX_RETAINED_EVENTS,
};
pub use crate::history::{
    is_history_path_excluded, HistoryDocumentTarget, HistoryEntryMeta, HistoryListRequest,
    HistoryListResult, HistoryOrigin, HistoryPurgeResult, HistoryRestoreRequest,
    HistoryRestoreResult, HistoryRetentionPolicy, HistorySnapshot, DEFAULT_HISTORY_LIST_LIMIT,
    DEFAULT_HISTORY_MAX_AGE_DAYS, DEFAULT_HISTORY_MAX_ENTRIES_PER_DOCUMENT,
    DEFAULT_HISTORY_MAX_TOTAL_BYTES, HISTORY_MANIFEST_SCHEMA_VERSION, MAX_HISTORY_AGE_DAYS,
    MAX_HISTORY_ENTRIES_PER_DOCUMENT, MAX_HISTORY_ENTRY_ID_BYTES, MAX_HISTORY_LIST_LIMIT,
    MAX_HISTORY_MANIFEST_BYTES, MAX_HISTORY_SNAPSHOT_BYTES, MAX_HISTORY_TOTAL_BYTES,
    MIN_HISTORY_AGE_DAYS, MIN_HISTORY_ENTRIES_PER_DOCUMENT, MIN_HISTORY_TOTAL_BYTES,
};
pub use crate::index_health::{
    IndexHealthSnapshot, IndexHealthStatus, IndexRepairAction, INDEX_RECOVERY_LEDGER_FILE_NAME,
    MAX_RECOVERY_LEDGER_BYTES, MAX_RECOVERY_LEDGER_ENTRIES,
};
pub use crate::logging::{
    format_duration_ms, LogBatchRecordResult, LogDeltaSnapshot, LogFileContent, LogFileSummary,
    LogFilterGate, LogLevel, LogLineEntry, LogMetadata, LogSnapshot, LogSource, LogSubsystem,
    PerfTraceSpan, PluginLogBatchEntry, MAX_LOG_FIELD_COUNT, MAX_LOG_FIELD_VALUE_BYTES,
    MAX_LOG_FILES_LISTED, MAX_LOG_FILE_BYTES, MAX_LOG_LINES, MAX_PLUGIN_LOG_BATCH_SIZE,
    MAX_RETAINED_LOG_DAYS, MAX_RETAINED_LOG_FILES,
};
pub use crate::nom::{
    AppendBlockRequest, ArgumentToken, BacklinkEntry, BlockMember, BlockMoveTarget, BlockNode,
    BlockUpdatePatch, CreateEntityRequest, DeleteBlockRequest, DeletedBlockRecord, EntityDetail,
    EntityLink, EntityMutationResult, EntityNode, EntitySummary, FieldNode, FileNode, IndexStats,
    InsertBlockAfterRequest, LinkKind, MoveBlockRequest, NewBlockInput, NomDiagnostic,
    OutgoingLinkEntry, RawNomSaveResult, RawNomValidation, RemoveEntityFieldRequest,
    SetEntityFieldRequest, UpdateBlockRequest, DEFAULT_TOMBSTONE_RETENTION_DAYS,
    MAX_TOMBSTONE_RETENTION_DAYS,
};
pub use crate::query_engine::{
    compile_declarative_view_query, BlockFieldProjection, BlockQueryHit,
    DeclarativeViewQueryOverrides, EntityQueryHit, FieldFilterOp, ProjectedBlockFields,
    QueryComparisonOp, QueryFilter, QueryPagination, QueryResult, QueryResultItem, QuerySort,
    QuerySortBy, QuerySortDirection, QueryTarget, QueryValue, VaultQuery, DEFAULT_QUERY_LIMIT,
    MAX_QUERY_COMPILED_PARAMS, MAX_QUERY_FILTER_DEPTH, MAX_QUERY_IN_VALUES, MAX_QUERY_LIMIT,
    MAX_QUERY_OFFSET, MAX_QUERY_PREDICATES, MAX_QUERY_SELECT_BLOCK_DIRECTIVES,
    MAX_QUERY_SELECT_FIELDS, MAX_QUERY_SORT_TERMS, MAX_QUERY_VALUE_BYTES,
};
pub use crate::revision::{Revision, CONTENT_REVISION_LEN, CONTENT_REVISION_PREFIX};
pub use crate::runtime::{CoreVaultPhase, RuntimeHealth, RuntimeMode, CORE_VERSION};
pub use crate::services::{
    build_plugin_secret_account_key, validate_plugin_secret_key, ConditionalFileRead,
    CoreReadHandle, CoreReadSession, MemoryTrimReport, PluginSecretDeleteOutcome,
    PluginSecretGetOutcome, PluginSecretHasOutcome, PluginSecretScope, PluginSecretSetOutcome,
    PreparedCorePluginCommand, PreparedPluginSecretDelete, PreparedPluginSecretGet,
    PreparedPluginSecretHas, PreparedPluginSecretSet, ResolvedVaultFileHandle,
    MAX_CACHED_PLUGIN_SECRETS, MAX_DEV_PLUGIN_DIRS, MAX_PLUGIN_SECRET_KEY_BYTES,
    MAX_PLUGIN_SECRET_VALUE_BYTES, MAX_SESSION_SECRETS_PER_PLUGIN, MAX_TOTAL_SESSION_SECRETS,
    PLUGIN_SECRET_NAMESPACE,
};
pub use crate::settings::{
    deterministic_plugin_settings_entity_id, json_to_settings_value, settings_value_to_json,
    FiniteFloat, McpEnabledGate, SettingsBlockMerger, SettingsBucket, SettingsCaller,
    SettingsDocument, SettingsReadResult, SettingsReadView, SettingsScope, SettingsScopeSnapshot,
    SettingsSnapshot, SettingsValue, SettingsWriteOptions, DEFAULT_SETTINGS_SERVER_BIND_ADDRESS,
    LOCAL_SETTINGS_FILE_NAME, MAX_CORE_SYNCED_SCOPE_BYTES, MAX_EXTERNAL_LOCAL_PLUGIN_BYTES,
    MAX_EXTERNAL_SYNCED_PLUGIN_BYTES, MAX_LOCAL_JSON_DEPTH, MAX_LOCAL_SETTINGS_FILE_BYTES,
    MAX_SETTINGS_ARRAY_ITEMS, MAX_SETTINGS_KEYS_PER_SCOPE, MAX_SETTINGS_LIST_ITEMS,
    MAX_SETTINGS_SCOPES, MAX_SETTINGS_STRING_BYTES, MAX_SYNCED_DELETED_RECORDS,
    MAX_SYNCED_NOM_DEPTH, MAX_SYNCED_RECORD_DEPTH, MAX_SYNCED_SETTINGS_FILE_BYTES,
    MAX_SYNCED_TOTAL_BLOCKS, SETTINGS_JSON_SCHEMA_VERSION, SETTINGS_NOM_SPEC_VERSION,
    VAULT_SHARED_ENTITY_DIRECTIVE, VAULT_SHARED_PLUGIN_SETTINGS_SUBDIRECTORY,
    VAULT_SHARED_ROOT_ENTITY_ID, VAULT_SHARED_SETTINGS_FILE_NAME,
    VAULT_SHARED_SETTINGS_SUBDIRECTORY,
};
pub use crate::storage::file_tags::{
    BatchFileTagFailure, BatchUpdateVaultFileTagsResult, FileTagSource, ImageTagStorageMode,
    VaultFileTagDetail, VaultFileTagFilter, VaultFileTagSummary, VaultFileTagsListing,
    VaultTagCount, MAX_BATCH_FILE_TAG_PATHS,
};
pub use crate::storage::files::{
    probe_opened_media_file, CopiedFolder, DeletedFolder, FileHandlerPluginOption,
    FileHandlerPreferenceEntry, LinkHandlerPluginOption, LinkHandlerPreferenceEntry,
    MovedVaultFile, OpenedVaultFile, RawTextFileDetail, RenamedFolder, SystemFileDispatch,
    VaultBinaryFile, VaultContainmentCheck, VaultFileEntry, VaultFileFilter, VaultFilePage,
    DEFAULT_VAULT_FILES_PAGE_LIMIT, MAX_COPY_FOLDER_BYTES, MAX_COPY_FOLDER_FILES,
    MAX_PLUGIN_ASSET_BYTES, MAX_VAULT_BINARY_BYTES, MAX_VAULT_FILES_PAGE_LIMIT,
    MAX_VAULT_LISTED_FILES, MAX_VAULT_STREAM_IMPORT_BYTES,
};
pub use crate::storage::index::{
    EntityFilter, EntityPage, IndexRepairReport, LinkGraph, LinkGraphDirection, LinkGraphEdge,
    LinkGraphNode, LinkGraphRequest, LinkGraphUnresolvedLink, DEFAULT_GRAPH_LOCAL_HOPS,
    DEFAULT_GRAPH_MAX_NODES, MAX_GRAPH_EDGES, MAX_GRAPH_HOPS, MAX_GRAPH_NODES,
    MAX_GRAPH_SELECT_FIELDS, MAX_GRAPH_UNRESOLVED_LINKS, MAX_INDEXED_BLOCK_FIELDS_PER_FILE,
    MAX_INDEXED_ENTITY_FIELDS, MAX_INDEXED_LINKS_PER_FILE, MAX_INDEXED_VALUE_BYTES,
    MAX_SEARCH_RESULTS, MAX_VAULT_FILES,
};
pub use crate::storage::layout::{
    ensure_private_temp_directory, StorageRoots, DEFAULT_APP_STORAGE_DIRECTORY_NAME,
};
pub use crate::storage::vault::{
    BuiltIndexRebuild, PreparedIndexRebuild, VaultEntry, VaultMutationResult,
    VaultRegistrySnapshot, VaultSnapshot, MAX_KNOWN_VAULTS, MAX_VAULT_NAME_BYTES,
};
pub use crate::sync::{
    allowed_strategies_for_conflict, apply_nom_block_resolutions,
    apply_nom_block_resolutions_with_baseline, build_side_snapshot,
    build_unique_conflict_copy_path, compute_nom_block_diffs,
    is_allowed_shared_settings_remote_path, is_valid_conflict_id, normalize_webdav_base_path,
    normalize_webdav_etag, parse_http_or_iso_timestamp, parse_propfind_multistatus,
    reconcile_nom_files, revision_matches_bytes, sanitize_webdav_error_text,
    shared_plugin_settings_remote_path, shared_settings_plugin_id_from_remote_path,
    stamp_nom_monotonically, validate_remote_path, validate_sync_interval,
    validate_webdav_object_path, validate_webdav_url, validate_webdav_username, webdav_account_key,
    AcknowledgedMeta, BinaryAtomicHandler, CleanupMode, ConfigureWebDavSyncRequest, ConflictKind,
    ConvergenceViolation, CredentialStorageBackend, CredentialStorageStatus, DavPropfindEntry,
    DefaultSyncCredentialProvider, DeletionResolution, DeviceConfig, ExtraLocalFileWrite,
    HostSecretStore, HostSecretStoreError, InMemoryCredentialStore, IntegrityViolation,
    Layer2BlockMergeOutcome, Layer2BlockMerger, NomReconcileError, NomReconcileOutcome,
    NomSyncHandler, OsKeyringCredentialProvider, PersistentBaselineEntry, PersistentBaselineState,
    PluginSyncHandlerAdapter, PluginSyncInvoker, PreparedSyncRun, PutCondition, ReadFailureMode,
    ReconcileInput, ReconcileResult, RemoteError, RemoteEtag, RemoteObject, RemoteObjectMeta,
    RemoteOperationKind, RemoteOperationRecord, RemoteSnapshot, ResolveSyncConflictRequest,
    SecretString, SimulatedDevice, SimulatedDeviceRemote, SimulatedRemote, SimulatorError,
    SyncBlockMergeChoice, SyncConflictBlockDiff, SyncConflictBlockStatus, SyncConflictBuilder,
    SyncConflictDetail, SyncConflictReport, SyncConflictResolutionResult,
    SyncConflictResolutionStrategy, SyncConflictSideSnapshot, SyncCoreAccess,
    SyncCredentialProvider, SyncCycleSummary, SyncEngine, SyncEngineConfig, SyncError, SyncHandler,
    SyncRemote, SyncSimulator, SyncStatusSnapshot, TestWebDavConnectionRequest,
    ValidatedWebDavEndpoint, VaultConvergenceReport, VaultIntegrityReport, WebDavAuth,
    WebDavConfig, WebDavConnectionTestResult, WebDavRemote, WebDavRetryDiagnostic,
    WebDavSyncConfigSnapshot, WebDavSyncMode, WriteFailureMode, XmpTagMergeHandler,
    BINARY_ATOMIC_HANDLER_ID, DEFAULT_WEBDAV_CONNECT_TIMEOUT_MS, DEFAULT_WEBDAV_MAX_RETRIES,
    DEFAULT_WEBDAV_REQUEST_TIMEOUT_MS, DEFAULT_WEBDAV_RETRY_BASE_DELAY_MS,
    DEFAULT_WEBDAV_SYNC_INTERVAL_SECONDS, ENV_WEBDAV_BEARER_TOKEN, ENV_WEBDAV_PASSWORD,
    ENV_WEBDAV_USERNAME, MAX_CONFLICT_BLOCK_RESOLUTIONS, MAX_CONFLICT_DETAIL_BYTES,
    MAX_CONFLICT_DETAIL_TEXT_BYTES, MAX_CONFLICT_EXCERPT_BYTES, MAX_CONFLICT_ID_BYTES,
    MAX_CREDENTIAL_FALLBACK_REASON_BYTES, MAX_HOST_SECRET_RECORD_BYTES, MAX_PREVIOUS_REMOTE_ETAGS,
    MAX_PROPFIND_XML_BYTES, MAX_PUBLISH_RETRIES, MAX_REMOTE_OBJECTS, MAX_REMOTE_OBJECT_BYTES,
    MAX_REMOTE_PATH_BYTES, MAX_STORED_SYNC_CONFLICTS, MAX_SYNC_BASELINE_BLOB_BYTES,
    MAX_SYNC_BASELINE_ENTRIES, MAX_SYNC_BASELINE_FILE_BYTES, MAX_SYNC_CONFLICT_BLOCK_IDS,
    MAX_SYNC_CONFLICT_FILE_BYTES, MAX_WEBDAV_BASE_PATH_BYTES, MAX_WEBDAV_CONNECT_TIMEOUT_MS,
    MAX_WEBDAV_ERROR_BYTES, MAX_WEBDAV_REQUEST_TIMEOUT_MS, MAX_WEBDAV_RETRIES,
    MAX_WEBDAV_RETRY_BASE_DELAY_MS, MAX_WEBDAV_SECRET_BYTES, MAX_WEBDAV_SYNC_INTERVAL_SECONDS,
    MAX_WEBDAV_URL_BYTES, MAX_WEBDAV_USERNAME_BYTES, MIN_WEBDAV_CONNECT_TIMEOUT_MS,
    MIN_WEBDAV_REQUEST_TIMEOUT_MS, MIN_WEBDAV_SYNC_INTERVAL_SECONDS, NOM_SYNC_HANDLER_ID,
    OS_KEYRING_RETRY_COOLDOWN_SECS, PLUGIN_SYNC_HANDLER_PREFIX,
    SHARED_VAULT_PLUGIN_SETTINGS_REMOTE_PREFIX, SHARED_VAULT_SETTINGS_REMOTE_PATH,
    SYNC_CONFLICT_ID_PREFIX, SYNC_ENGINE_HANDLER_ID, SYNC_STORE_SCHEMA_VERSION,
    WEBDAV_SECRET_NAMESPACE, XMP_TAG_MERGE_HANDLER_ID,
};
pub use crate::thumbnails::{
    build_folder_preview, build_nom_entity_preview, build_regular_file_preview,
    default_os_thumbnail_backend, FilePreview, LinuxOsThumbnailBackend, OsThumbnailBackend,
    OsThumbnailOutcome, OsThumbnailRequest, PreparedThumbnailJob, PreviewKind, PreviewMetadataItem,
    ThumbnailArtifact, ThumbnailCacheStats, ThumbnailClearReport, ThumbnailConfig, ThumbnailDomain,
    ThumbnailHeadMetadata, ThumbnailHeadResolution, ThumbnailResolution, ThumbnailRuntime,
    DEFAULT_THUMBNAIL_CACHE_MAX_MB, DEFAULT_THUMBNAIL_MAX_SOURCE_MB,
    DEFAULT_VIDEO_THUMBNAIL_MAX_SOURCE_MB, MAX_PREVIEW_EXCERPT_LINES,
    MAX_PREVIEW_FOLDER_SCAN_ENTRIES, MAX_PREVIEW_METADATA_ITEMS, MAX_PREVIEW_SAMPLE_ITEMS,
    MAX_PREVIEW_TEXT_BYTES, MAX_THUMBNAIL_CACHE_MAX_MB, MAX_THUMBNAIL_MAX_SOURCE_MB,
    MIN_THUMBNAIL_CACHE_MAX_MB, MIN_THUMBNAIL_MAX_SOURCE_MB, THUMBNAIL_JOB_TIMEOUT_SECS,
    THUMBNAIL_WINDOWS_COLD_TIMEOUT_SECS, VIDEO_THUMBNAIL_JOB_TIMEOUT_SECS,
};
pub use crate::workspace_state::{
    WorkspaceStateBatchUpdate, WorkspaceStateEntry, WorkspaceStatePayload, WorkspaceStateSnapshot,
    MAX_CORE_PLUGIN_STATE_BYTES, MAX_EXTERNAL_PLUGIN_STATE_BYTES, MAX_SHELL_STATE_BYTES,
    MAX_WORKSPACE_STATE_FILE_BYTES, MAX_WORKSPACE_STATE_JSON_DEPTH, MAX_WORKSPACE_STATE_PLUGINS,
    WORKSPACE_STATE_FILE_NAME, WORKSPACE_STATE_SCHEMA_VERSION,
};
