// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Public and internal data types and capacity bounds for [`crate::registry::PluginRegistry`].

use std::collections::BTreeMap;
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::Value as JsonValue;
use stratomicon_library::semver::SemVer;
use stratomicon_library::{sha256_bytes, SHA256_DIGEST_BYTES};

use crate::error::PluginError;
use crate::manifest::types::{
    BlockHandlerSpec, ConfigSectionSpec, EntityHandlerSpec, FileHandlerSpec, PluginManifest,
    PluginOrigin, PluginPermission, RulesetDeclSpec, UiSlotSpec, UiSpec, VaultSeedSpec,
    ViewDeclSpec, WasmMode,
};
use crate::package::directory::{PluginPackageFormat, PluginPackageSource};
use crate::security::{
    PluginCodeAuditability, PluginExecutionModel, PluginIsolationLevel, PluginStatus,
    PluginTrustRequirement, RiskLevel, WasmSandboxLimits,
};
use crate::sync_contract::SyncRuleSpec;
use crate::views::{DeclarativeViewDiagnostic, DeclarativeViewSpec};
use crate::wasm_runtime::{WasmEngine, WasmFileInput, WasmModuleCacheKey};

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

/// Summary produced by resilient external plugin discovery (`load_external_plugins_dir_resilient`).
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct ExternalPluginLoadReport {
    /// Number of valid external plugins registered from the scanned directory.
    pub loaded_count: usize,
    /// Per-candidate discovery errors skipped without aborting vault open.
    pub skipped: Vec<SkippedPluginCandidate>,
}

/// Non-fatal per-candidate discovery failure recorded while scanning an external plugins directory.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SkippedPluginCandidate {
    /// File name, folder name, or plugin identifier of the skipped candidate.
    pub candidate_name: String,
    /// Sanitized diagnostic explaining why the candidate could not be loaded.
    pub reason: String,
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
    /// Source code auditability classification (intentionally separate from runtime isolation).
    pub code_auditability: PluginCodeAuditability,
    /// Core-only built-in `config.nom` module sections writable by this plugin.
    #[serde(default)]
    pub config_modules: Vec<String>,
    /// Declared `STRAT-CONFIG 0.8.0` configuration section and tier policy overrides.
    pub config_sections: Vec<ConfigSectionSpec>,
    /// Non-crashing diagnostics recorded for any packaged `view_file` that failed validation.
    pub declarative_view_diagnostics: Vec<DeclarativeViewDiagnostic>,
    /// Validated zero-code declarative `.nom` views ready for host rendering.
    pub declarative_views: Vec<DeclarativeViewSpec>,
    /// Human-readable description from `plugin.nom`.
    pub description: String,
    /// Persisted user enablement preference (`true` for mandatory Core plugins).
    pub enabled: bool,
    /// Declared `.nom` root Entity Web Component handlers.
    pub entity_handlers: Vec<EntityHandlerSpec>,
    /// Execution model describing how this plugin runs inside the host runtime.
    pub execution_model: PluginExecutionModel,
    /// Declared file handlers.
    pub file_handlers: Vec<FileHandlerSpec>,
    /// Desktop host-privileged permissions declared by `plugin.nom` (`system_fs:*`, `os:launch`).
    pub host_permissions_declared: Vec<PluginPermission>,
    /// Stable lowercase plugin identifier.
    pub id: String,
    /// Technical runtime isolation boundary actually enforced for this plugin.
    pub isolation_level: PluginIsolationLevel,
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
    /// User trust and explicit-consent requirement derived from origin and execution model.
    pub trust_requirement: PluginTrustRequirement,
    /// Optional vanilla Web Component UI metadata.
    pub ui: Option<UiSpec>,
    /// Declared App Shell UI slot contributions.
    pub ui_slots: Vec<UiSlotSpec>,
    /// Core-only starter vault seed `.nom` files bundled with this plugin.
    pub vault_seeds: Vec<VaultSeedSpec>,
    /// Semantic version string.
    pub version: String,
    /// Declared zero-code `.nom` view file references from `plugin.nom`.
    pub views: Vec<ViewDeclSpec>,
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

/// Self-contained validated WASM invocation handle safe to execute completely off-lock.
pub struct PreparedWasmInvocation {
    pub(crate) cache_key: WasmModuleCacheKey,
    pub(crate) command: String,
    pub(crate) engine: Arc<dyn WasmEngine>,
    pub(crate) inline_wasm_bytes: Option<Arc<[u8]>>,
    pub(crate) limits: WasmSandboxLimits,
    pub(crate) package_sha256: Option<String>,
    pub(crate) package_source: PluginPackageSource,
    pub(crate) plugin_id: String,
    pub(crate) wasm_path: String,
}

