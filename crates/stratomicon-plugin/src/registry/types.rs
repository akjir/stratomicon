// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Public and internal data types and capacity bounds for [`crate::registry::PluginRegistry`].

use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::Value as JsonValue;
use stratomicon_library::semver::SemVer;
use stratomicon_library::{constant_time_eq_bytes, sha256_bytes, SHA256_DIGEST_BYTES};

use crate::error::PluginError;
use crate::manifest::types::{
    BlockHandlerSpec, ConfigSectionSpec, EntityHandlerSpec, FileHandlerSpec, LinkHandlerSpec,
    PluginManifest, PluginOrigin, PluginPermission, RulesetDeclSpec, ThumbnailProviderSpec,
    UiSlotSpec, UiSpec, VaultSeedSpec, ViewDeclSpec, WasmMode,
};
use crate::package::directory::{
    ConditionalAssetRequest, ConditionalPluginAssetRead, PluginPackageFormat, PluginPackageSource,
};
use crate::package::safe_fs::{AssetIntegrityCheck, PackageHashSummary, VerifiedPackageFile};
use crate::package::whitelist::CorePluginLoadReport;
use crate::security::{
    PluginCodeAuditability, PluginExecutionModel, PluginIsolationLevel, PluginStatus,
    PluginTrustRequirement, RiskLevel, WasmSandboxLimits,
};
use crate::sync_contract::SyncRuleSpec;
use crate::views::{DeclarativeViewDiagnostic, DeclarativeViewSpec};
use crate::wasm_runtime::{WasmEngine, WasmFileInput, WasmModuleCacheKey};

/// Maximum number of plugins loaded into a single registry.
pub const MAX_REGISTERED_PLUGINS: usize = 128;

/// Maximum cumulative active `STRAT-RULESET` files read across active plugins (`MAX_ACTIVE_RULESETS`).
pub(crate) const MAX_ACTIVE_PLUGIN_RULESETS: usize = 256;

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
    /// True when the owning plugin is a mandatory Core plugin (`origin core`, `required true`).
    pub required: bool,
}

/// Summary produced by resilient external plugin discovery and reload staging.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct ExternalPluginLoadReport {
    /// Older package versions cleanly ignored because a strictly newer valid version is active.
    pub ignored_older_versions: Vec<IgnoredOlderPluginCandidate>,
    /// Number of valid external plugins registered or staged from the scanned directory.
    pub loaded_count: usize,
    /// Non-superseded per-candidate discovery failures skipped without aborting load or policy updates.
    pub skipped: Vec<SkippedPluginCandidate>,
}

/// Older external plugin package ignored cleanly in favor of a strictly newer valid version.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct IgnoredOlderPluginCandidate {
    /// Active winning `SemVer` 2.0.0 version loaded for [`Self::plugin_id`].
    pub active_version: String,
    /// Archive filename or directory basename of the ignored older package.
    pub candidate_name: String,
    /// Validated plugin identifier shared with the winning package.
    pub plugin_id: String,
    /// Optional machine error code when the ignored older package also failed current-spec validation.
    pub superseded_error_code: Option<&'static str>,
    /// Older `SemVer` 2.0.0 version declared by the ignored package.
    pub version: String,
}

