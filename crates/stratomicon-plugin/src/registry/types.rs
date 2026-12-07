// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Public and internal data types and capacity bounds for [`crate::registry::PluginRegistry`].

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::manifest::types::{
    BlockHandlerSpec, ConfigSectionSpec, EntityHandlerSpec, FileHandlerSpec, PluginManifest,
    PluginOrigin, PluginPermission, RulesetDeclSpec, UiSlotSpec, UiSpec, VaultSeedSpec, WasmMode,
};
use crate::package::directory::{PluginPackageFormat, PluginPackageSource};
use crate::package::version::PluginVersion;
use crate::security::{PluginStatus, RiskLevel};
use crate::sync_contract::SyncRuleSpec;

/// Maximum number of plugins loaded into a single registry.
pub const MAX_REGISTERED_PLUGINS: usize = 128;

/// Maximum number of candidate plugin packages scanned in a single plugin directory.
pub(crate) const MAX_DISCOVERED_PACKAGES: usize = MAX_REGISTERED_PLUGINS * 4;

/// Validated starter `.nom` seed file read from an active Core plugin (`STRAT-PLUGIN-019`).
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ActiveCoreVaultSeed {
    /// Verified canonical `<plugin_id>` of the owning Core plugin.
    pub plugin_id: String,
    /// Decoded UTF-8 `NOM 1.0.0` starter file source text.
    pub raw_nom: String,
    /// Normalized relative `.nom` source path inside the Core plugin package.
    pub source: String,
    /// Normalized vault-relative `.nom` target destination path.
    pub target: String,
}

/// Validated active-plugin `STRAT-RULESET 0.5.0` `.nom` source ready for host compilation (`STRAT-PLUGIN-014`).
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ActivePluginRuleset {
    /// Verified loader provenance (`core` or `external`).
    pub origin: PluginOrigin,
    /// Normalized relative `.nom` path inside the plugin package.
    pub path: String,
    /// Verified canonical `<plugin_id>` of the active plugin.
    pub plugin_id: String,
    /// Decoded UTF-8 `NOM 1.0.0` `ruleset` source text.
    pub raw_nom: String,
}

/// Serializable metadata snapshot describing one loaded plugin and its current policy status.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginDescriptor {
    /// True when the plugin is currently active under user preference and trust policy.
    pub active: bool,
    /// Declared desktop host-privileged permissions currently approved under hash-pinned policy.
    pub approved_host_permissions: Vec<PluginPermission>,
    /// Declared `.nom` Top-Level Block Web Component handlers.
    pub block_handlers: Vec<BlockHandlerSpec>,
    /// Declared `STRAT-CONFIG 0.8.0` configuration section and tier policy overrides.
    pub config_sections: Vec<ConfigSectionSpec>,
    /// Human-readable description from `plugin.nom`.
    pub description: String,
    /// Persisted user enablement preference (`true` for mandatory Core plugins).
    pub enabled: bool,
    /// Declared `.nom` root Entity Web Component handlers.
    pub entity_handlers: Vec<EntityHandlerSpec>,
    /// Declared file handlers.
    pub file_handlers: Vec<FileHandlerSpec>,
    /// Desktop host-privileged permissions declared by `plugin.nom` (`system_fs:*`, `os:launch`).
    pub host_permissions_declared: Vec<PluginPermission>,
    /// Stable lowercase plugin identifier.
    pub id: String,
    /// Display name from `plugin.nom`.
    pub name: String,
    /// Effective provenance (`core` or `external`).
    pub origin: PluginOrigin,
    /// Backing package format (`archive`, `directory`, or `inline`).
    pub package_format: PluginPackageFormat,
    /// Optional canonical SHA-256 hex digest computed for the plugin runtime package.
    pub package_sha256: Option<String>,
    /// Declared capability permissions.
    pub permissions: Vec<PluginPermission>,
    /// True when this bundled Core plugin is mandatory and always active.
    pub required: bool,
    /// Risk category string (`declarative_only`, `inspectable_script`, `opaque_wasm`, `host_access`, or `opaque_wasm_and_host_access`).
    pub risk_category: String,
    /// Sentence-case UI badge label (`Low`, `Medium`, `High (WASM)`, `High (Host access)`, or `High (WASM + host)`).
    pub risk_label: String,
    /// Automatic risk level (`low`, `medium`, or `high`).
    pub risk_level: RiskLevel,
    /// Declared `STRAT-RULESET 0.5.0` schema files bundled with this plugin.
    pub rulesets: Vec<RulesetDeclSpec>,
    /// Operational status under the active [`crate::security::PluginTrustPolicy`].
    pub status: PluginStatus,
    /// Optional declarative sync rules.
    pub sync: Option<SyncRuleSpec>,
    /// Optional vanilla Web Component UI metadata.
    pub ui: Option<UiSpec>,
    /// Declared App Shell UI slot contributions.
    pub ui_slots: Vec<UiSlotSpec>,
    /// Core-only starter vault seed `.nom` files bundled with this plugin.
    pub vault_seeds: Vec<VaultSeedSpec>,
    /// Semantic version string.
    pub version: String,
    /// True when WASM is approved for this plugin (explicit opt-in for external plugins, implicit for Core WASM).
    pub wasm_approved: bool,
    /// True when the `.wasm` artifact is present in the package or loaded in memory.
    pub wasm_artifact_available: bool,
    /// Declared WASM command identifiers.
    pub wasm_commands: Vec<String>,
    /// True when the manifest declares a `wasm` block.
    pub wasm_declared: bool,
    /// True when WASM is permitted by trust policy and available to execute right now.
    pub wasm_enabled: bool,
    /// Effective WebAssembly dependency mode (`none`, `optional`, or `required`).
    pub wasm_mode: WasmMode,
}