impl PreparedWasmInvocation {
    /// Returns the declared command name targeted by this invocation.
    #[must_use]
    pub fn command(&self) -> &str {
        self.command.as_str()
    }

    /// Executes the validated command inside a fresh sandboxed WASM ABI `v2` instance without
    /// holding any registry lock, loading `.wasm` bytes only on compiled-module cache miss.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] when reading on cache miss, validation, fuel, memory, or guest logic fail.
    pub fn execute(
        &self,
        payload: &JsonValue,
        file_input: &WasmFileInput,
    ) -> Result<JsonValue, PluginError> {
        let mut loader = || {
            load_wasm_bytes_for_plan(
                self.inline_wasm_bytes.as_deref(),
                &self.package_source,
                &self.wasm_path,
                self.limits.max_module_bytes,
            )
        };
        self.engine.invoke_command(
            &self.cache_key,
            &mut loader,
            &self.command,
            payload,
            file_input,
            &self.limits,
        )
    }

    /// Returns the sandbox limits captured when this invocation was prepared.
    #[must_use]
    pub const fn limits(&self) -> WasmSandboxLimits {
        self.limits
    }

    /// Returns the canonical package SHA-256 hex digest captured when this invocation was prepared.
    #[must_use]
    pub fn package_sha256(&self) -> Option<&str> {
        self.package_sha256.as_deref()
    }

    /// Returns the verified canonical plugin identifier owning this invocation.
    #[must_use]
    pub fn plugin_id(&self) -> &str {
        self.plugin_id.as_str()
    }
}

/// Self-contained read-only handle to a validated active plugin asset for off-lock `ETag` and reads.
#[derive(Clone, Debug)]
pub struct ResolvedPluginAsset {
    pub(crate) asset_path: String,
    pub(crate) origin: PluginOrigin,
    pub(crate) package_sha256: Option<String>,
    pub(crate) package_source: PluginPackageSource,
}

impl ResolvedPluginAsset {
    /// Returns the normalized relative path of this plugin asset.
    #[must_use]
    pub fn asset_path(&self) -> &str {
        self.asset_path.as_str()
    }

    /// Computes a lightweight quoted HTTP `ETag` validator without reading or decompressing the file body.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] when the asset is missing, invalid, or exceeds `max_bytes`.
    pub fn compute_etag(&self, max_bytes: usize) -> Result<String, PluginError> {
        self.package_source.compute_asset_etag(
            &self.asset_path,
            self.package_sha256.as_deref(),
            max_bytes,
        )
    }

    /// Returns the verified loader provenance (`core` or `external`) of the owning plugin.
    #[must_use]
    pub const fn origin(&self) -> PluginOrigin {
        self.origin
    }

    /// Reads the contained asset bytes off-lock while enforcing `max_bytes`.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] when the asset is missing, invalid, or exceeds `max_bytes`.
    pub fn read_bytes(&self, max_bytes: usize) -> Result<Vec<u8>, PluginError> {
        self.package_source.read_file(&self.asset_path, max_bytes)
    }

    /// Reads at most `length` bytes starting at `start` off-lock while enforcing `max_bytes`.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] when the asset is missing, invalid, or exceeds `max_bytes`.
    pub fn read_range(
        &self,
        start: u64,
        length: usize,
        max_bytes: usize,
    ) -> Result<Vec<u8>, PluginError> {
        self.package_source
            .read_file_range(&self.asset_path, start, length, max_bytes)
    }

    /// Computes both the quoted HTTP `ETag` validator and exact byte size without reading or
    /// decompressing the file body.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] when the asset is missing, invalid, or exceeds `max_bytes`.
    pub fn stat_etag_and_size(&self, max_bytes: usize) -> Result<(String, u64), PluginError> {
        self.package_source.compute_asset_etag_and_size(
            &self.asset_path,
            self.package_sha256.as_deref(),
            max_bytes,
        )
    }

    /// Returns the exact asset byte size without reading or decompressing the file body.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] when the asset is missing, invalid, or exceeds `max_bytes`.
    pub fn stat_size(&self, max_bytes: usize) -> Result<u64, PluginError> {
        self.stat_etag_and_size(max_bytes).map(|(_, size)| size)
    }
}