/// Non-fatal per-candidate discovery failure recorded while scanning an external plugins directory.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SkippedPluginCandidate {
    /// Archive file name, folder name, or plugin identifier of the skipped candidate.
    pub candidate_name: String,
    /// Stable machine-readable `PluginError::code()` describing the failure class.
    pub error_code: &'static str,
    /// Optional validated plugin identifier parsed from `plugin.nom` when available.
    pub plugin_id: Option<String>,
    /// Explicit sanitized diagnostic naming the candidate and explaining why it could not be loaded.
    pub reason: String,
    /// Optional validated `SemVer` 2.0.0 version parsed from `plugin.nom` when available.
    pub version: Option<String>,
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
    /// Declared settings section and storage bucket overrides.
    pub config_sections: Vec<ConfigSectionSpec>,
    /// Non-crashing diagnostics recorded for any packaged `view_file` that failed validation.
    pub declarative_view_diagnostics: Vec<DeclarativeViewDiagnostic>,
    /// Validated zero-code declarative `.nom` views ready for host rendering.
    pub declarative_views: Vec<DeclarativeViewSpec>,
    /// Human-readable description from `plugin.nom`.
    pub description: String,
    /// True when this plugin was loaded from an explicit desktop `--dev-plugin` directory.
    #[serde(default)]
    pub dev_mode: bool,
    /// True when an in-memory per-session dev trust override is active for this dev plugin.
    #[serde(default)]
    pub dev_trust_active: bool,
    /// Persisted user enablement preference (`true` for mandatory Core plugins).
    pub enabled: bool,
    /// Declared `.nom` root Entity Web Component handlers.
    pub entity_handlers: Vec<EntityHandlerSpec>,
    /// Execution model describing how this plugin runs inside the host runtime.
    pub execution_model: PluginExecutionModel,
    /// Declared file handlers.
    pub file_handlers: Vec<FileHandlerSpec>,
    /// Core-only Global Store domains readable by this plugin.
    #[serde(default)]
    pub global_read_domains: Vec<String>,
    /// Core-only Global Store domains writable by this plugin.
    #[serde(default)]
    pub global_write_domains: Vec<String>,
    /// Desktop host-privileged permissions declared by `plugin.nom` (`system_fs:*`, `os:launch`).
    pub host_permissions_declared: Vec<PluginPermission>,
    /// Stable lowercase plugin identifier.
    pub id: String,
    /// Technical runtime isolation boundary actually enforced for this plugin.
    pub isolation_level: PluginIsolationLevel,
    /// Declared external URL and local path link handlers.
    #[serde(default)]
    pub link_handlers: Vec<LinkHandlerSpec>,
    /// Declared `requires` plugin identifiers that are currently missing or inactive.
    #[serde(default)]
    pub missing_dependencies: Vec<String>,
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
    /// Canonical plugin identifiers declared in `plugin.requires`.
    #[serde(default)]
    pub requires: Vec<String>,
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
    /// Declared WASM thumbnail providers for non-`.nom` file extensions and MIME types.
    #[serde(default)]
    pub thumbnail_providers: Vec<ThumbnailProviderSpec>,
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

/// Validated Core plugins, load report, and excluded Core IDs staged prior to atomic
/// replacement in [`crate::registry::PluginRegistry`].
pub struct PreparedCorePluginsReload {
    /// Structured Core plugin load and whitelist rejection report.
    pub(crate) report: CorePluginLoadReport,
    /// Staged Core plugin entries and excluded Core IDs ready to commit atomically.
    pub(crate) staged: StagedCorePlugins,
}

impl PreparedCorePluginsReload {
    /// Consumes this staged reload and returns its [`CorePluginLoadReport`].
    #[must_use]
    pub fn into_report(self) -> CorePluginLoadReport {
        self.report
    }

    /// Returns the number of Core plugins staged for activation.
    #[must_use]
    pub fn loaded_count(&self) -> usize {
        self.staged.entries.len()
    }

    /// Returns the structured Core plugin load and rejection report captured during preparation.
    #[must_use]
    pub const fn report(&self) -> &CorePluginLoadReport {
        &self.report
    }
}

/// Self-contained validated WASM invocation handle safe to execute completely off-lock.
pub struct PreparedWasmInvocation {
    pub(crate) cache_key: WasmModuleCacheKey,
    pub(crate) command: String,
    pub(crate) engine: Arc<dyn WasmEngine>,
    pub(crate) inline_wasm_bytes: Option<Arc<[u8]>>,
    pub(crate) limits: WasmSandboxLimits,
    pub(crate) origin: PluginOrigin,
    pub(crate) package_sha256: Option<String>,
    pub(crate) package_source: PluginPackageSource,
    pub(crate) plugin_id: String,
    pub(crate) verified_wasm_sha256: Option<[u8; SHA256_DIGEST_BYTES]>,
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
                self.origin,
                self.verified_wasm_sha256,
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
    pub(crate) integrity: AssetIntegrityCheck,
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
    /// Returns [`PluginError`] when the asset is missing, invalid, exceeds `max_bytes`, or fails
    /// load-time integrity verification.
    pub fn compute_etag(&self, max_bytes: usize) -> Result<String, PluginError> {
        self.package_source.compute_asset_etag(
            &self.asset_path,
            self.package_sha256.as_deref(),
            max_bytes,
            self.integrity,
        )
    }

    /// Returns the verified loader provenance (`core` or `external`) of the owning plugin.
    #[must_use]
    pub const fn origin(&self) -> PluginOrigin {
        self.origin
    }

