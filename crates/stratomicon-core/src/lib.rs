// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Isolated library crate providing Stratomicon's domain logic, `.nom` processing, `SQLite`
//! indexing, file dispatch classification, plugin runtime integration, and local vault operations
//! through a single public facade ([`CoreApi`]).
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
//! use stratomicon_core::nom_parser::parse_nom_document;
//! ```
//!
//! ```compile_fail
//! use stratomicon_core::VaultService;
//! ```

#![forbid(unsafe_code)]

mod api;
mod config;
mod config_nom;
#[deprecated(
    note = "Legacy pre-1.0 config.nom parser; kept temporarily for one-time migration into STRAT-CONFIG 0.8.0"
)]
mod config_parser;
mod config_types;
mod error;
mod events;
mod files;
mod fs_util;
mod index;
#[deprecated(
    note = "Legacy pre-1.0 NOM inline helper; kept temporarily until full NOM Base 1.0.0 document migration"
)]
mod inline;
mod logging;
mod logging_store;
#[deprecated(
    note = "Legacy pre-1.0 NOM document model; kept temporarily until full NOM Base 1.0.0 document migration"
)]
mod model;
#[deprecated(
    note = "Legacy pre-1.0 NOM diagnostic type; kept temporarily until full NOM Base 1.0.0 document migration"
)]
mod nom_diagnostic;
#[deprecated(
    note = "Legacy pre-1.0 NOM lexer; kept temporarily until full NOM Base 1.0.0 document migration"
)]
mod nom_lexer;
#[deprecated(
    note = "Legacy pre-1.0 NOM parser; kept temporarily until full NOM Base 1.0.0 document migration"
)]
mod nom_parser;
#[deprecated(
    note = "Legacy pre-1.0 NOM serializer; kept temporarily until full NOM Base 1.0.0 document migration"
)]
mod nom_serializer;
mod ruleset;
mod runtime;
mod starter_vault;
mod vault;
mod vault_registry;

pub use serde_json::Value as JsonValue;
pub use stratomicon_plugin::{
    ActivePluginRuleset, ConfigSectionSpec, ConfigTierPolicy, ConflictResolutionPolicy,
    CorePluginLoadReport, CorePluginWhitelist, CorePluginWhitelistEntry, ExternalChangePolicy,
    FileDispatchResult, FileHandlerMode, FileHandlerSpec, MemoryAuthority, PluginDescriptor,
    PluginError, PluginOrigin, PluginPackageFormat, PluginPermission, PluginStatus,
    RejectedCorePlugin, ResolvedSyncRules, RiskLevel, RulesetDeclSpec, SyncRuleSpec, SyncStrategy,
    UiRegion, UiSlotAlignment, UiSlotSpec, UiSpec, WasmDependencyMode, WasmMode,
    MAX_MANIFEST_CONFIG_SECTIONS, MAX_MANIFEST_RULESETS, MAX_MANIFEST_UI_SLOTS,
    MAX_RULESET_FILE_BYTES, PLUGIN_PACKAGE_EXTENSION, PLUGIN_SPEC_VERSION,
};

pub use crate::api::{CoreApi, RuntimeStatus};
pub use crate::config::{
    ConfigDocument, ConfigScope, ConfigSnapshot, ConfigValue, CONFIG_FILE_NAME,
    DEFAULT_EDITOR_TAB_WIDTH, DEFAULT_SERVER_BIND_ADDRESS, MAX_CONFIG_FILE_BYTES,
    MAX_CONFIG_LIST_ITEMS, MAX_CONFIG_OPTIONS_PER_SCOPE, MAX_CONFIG_SCOPES,
    MAX_CONFIG_STRING_BYTES, MAX_EDITOR_TAB_WIDTH, MIN_EDITOR_TAB_WIDTH,
};
pub use crate::error::CoreError;
pub use crate::events::{
    CoreEvent, CoreEventEnvelope, EventCallback, EventReplay, EventSubscriptionId,
    ExternalFileReconcileOutcome, MutationSource, VaultFileChangeKind, MAX_EVENT_SUBSCRIBERS,
    MAX_RETAINED_EVENTS,
};
pub use crate::files::{
    FileHandlerPluginOption, FileHandlerPreferenceEntry, MovedVaultFile, OpenedVaultFile,
    RawTextFileDetail, RenamedFolder, VaultBinaryFile, VaultFileEntry,
};
pub use crate::index::DocumentFilter;
pub use crate::logging::{
    LogLevel, LogLineEntry, LogMetadata, LogSnapshot, LogSource, LogSubsystem, MAX_LOG_FILE_BYTES,
    MAX_LOG_LINES, MAX_RETAINED_LOG_DAYS, MAX_RETAINED_LOG_FILES,
};
pub use crate::model::{
    BacklinkEntry, BlockPayload, CalloutTone, ChecklistItem, CustomBlockEntry, DocumentKind,
    DocumentSummary, IndexStats, NomBlock, NomDocument, OutgoingLinkEntry, PropertyEntry,
    QueryBlock, QueryBlockResult, DEFAULT_QUERY_LIMIT, MAX_HEADING_LEVEL, MIN_HEADING_LEVEL,
};
pub use crate::nom_diagnostic::NomDiagnostic;
pub use crate::ruleset::{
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
pub use crate::runtime::{CoreVaultPhase, RuntimeHealth, RuntimeMode};
pub use crate::vault::{CreateDocumentRequest, DocumentDetail, RawNomSaveResult, VaultSnapshot};
pub use crate::vault_registry::{
    VaultEntry, VaultMutationResult, VaultRegistrySnapshot, MAX_KNOWN_VAULTS, MAX_VAULT_NAME_BYTES,
};
pub use stratomicon_library::{NomBaseError, NomBaseErrorCode};
