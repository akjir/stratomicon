// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Transport-agnostic plugin runtime, `plugin.nom` manifest parser, equal directory and `.nomp`
//! archive package loader, `SemVer` 2.0.0 precedence, trust and risk model, file dispatch
//! classifier, sync rule contracts, and sandboxed WebAssembly engine.
//!
//! `stratomicon-plugin` has zero dependencies on Tauri, `axum`, or `stratomicon-core`.

#![forbid(unsafe_code)]

pub mod classifier;
pub mod error;
pub mod file_routing;
pub mod manifest;
pub mod manifest_types;
pub mod nom_routing;
pub mod package;
pub mod registry;
pub mod security;
pub mod sync_contract;
pub mod version;
pub mod wasm_runtime;
pub mod whitelist;

pub use crate::classifier::{
    detect_binary_label, extension_to_config_key, extract_lowercase_extension, has_nom_extension,
    is_known_binary_extension, is_known_handled_extension, is_probably_utf8_text,
    normalize_handled_extension, FileClassifier, FileDispatchResult, KNOWN_HANDLED_EXTENSIONS,
    MAX_RAW_TEXT_FILE_BYTES, TEXT_SNIFF_BYTES,
};
pub use crate::error::PluginError;
pub use crate::manifest::{
    is_valid_custom_element_tag, is_valid_plugin_identifier, normalize_plugin_relative_path,
    parse_plugin_manifest, validate_manifest_runtime_path, validate_vault_seed_target_path,
    BlockHandlerSpec, ConfigSectionSpec, ConfigTierPolicy, EntityHandlerSpec, FileHandlerMode,
    FileHandlerSpec, PluginManifest, PluginOrigin, PluginPermission, RulesetDeclSpec, UiRegion,
    UiSlotAlignment, UiSlotSpec, UiSpec, VaultSeedSpec, WasmDependencyMode, WasmMode, WasmSpec,
    DEFAULT_HANDLER_PRIORITY, DEFAULT_UI_SLOT_ORDER, MAX_MANIFEST_BLOCK_HANDLERS,
    MAX_MANIFEST_BYTES, MAX_MANIFEST_CONFIG_SECTIONS, MAX_MANIFEST_DEPTH,
    MAX_MANIFEST_ENTITY_HANDLERS, MAX_MANIFEST_FILE_HANDLERS, MAX_MANIFEST_HANDLER_TARGETS,
    MAX_MANIFEST_RULESETS, MAX_MANIFEST_UI_SLOTS, MAX_MANIFEST_VAULT_SEEDS, MAX_RULESET_FILE_BYTES,
    MAX_SEED_FILE_BYTES, PLUGIN_SPEC_VERSION,
};
pub use crate::package::{
    compute_directory_package_sha256, has_nomp_extension, NompArchive, PluginPackageFormat,
    MAX_ARCHIVE_ENTRIES, MAX_ARCHIVE_FILE_BYTES, PLUGIN_PACKAGE_EXTENSION,
    PLUGIN_PACKAGE_MIME_TYPE,
};
pub use crate::registry::{
    ActiveCoreVaultSeed, ActivePluginRuleset, CorePluginLoadReport, CorePluginWhitelist,
    CorePluginWhitelistEntry, FileHandlerCandidate, PluginDescriptor, PluginRegistry,
    RejectedCorePlugin, ResolvedBlockHandler, ResolvedEntityHandler, ResolvedFileHandler,
    StagedExternalPlugins, MAX_REGISTERED_PLUGINS, PLUGIN_MANIFEST_FILE_NAME,
};
pub use crate::security::{
    classify_risk, classify_risk_metadata, PluginLifecycleState, PluginStatus, PluginTrustPolicy,
    RiskLevel, WasmAccessState, WasmSandboxLimits,
};
pub use crate::sync_contract::{
    ConflictResolutionPolicy, ExternalChangePolicy, MemoryAuthority, ResolvedSyncRules,
    SyncDecision, SyncFileState, SyncHookContext, SyncHookKind, SyncRuleSpec, SyncStrategy,
};
pub use crate::version::{PluginVersion, MAX_VERSION_BYTES};
pub use crate::wasm_runtime::{
    default_wasm_engine, NoopWasmEngine, WasmEngine, WasmInvocationRequest, WasmInvocationResponse,
    WasmPluginInfo, WASM_ABI_VERSION,
};

#[cfg(feature = "wasm-runtime")]
pub use crate::wasm_runtime::WasmiEngine;