/// Validated external plugin entries staged prior to atomic replacement in `PluginRegistry`.
pub struct StagedExternalPlugins {
    /// Staged external plugin entries ready to commit atomically.
    pub(crate) entries: Vec<RegisteredPlugin>,
}

/// Candidate package discovered during a single directory scan prior to version resolution.
pub(crate) struct DiscoveredPlugin {
    /// Validated `plugin.nom` manifest decoded from the candidate package.
    pub(crate) manifest: PluginManifest,
    /// Unified read-only directory or `.nomp` archive backend.
    pub(crate) package_source: PluginPackageSource,
    /// Parsed `SemVer` 2.0.0 version for precedence ranking.
    pub(crate) version: PluginVersion,
}

/// Internal registry record pairing a validated manifest with provenance and package backend.
pub(crate) struct RegisteredPlugin {
    /// In-memory `STRAT-RULESET 0.5.0` sources registered for synthetic inline plugins.
    pub(crate) inline_rulesets: BTreeMap<String, String>,
    /// In-memory starter vault seed sources registered for synthetic inline Core plugins.
    pub(crate) inline_vault_seeds: BTreeMap<String, String>,
    /// Optional in-memory WebAssembly bytes attached to an inline plugin registration.
    pub(crate) inline_wasm_bytes: Option<Vec<u8>>,
    /// Validated `plugin.nom` manifest.
    pub(crate) manifest: PluginManifest,
    /// Verified loader provenance (`core` or `external`).
    pub(crate) origin: PluginOrigin,
    /// Optional canonical SHA-256 hex digest computed for directory and `.nomp` packages.
    pub(crate) package_sha256: Option<String>,
    /// Backing read-only package source.
    pub(crate) package_source: PluginPackageSource,
    /// Cached `.wasm` artifact availability computed at registration, discovery, or reload time.
    pub(crate) wasm_artifact_available: bool,
}

impl RegisteredPlugin {
    /// Constructs a [`RegisteredPlugin`] and caches `.wasm` artifact availability once.
    #[must_use]
    pub(crate) fn new(
        manifest: PluginManifest,
        origin: PluginOrigin,
        package_source: PluginPackageSource,
        package_sha256: Option<String>,
        inline_wasm_bytes: Option<Vec<u8>>,
    ) -> Self {
        let wasm_artifact_available = manifest.wasm.as_ref().is_some_and(|wasm_spec| {
            inline_wasm_bytes.is_some() || package_source.has_file(&wasm_spec.path)
        });
        Self {
            inline_rulesets: BTreeMap::new(),
            inline_vault_seeds: BTreeMap::new(),
            inline_wasm_bytes,
            manifest,
            origin,
            package_sha256,
            package_source,
            wasm_artifact_available,
        }
    }
}