    /// Reads the contained asset bytes off-lock while enforcing `max_bytes` and load-time pinning.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] when the asset is missing, invalid, exceeds `max_bytes`, or fails
    /// load-time SHA-256 verification.
    pub fn read_bytes(&self, max_bytes: usize) -> Result<Vec<u8>, PluginError> {
        self.package_source
            .read_file_verified(&self.asset_path, max_bytes, self.integrity)
    }

    /// Evaluates `If-None-Match`, `Range`, and `GET`/`HEAD` off-lock against a single opened file
    /// descriptor (for directory packages) or verified archive entry (for `.nomp` packages) so
    /// `ETag`, `total_size`, and returned bytes always describe the exact same verified asset version.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] when the asset is missing, invalid, escapes containment, exceeds
    /// `max_bytes`, or fails load-time SHA-256 verification.
    pub fn read_conditional(
        &self,
        head_only: bool,
        if_none_match: Option<&str>,
        range_header: Option<&str>,
        max_bytes: usize,
    ) -> Result<ConditionalPluginAssetRead, PluginError> {
        self.read_conditional_with_if_range(head_only, if_none_match, None, range_header, max_bytes)
    }

    /// Evaluates `If-None-Match`, `If-Range` (strong comparison per RFC 9110 Section 13.1.5),
    /// `Range`, and `GET`/`HEAD` off-lock against a single opened file descriptor (for directory
    /// packages) or verified archive entry (for `.nomp` packages).
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] when the asset is missing, invalid, escapes containment, exceeds
    /// `max_bytes`, or fails load-time SHA-256 verification.
    pub fn read_conditional_with_if_range(
        &self,
        head_only: bool,
        if_none_match: Option<&str>,
        if_range: Option<&str>,
        range_header: Option<&str>,
        max_bytes: usize,
    ) -> Result<ConditionalPluginAssetRead, PluginError> {
        let request = ConditionalAssetRequest {
            head_only,
            if_none_match,
            if_range,
            integrity: self.integrity,
            max_bytes,
            package_sha256: self.package_sha256.as_deref(),
            range_header,
            raw_relative_path: &self.asset_path,
        };
        self.package_source.read_asset_conditional(&request)
    }

    /// Reads at most `length` bytes starting at `start` off-lock while enforcing `max_bytes` and
    /// load-time SHA-256 verification when pinned.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] when the asset is missing, invalid, exceeds `max_bytes`, or fails
    /// load-time SHA-256 verification.
    pub fn read_range(
        &self,
        start: u64,
        length: usize,
        max_bytes: usize,
    ) -> Result<Vec<u8>, PluginError> {
        self.package_source.read_file_range(
            &self.asset_path,
            start,
            length,
            max_bytes,
            self.integrity,
        )
    }

    /// Computes both the quoted HTTP `ETag` validator and exact byte size without reading or
    /// decompressing the file body.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] when the asset is missing, invalid, exceeds `max_bytes`, or fails
    /// load-time integrity verification.
    pub fn stat_etag_and_size(&self, max_bytes: usize) -> Result<(String, u64), PluginError> {
        self.package_source.compute_asset_etag_and_size(
            &self.asset_path,
            self.package_sha256.as_deref(),
            max_bytes,
            self.integrity,
        )
    }

    /// Returns the exact asset byte size without reading or decompressing the file body.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] when the asset is missing, invalid, exceeds `max_bytes`, or fails
    /// load-time integrity verification.
    pub fn stat_size(&self, max_bytes: usize) -> Result<u64, PluginError> {
        self.stat_etag_and_size(max_bytes).map(|(_, size)| size)
    }
}

/// Validated external plugin entries staged prior to atomic replacement in `PluginRegistry`.
pub struct StagedExternalPlugins {
    /// Staged external plugin entries ready to commit atomically.
    pub(crate) entries: Vec<RegisteredPlugin>,
}

/// Candidate package discovered during a single directory scan prior to version resolution.
pub(crate) struct DiscoveredPlugin {
    /// Archive filename or direct child directory basename for diagnostics and tie reporting.
    pub(crate) candidate_name: String,
    /// Non-crashing validation diagnostics for any malformed `view_file` definitions.
    pub(crate) declarative_view_diagnostics: Vec<DeclarativeViewDiagnostic>,
    /// Validated declarative `.nom` views loaded from the candidate package.
    pub(crate) declarative_views: Vec<DeclarativeViewSpec>,
    /// Validated `plugin.nom` manifest decoded from the candidate package.
    pub(crate) manifest: PluginManifest,
    /// Unified read-only directory or `.nomp` archive backend.
    pub(crate) package_source: PluginPackageSource,
    /// Load-time digests of `plugin.nom`, rulesets, seeds, and views parsed prior to package hashing.
    pub(crate) parsed_file_digests: BTreeMap<String, VerifiedPackageFile>,
    /// Parsed `SemVer` 2.0.0 version for precedence ranking.
    pub(crate) version: SemVer,
}