/// Loads `.wasm` bytes from inline memory or backing package on compiled-module cache miss.
pub(crate) fn load_wasm_bytes_for_plan(
    inline_wasm_bytes: Option<&[u8]>,
    package_source: &PluginPackageSource,
    wasm_path: &str,
    max_module_bytes: usize,
) -> Result<Vec<u8>, PluginError> {
    if let Some(inline_bytes) = inline_wasm_bytes {
        if inline_bytes.len() > max_module_bytes {
            return Err(PluginError::WasmModuleTooLarge {
                length: inline_bytes.len(),
                max_length: max_module_bytes,
            });
        }
        return Ok(inline_bytes.to_vec());
    }
    package_source
        .read_file(wasm_path, max_module_bytes)
        .map_err(|error| match error {
            PluginError::AssetNotFound => PluginError::WasmArtifactMissing,
            PluginError::AssetTooLarge { length, max_length } => {
                PluginError::WasmModuleTooLarge { length, max_length }
            }
            other => other,
        })
}

/// Validated external plugin entries staged prior to atomic replacement in `PluginRegistry`.
pub struct StagedExternalPlugins {
    /// Staged external plugin entries ready to commit atomically.
    pub(crate) entries: Vec<RegisteredPlugin>,
}

/// Candidate package discovered during a single directory scan prior to version resolution.
pub(crate) struct DiscoveredPlugin {
    /// Non-crashing validation diagnostics for any malformed `view_file` definitions.
    pub(crate) declarative_view_diagnostics: Vec<DeclarativeViewDiagnostic>,
    /// Validated declarative `.nom` views loaded from the candidate package.
    pub(crate) declarative_views: Vec<DeclarativeViewSpec>,
    /// Validated `plugin.nom` manifest decoded from the candidate package.
    pub(crate) manifest: PluginManifest,
    /// Unified read-only directory or `.nomp` archive backend.
    pub(crate) package_source: PluginPackageSource,
    /// Parsed `SemVer` 2.0.0 version for precedence ranking.
    pub(crate) version: SemVer,
}

/// Internal registry record pairing a validated manifest with provenance and package backend.
pub(crate) struct RegisteredPlugin {
    /// Non-crashing validation diagnostics for any malformed `view_file` definitions.
    pub(crate) declarative_view_diagnostics: Vec<DeclarativeViewDiagnostic>,
    /// Validated declarative `.nom` views loaded from disk, archive, or inline registration.
    pub(crate) declarative_views: Vec<DeclarativeViewSpec>,
    /// In-memory `STRAT-RULESET 0.5.0` sources registered for synthetic inline plugins.
    pub(crate) inline_rulesets: BTreeMap<String, String>,
    /// In-memory starter vault seed sources registered for synthetic inline Core plugins.
    pub(crate) inline_vault_seeds: BTreeMap<String, String>,
    /// Optional shared in-memory WebAssembly bytes attached to an inline plugin registration.
    pub(crate) inline_wasm_bytes: Option<Arc<[u8]>>,
    /// Precomputed SHA-256 digest of `inline_wasm_bytes`, computed once at registration.
    pub(crate) inline_wasm_sha256: Option<[u8; SHA256_DIGEST_BYTES]>,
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
    /// Constructs a [`RegisteredPlugin`], precomputes any inline WASM SHA-256, and caches
    /// `.wasm` artifact availability once.
    #[must_use]
    pub(crate) fn new(
        manifest: PluginManifest,
        origin: PluginOrigin,
        package_source: PluginPackageSource,
        package_sha256: Option<String>,
        inline_wasm_bytes: Option<Vec<u8>>,
        declarative_views: Vec<DeclarativeViewSpec>,
        declarative_view_diagnostics: Vec<DeclarativeViewDiagnostic>,
    ) -> Self {
        let inline_wasm_bytes: Option<Arc<[u8]>> = inline_wasm_bytes.map(Arc::from);
        let inline_wasm_sha256 = inline_wasm_bytes.as_deref().map(sha256_bytes);
        let wasm_artifact_available = manifest.wasm.as_ref().is_some_and(|wasm_spec| {
            inline_wasm_bytes.is_some() || package_source.has_file(&wasm_spec.path)
        });
        Self {
            declarative_view_diagnostics,
            declarative_views,
            inline_rulesets: BTreeMap::new(),
            inline_vault_seeds: BTreeMap::new(),
            inline_wasm_bytes,
            inline_wasm_sha256,
            manifest,
            origin,
            package_sha256,
            package_source,
            wasm_artifact_available,
        }
    }
}
