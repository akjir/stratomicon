// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Transport-agnostic plugin runtime, `plugin.nom` manifest parser, equal directory and `.nomp`
//! archive package loader, `SemVer` 2.0.0 precedence, trust and risk model, file dispatch
//! classifier, sync rule contracts, and sandboxed WebAssembly engine.
//!
//! `stratomicon-plugin` has zero dependencies on Tauri, `axum`, or `stratomicon-core`.

#![forbid(unsafe_code)]

mod error;
mod manifest;
mod package;
mod registry;
mod routing;
mod security;
mod sync_contract;
mod views;
mod wasm_runtime;

pub use crate::error::PluginError;
pub use crate::manifest::{
    is_valid_custom_element_tag, is_valid_plugin_identifier, normalize_plugin_relative_path,
    parse_plugin_manifest, validate_manifest_runtime_path, validate_vault_seed_target_path,
    BlockHandlerSpec, ConfigSectionSpec, EntityHandlerSpec, FileHandlerMode, FileHandlerSpec,
    LinkHandlerSpec, LinkTargetKind, PluginManifest, PluginOrigin, PluginPermission,
    RulesetDeclSpec, SettingsSectionBucket, SlotPlacement, ThumbnailProviderSpec, UiRegion,
    UiSlotSpec, UiSpec, VaultSeedSpec, ViewDeclSpec, WasmDependencyMode, WasmMode, WasmSpec,
    WindowCapability, WindowMode, DEFAULT_HANDLER_PRIORITY, DEFAULT_UI_SLOT_ORDER,
    DEFAULT_WINDOW_MIN_HEIGHT, DEFAULT_WINDOW_MIN_WIDTH, MAX_MANIFEST_BLOCK_HANDLERS,
    MAX_MANIFEST_BYTES, MAX_MANIFEST_CONFIG_SECTIONS, MAX_MANIFEST_DEPENDENCIES,
    MAX_MANIFEST_DEPTH, MAX_MANIFEST_ENTITY_HANDLERS, MAX_MANIFEST_FILE_HANDLERS,
    MAX_MANIFEST_GLOBAL_DOMAINS, MAX_MANIFEST_HANDLER_TARGETS, MAX_MANIFEST_LINK_HANDLERS,
    MAX_MANIFEST_RULESETS, MAX_MANIFEST_SLOT_CAPABILITIES, MAX_MANIFEST_THUMBNAIL_PROVIDERS,
    MAX_MANIFEST_UI_SLOTS, MAX_MANIFEST_VAULT_SEEDS, MAX_MANIFEST_VIEWS, MAX_RULESET_FILE_BYTES,
    MAX_SEED_FILE_BYTES, MAX_WINDOW_MIN_HEIGHT, MAX_WINDOW_MIN_WIDTH, MIN_WINDOW_MIN_HEIGHT,
    MIN_WINDOW_MIN_WIDTH, PLUGIN_MANIFEST_FILE_NAME, PLUGIN_SPEC_VERSION,
};
pub use crate::package::{
    collect_plugin_runtime_files, compute_directory_package_sha256,
    compute_plugin_package_sha256_with_options, has_nomp_extension, pack_plugin_directory,
    pack_plugin_directory_with_options, verify_dev_plugin_root, ConditionalPluginAssetRead,
    CorePluginLoadReport, CorePluginWhitelist, CorePluginWhitelistEntry, NompArchive, PackOptions,
    PluginPackReport, PluginPackageFormat, PluginVersion, RejectedCorePlugin, MAX_ARCHIVE_ENTRIES,
    MAX_ARCHIVE_FILE_BYTES, MAX_ARCHIVE_UNCOMPRESSED_BYTES, MAX_VERSION_BYTES,
    PLUGIN_PACKAGE_EXTENSION, PLUGIN_PACKAGE_MIME_TYPE,
};
pub use crate::registry::{
    ActiveCoreVaultSeed, ActivePluginRuleset, ExternalPluginLoadReport,
    IgnoredOlderPluginCandidate, PluginDescriptor, PluginRegistry, PreparedCorePluginsReload,
    PreparedWasmInvocation, ResolvedPluginAsset, SkippedPluginCandidate, StagedExternalPlugins,
    EXCLUDE_REQUIRED_CORE_PLUGINS, MAX_REGISTERED_PLUGINS,
};
pub use crate::routing::classifier::{
    detect_binary_label, extension_to_config_key, extract_lowercase_extension, has_nom_extension,
    is_known_binary_extension, is_known_handled_extension, is_probably_utf8_text,
    normalize_handled_extension, FileClassifier, FileDispatchResult, KNOWN_HANDLED_EXTENSIONS,
    MAX_RAW_TEXT_FILE_BYTES, TEXT_SNIFF_BYTES,
};
pub use crate::routing::file::{FileHandlerCandidate, ResolvedFileHandler};
pub use crate::routing::link::{LinkHandlerCandidate, ResolvedLinkHandler, KNOWN_LINK_TARGETS};
pub use crate::routing::nom::{ResolvedBlockHandler, ResolvedEntityHandler};
pub use crate::routing::thumbnail::ResolvedThumbnailProvider;
pub use crate::security::{
    classify_risk, classify_risk_metadata, classify_trust_profile, PluginCodeAuditability,
    PluginExecutionModel, PluginIsolationLevel, PluginLifecycleState, PluginStatus,
    PluginTrustPolicy, PluginTrustProfile, PluginTrustRequirement, RiskLevel, WasmAccessState,
    WasmSandboxLimits, DEFAULT_WASM_MAX_FILE_READ_BYTES,
};
pub use crate::sync_contract::{
    ConflictResolutionPolicy, ExternalChangePolicy, MemoryAuthority, PluginSyncReconcileRequest,
    ResolvedSyncRules, SyncDecision, SyncFileState, SyncHookContext, SyncHookKind, SyncRuleSpec,
    SyncStrategy,
};
pub use crate::views::{
    is_builtin_view_field, parse_declarative_view, DeclarativeActionKind, DeclarativeFieldRenderer,
    DeclarativeFieldToken, DeclarativeFilterOp, DeclarativeFilterValue, DeclarativeFloat,
    DeclarativeSortBy, DeclarativeSortDirection, DeclarativeTokenKind, DeclarativeViewActionSpec,
    DeclarativeViewColumnSpec, DeclarativeViewDiagnostic, DeclarativeViewFilterSpec,
    DeclarativeViewSortSpec, DeclarativeViewSourceSpec, DeclarativeViewSpec, DeclarativeViewTarget,
    DeclarativeViewType, DEFAULT_VIEW_ORDER, DEFAULT_VIEW_PAGE_SIZE, MAX_VIEW_ACTIONS,
    MAX_VIEW_COLUMNS, MAX_VIEW_DEPTH, MAX_VIEW_DESCRIPTION_SCALARS, MAX_VIEW_FILE_BYTES,
    MAX_VIEW_FILTERS, MAX_VIEW_FILTER_IN_VALUES, MAX_VIEW_GROUP_ORDER, MAX_VIEW_LABEL_SCALARS,
    MAX_VIEW_PAGE_SIZE, MAX_VIEW_PATH_BYTES, MAX_VIEW_SORTS, MAX_VIEW_TITLE_SCALARS,
    MAX_VIEW_VALUE_BYTES, VIEW_SPEC_VERSION,
};
pub use crate::wasm_runtime::{
    default_wasm_engine, encode_rgba_to_png, NoopWasmEngine, WasmEngine, WasmFileInput,
    WasmInvocationRequest, WasmInvocationResponse, WasmModuleCacheKey, WasmModuleLoader,
    WasmPluginInfo, DEFAULT_MAX_CACHED_WASM_MODULES, HOST_FILE_SIZE_IMPORT, HOST_IMPORT_MODULE,
    HOST_READ_FILE_SLICE_IMPORT, MAX_WASM_FILE_SLICE_BYTES, WASM_ABI_VERSION,
};

#[cfg(feature = "wasm-runtime")]
pub use crate::wasm_runtime::{WasmExecutionMetrics, WasmiEngine};