/// Internal registry record pairing a validated manifest with provenance and package backend.
pub(crate) struct RegisteredPlugin {
    /// Non-crashing validation diagnostics for any malformed `view_file` definitions.
    pub(crate) declarative_view_diagnostics: Vec<DeclarativeViewDiagnostic>,
    /// Validated declarative `.nom` views loaded from disk, archive, or inline registration.
    pub(crate) declarative_views: Vec<DeclarativeViewSpec>,
    /// True when this plugin was loaded from an explicit desktop `--dev-plugin` directory.
    pub(crate) dev_mode: bool,
    /// Canonical root directory when loaded as a dev-mode directory plugin (`dev_mode == true`).
    pub(crate) dev_root: Option<PathBuf>,
    /// In-memory `STRAT-RULESET 0.5.0` sources registered for synthetic inline plugins.
    pub(crate) inline_rulesets: BTreeMap<String, String>,
    /// In-memory starter vault seed sources registered for synthetic inline Core plugins.
    pub(crate) inline_vault_seeds: BTreeMap<String, String>,
    /// In-memory declarative `.nom` views keyed by normalized declared `view_file.path`.
    pub(crate) inline_views: BTreeMap<String, DeclarativeViewSpec>,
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
    /// Bounded per-file load-time digests captured during canonical package hashing.
    pub(crate) verified_file_digests: BTreeMap<String, VerifiedPackageFile>,
    /// Verified load-time SHA-256 digest of the packaged `.wasm` artifact captured during hashing.
    pub(crate) verified_wasm_sha256: Option<[u8; SHA256_DIGEST_BYTES]>,
    /// Cached `.wasm` artifact availability computed at registration, discovery, or reload time.
    pub(crate) wasm_artifact_available: bool,
    /// True when this Core plugin passed [`crate::package::CorePluginWhitelist`] verification.
    pub(crate) whitelist_verified: bool,
}

/// Owned initialization payload used to construct a [`RegisteredPlugin`].
pub(crate) struct RegisteredPluginInit {
    pub(crate) declarative_view_diagnostics: Vec<DeclarativeViewDiagnostic>,
    pub(crate) declarative_views: Vec<DeclarativeViewSpec>,
    pub(crate) hash_summary: Option<PackageHashSummary>,
    pub(crate) inline_wasm_bytes: Option<Vec<u8>>,
    pub(crate) manifest: PluginManifest,
    pub(crate) origin: PluginOrigin,
    pub(crate) package_source: PluginPackageSource,
    pub(crate) whitelist_verified: bool,
}

impl RegisteredPlugin {
    /// Constructs a [`RegisteredPlugin`], precomputes any inline WASM SHA-256, pins per-file and
    /// `.wasm` digests captured during canonical hashing, and caches `.wasm` availability once.
    #[must_use]
    pub(crate) fn new(init: RegisteredPluginInit) -> Self {
        let (package_sha256, verified_file_digests) = match init.hash_summary {
            Some(summary) => (Some(summary.package_sha256), summary.file_digests),
            None => (None, BTreeMap::new()),
        };
        let verified_wasm_sha256 = init.manifest.wasm.as_ref().and_then(|wasm_spec| {
            verified_file_digests
                .get(&wasm_spec.path)
                .map(|file| file.sha256)
        });
        let inline_wasm_bytes: Option<Arc<[u8]>> = init.inline_wasm_bytes.map(Arc::from);
        let inline_wasm_sha256 = inline_wasm_bytes.as_deref().map(sha256_bytes);
        let (dev_mode, dev_root) = match &init.package_source {
            PluginPackageSource::DevDirectory { canonical_root, .. } => {
                (true, Some(canonical_root.clone()))
            }
            PluginPackageSource::Archive(_)
            | PluginPackageSource::Directory(_)
            | PluginPackageSource::Inline => (false, None),
        };
        let wasm_artifact_available = init.manifest.wasm.as_ref().is_some_and(|wasm_spec| {
            inline_wasm_bytes.is_some()
                || verified_wasm_sha256.is_some()
                || (package_sha256.is_none() && init.package_source.has_file(&wasm_spec.path))
        });
        Self {
            declarative_view_diagnostics: init.declarative_view_diagnostics,
            declarative_views: init.declarative_views,
            dev_mode,
            dev_root,
            inline_rulesets: BTreeMap::new(),
            inline_vault_seeds: BTreeMap::new(),
            inline_views: BTreeMap::new(),
            inline_wasm_bytes,
            inline_wasm_sha256,
            manifest: init.manifest,
            origin: init.origin,
            package_sha256,
            package_source: init.package_source,
            verified_file_digests,
            verified_wasm_sha256,
            wasm_artifact_available,
            whitelist_verified: init.whitelist_verified,
        }
    }

    /// Returns the asset integrity verification policy for `normalized_relative_path`.
    ///
    /// Enforces load-time SHA-256 pinning for whitelist-verified Core plugins and all packaged
    /// External plugins while preserving live dev-mode UI asset reads for unverified Core loads.
    #[must_use]
    pub(crate) fn asset_integrity_for(
        &self,
        normalized_relative_path: &str,
    ) -> AssetIntegrityCheck {
        if self.package_sha256.is_none() {
            return AssetIntegrityCheck::Unpinned;
        }
        if self.origin == PluginOrigin::Core && !self.whitelist_verified {
            return AssetIntegrityCheck::Unpinned;
        }
        AssetIntegrityCheck::Pinned {
            expected: self
                .verified_file_digests
                .get(normalized_relative_path)
                .copied(),
            origin: self.origin,
        }
    }

    /// Returns strict load-time SHA-256 pinning for declared ruleset and vault-seed reads on any
    /// packaged plugin (Core or External).
    #[must_use]
    pub(crate) fn declared_artifact_integrity_for(
        &self,
        normalized_relative_path: &str,
    ) -> AssetIntegrityCheck {
        if self.package_sha256.is_none() {
            return AssetIntegrityCheck::Unpinned;
        }
        AssetIntegrityCheck::Pinned {
            expected: self
                .verified_file_digests
                .get(normalized_relative_path)
                .copied(),
            origin: self.origin,
        }
    }
}

/// Validated Core plugin entries and startup-exclusion IDs staged prior to atomic replacement.
pub(crate) struct StagedCorePlugins {
    /// Staged Core plugin entries ready to commit atomically.
    pub(crate) entries: Vec<(String, RegisteredPlugin)>,
    /// Core plugin identifiers skipped by active startup exclusions during this scan.
    pub(crate) excluded_core_ids: BTreeSet<String>,
}

/// Loads `.wasm` bytes from inline memory or backing package on compiled-module cache miss and
/// verifies packaged bytes against the load-time `verified_wasm_sha256` digest in constant time.
pub(crate) fn load_wasm_bytes_for_plan(
    inline_wasm_bytes: Option<&[u8]>,
    package_source: &PluginPackageSource,
    wasm_path: &str,
    origin: PluginOrigin,
    verified_wasm_sha256: Option<[u8; SHA256_DIGEST_BYTES]>,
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
    let loaded = package_source
        .read_file(wasm_path, max_module_bytes)
        .map_err(|error| match error {
            PluginError::AssetNotFound => PluginError::WasmArtifactMissing,
            PluginError::AssetTooLarge { length, max_length } => {
                PluginError::WasmModuleTooLarge { length, max_length }
            }
            other => other,
        })?;
    let Some(expected_digest) = verified_wasm_sha256 else {
        return Err(wasm_integrity_mismatch_error(origin));
    };
    let actual_digest = sha256_bytes(&loaded);
    if !constant_time_eq_bytes(&actual_digest, &expected_digest) {
        return Err(wasm_integrity_mismatch_error(origin));
    }
    Ok(loaded)
}

/// Returns the fail-closed integrity error used when a lazily loaded `.wasm` binary diverges
/// from the verified load-time digest.
fn wasm_integrity_mismatch_error(origin: PluginOrigin) -> PluginError {
    match origin {
        PluginOrigin::Core => PluginError::CorePluginHashMismatch,
        PluginOrigin::External => PluginError::WasmExecutionFailed {
            reason: "plugin WASM binary digest does not match verified package".into(),
        },
    }
}
