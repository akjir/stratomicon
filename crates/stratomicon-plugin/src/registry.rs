// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Runtime plugin discovery (equal unpacked directories and `.nomp` ZIP archives),
//! `SemVer` 2.0.0 version precedence, deterministic file-handler routing, bounded asset reading,
//! and sandboxed command/hook invocation.
//!
//! # Package Version and Format Precedence
//!
//! When multiple packages inside the same plugin directory declare the same `plugin_id`:
//! 1. Highest `SemVer` 2.0.0 `version` wins regardless of whether it is a directory or `.nomp` archive.
//! 2. On equal `SemVer`, an unpacked directory takes precedence over a `.nomp` archive.
//! 3. Ambiguous ties at the winning `(version, format)` pair return [`PluginError::DuplicatePluginId`].
//!
//! # File Handler Precedence Rule
//!
//! When multiple registered plugins match a vault file (by lowercase extension or MIME type),
//! [`PluginRegistry::resolve_file_handler`] picks the winner deterministically by:
//! 1. Highest numeric `priority` declared in `file_handler`.
//! 2. `PluginOrigin::Core` over `PluginOrigin::External` on equal priority (prevents silent
//!    hijacking of core handlers by untrusted external plugins).
//! 3. Lexicographically smallest `plugin_id` as the final deterministic tie-breaker.

use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::Value as JsonValue;

use crate::error::PluginError;
use crate::file_routing::{self, HandlerMatchRef};
use crate::manifest::{
    self, BlockHandlerSpec, ConfigSectionSpec, ConfigTierPolicy, EntityHandlerSpec,
    FileHandlerSpec, PluginManifest, PluginOrigin, PluginPermission, RulesetDeclSpec, UiSlotSpec,
    UiSpec, VaultSeedSpec, WasmMode, MAX_MANIFEST_BYTES, MAX_RULESET_FILE_BYTES,
    MAX_SEED_FILE_BYTES,
};
use crate::nom_routing::{self, BlockHandlerMatchRef, EntityHandlerMatchRef};
use crate::package::{self, NompArchive, PluginPackageFormat, PluginPackageSource};
use crate::security::{
    self, PluginLifecycleState, PluginStatus, PluginTrustPolicy, RiskLevel, WasmAccessState,
};
use crate::sync_contract::{ResolvedSyncRules, SyncDecision, SyncHookContext, SyncRuleSpec};
use crate::version::PluginVersion;
use crate::wasm_runtime::{self, WasmEngine, WasmPluginInfo};
use crate::whitelist;

pub use crate::file_routing::{FileHandlerCandidate, ResolvedFileHandler};
pub use crate::manifest_types::PLUGIN_MANIFEST_FILE_NAME;
pub use crate::nom_routing::{ResolvedBlockHandler, ResolvedEntityHandler};
pub use crate::whitelist::{
    CorePluginLoadReport, CorePluginWhitelist, CorePluginWhitelistEntry, RejectedCorePlugin,
};

/// Maximum number of plugins loaded into a single registry.
pub const MAX_REGISTERED_PLUGINS: usize = 128;

/// Maximum number of candidate plugin packages scanned in a single plugin directory.
const MAX_DISCOVERED_PACKAGES: usize = MAX_REGISTERED_PLUGINS * 4;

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
    /// Sentence-case UI badge label (`Low`, `Medium`, `High (WASM)`, `High (Host access)`, or `High (WASM + Host)`).
    pub risk_label: String,
    /// Automatic risk level (`low`, `medium`, or `high`).
    pub risk_level: RiskLevel,
    /// Declared `STRAT-RULESET 0.5.0` schema files bundled with this plugin.
    pub rulesets: Vec<RulesetDeclSpec>,
    /// Operational status under the active [`PluginTrustPolicy`].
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

/// Central registry managing Core and External runtime plugins, trust policy, assets, and WASM calls.
pub struct PluginRegistry {
    engine: Arc<dyn WasmEngine>,
    plugins: BTreeMap<String, RegisteredPlugin>,
    policy: PluginTrustPolicy,
}

impl PluginRegistry {
    /// Creates an empty plugin registry using the default sandboxed [`WasmEngine`].
    #[must_use]
    pub fn new(policy: PluginTrustPolicy) -> Self {
        Self::with_engine(policy, wasm_runtime::default_wasm_engine())
    }

    /// Creates an empty plugin registry backed by a custom [`WasmEngine`] (for tests or alternate runtimes).
    #[must_use]
    pub fn with_engine(policy: PluginTrustPolicy, engine: Arc<dyn WasmEngine>) -> Self {
        Self {
            engine,
            plugins: BTreeMap::new(),
            policy,
        }
    }

    /// Returns a sorted deduplicated list of normalized non-`.nom` extensions declared by active plugins.
    #[must_use]
    pub fn active_file_handler_extensions(&self) -> Vec<String> {
        let mut extensions = BTreeSet::new();
        for entry in self.plugins.values() {
            if self.is_entry_active(entry) {
                file_routing::collect_plugin_handler_extensions(
                    &entry.manifest.file_handlers,
                    file_routing::normalize_handled_extension,
                    &mut extensions,
                );
            }
        }
        extensions.into_iter().collect()
    }

    /// Atomically replaces all [`PluginOrigin::External`] entries with previously staged winners.
    pub fn apply_staged_external_plugins(&mut self, staged: StagedExternalPlugins) {
        self.clear_origin(PluginOrigin::External);
        for entry in staged.entries {
            self.plugins.insert(entry.manifest.id.clone(), entry);
        }
    }

    /// Removes all plugins with the specified [`PluginOrigin`] (used when switching vaults).
    pub fn clear_origin(&mut self, origin: PluginOrigin) {
        self.plugins.retain(|_, plugin| plugin.origin != origin);
    }

    /// Returns true when `plugin_id` is currently registered in this registry.
    #[must_use]
    pub fn contains_plugin(&self, plugin_id: &str) -> bool {
        self.plugins.contains_key(plugin_id)
    }

    /// Returns true when at least one currently active plugin handles normalized `extension`.
    #[must_use]
    pub fn has_active_file_handler_for_extension(&self, extension: &str) -> bool {
        let Some(normalized) = file_routing::normalize_handled_extension(extension) else {
            return false;
        };
        for entry in self.plugins.values() {
            if !self.is_entry_active(entry) {
                continue;
            }
            if file_routing::find_best_handler(
                &entry.manifest.file_handlers,
                Some(&normalized),
                None,
            )
            .is_some()
            {
                return true;
            }
        }
        false
    }

    /// Returns true when at least one registered plugin has `origin`.
    #[must_use]
    pub fn has_origin(&self, origin: PluginOrigin) -> bool {
        self.plugins.values().any(|entry| entry.origin == origin)
    }

    /// Returns true when the active registered plugin `plugin_id` declares `permission`.
    #[must_use]
    pub fn has_permission(&self, plugin_id: &str, permission: PluginPermission) -> bool {
        self.plugins.get(plugin_id).is_some_and(|entry| {
            self.is_entry_active(entry) && entry.manifest.has_permission(permission)
        })
    }

    /// Returns true when `plugin_id` is active, declares `permission`, and has explicit host approval
    /// when `permission` is desktop host-privileged (`system_fs:*` or `os:launch`).
    #[must_use]
    pub fn has_approved_host_permission(
        &self,
        plugin_id: &str,
        permission: PluginPermission,
    ) -> bool {
        self.has_permission(plugin_id, permission)
            && self
                .policy
                .is_host_permission_approved(plugin_id, permission)
    }

    /// Returns all declared and currently approved desktop host permissions for `plugin_id`.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError::PluginNotFound`] or [`PluginError::PluginDisabled`] when inactive.
    pub fn approved_host_permissions_for_active(
        &self,
        plugin_id: &str,
    ) -> Result<Vec<PluginPermission>, PluginError> {
        let entry = self.require_active_plugin(plugin_id)?;
        Ok(self.effective_approved_host_permissions(entry))
    }

    /// Queries `stratomicon_plugin_info` from an active registered plugin's sandboxed WASM module.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] when the plugin is missing, disabled, WASM is disallowed, or execution fails.
    pub fn inspect_wasm_plugin_info(&self, plugin_id: &str) -> Result<WasmPluginInfo, PluginError> {
        let entry = self.require_active_plugin(plugin_id)?;
        let wasm_bytes = self.require_executable_wasm_bytes(entry)?;
        self.engine
            .plugin_info(&wasm_bytes, self.policy.sandbox_limits())
    }

    /// Executes a declared WASM command on `plugin_id` under active trust policy and sandbox limits.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] when the plugin or command is missing, disabled, policy denies WASM,
    /// the `.wasm` artifact is absent, or sandboxed execution fails.
    pub fn invoke_command(
        &self,
        plugin_id: &str,
        command: &str,
        payload: &JsonValue,
    ) -> Result<JsonValue, PluginError> {
        let entry = self.require_active_plugin(plugin_id)?;
        let wasm_spec = entry
            .manifest
            .wasm
            .as_ref()
            .ok_or(PluginError::WasmNotDeclared)?;
        if !wasm_spec
            .commands
            .iter()
            .any(|declared| declared == command)
        {
            return Err(PluginError::InvalidCommandName);
        }

        let wasm_bytes = self.require_executable_wasm_bytes(entry)?;
        self.engine
            .invoke_command(&wasm_bytes, command, payload, self.policy.sandbox_limits())
    }

    /// Executes a declared programmatic sync hook (`on_file_read`, `on_external_change`, `on_sync_conflict`)
    /// on `plugin_id` under active trust policy and sandbox limits.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] when the plugin is disabled, lacks `sync:rules`, does not declare
    /// the hook, policy denies WASM, or sandboxed execution fails.
    pub fn invoke_sync_hook(
        &self,
        plugin_id: &str,
        context: &SyncHookContext,
    ) -> Result<SyncDecision, PluginError> {
        let entry = self.require_active_plugin(plugin_id)?;
        if !entry.manifest.has_permission(PluginPermission::SyncRules) {
            return Err(PluginError::PermissionDenied {
                permission: PluginPermission::SyncRules.as_str(),
            });
        }
        let wasm_spec = entry
            .manifest
            .wasm
            .as_ref()
            .ok_or(PluginError::WasmNotDeclared)?;
        if !wasm_spec.hooks.contains(&context.hook) {
            return Err(PluginError::InvalidCommandName);
        }

        let wasm_bytes = self.require_executable_wasm_bytes(entry)?;
        self.engine
            .invoke_sync_hook(&wasm_bytes, context, self.policy.sandbox_limits())
    }

    /// Returns true when `plugin_id` is registered with verified [`PluginOrigin::Core`] provenance.
    #[must_use]
    pub fn is_core_plugin(&self, plugin_id: &str) -> bool {
        self.plugins
            .get(plugin_id)
            .is_some_and(|entry| entry.origin == PluginOrigin::Core)
    }

    /// Returns true when `plugin_id` is registered and currently active under policy.
    #[must_use]
    pub fn is_plugin_active(&self, plugin_id: &str) -> bool {
        self.plugins
            .get(plugin_id)
            .is_some_and(|entry| self.is_entry_active(entry))
    }

    /// Returns a deterministic sorted list of all loaded plugins with risk, format, and policy metadata.
    #[must_use]
    pub fn list_plugins(&self) -> Vec<PluginDescriptor> {
        self.plugins
            .values()
            .map(|entry| self.describe_plugin(entry))
            .collect()
    }

    /// Scans `directory` for Core plugin folders and `.nomp` archives and loads winning versions.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] when reading manifests, validating archives/paths, or resolving fails.
    pub fn load_core_plugins_dir(&mut self, directory: &Path) -> Result<usize, PluginError> {
        self.load_core_plugins_dir_excluding(directory, &[])
    }

    /// Scans `directory` for Core plugin folders and `.nomp` archives, skipping any plugin ID in `excluded_ids`.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] when reading manifests, validating archives/paths, or resolving fails.
    pub fn load_core_plugins_dir_excluding(
        &mut self,
        directory: &Path,
        excluded_ids: &[&str],
    ) -> Result<usize, PluginError> {
        self.load_plugins_from_dir(directory, PluginOrigin::Core, excluded_ids)
    }

    /// Scans `directory` for Core plugin packages and loads only candidates verified against `whitelist`.
    ///
    /// Unwhitelisted or hash-mismatched Core plugin candidates are rejected fail-closed and recorded
    /// in [`CorePluginLoadReport::rejected`] while valid whitelisted Core plugins continue loading.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] when directory scanning, manifest parsing, archive validation,
    /// duplicate resolution, or registry capacity bounds fail.
    pub fn load_core_plugins_dir_verified(
        &mut self,
        directory: &Path,
        whitelist: &CorePluginWhitelist,
        excluded_ids: &[&str],
    ) -> Result<CorePluginLoadReport, PluginError> {
        if !directory.exists() {
            return Ok(CorePluginLoadReport::default());
        }

        let winners = self.discover_winning_packages(
            directory,
            PluginOrigin::Core,
            excluded_ids,
            None,
            false,
        )?;
        let mut report = CorePluginLoadReport::default();
        let mut verified = Vec::with_capacity(winners.len());

        for winner in winners {
            match whitelist::verify_core_candidate(&winner.manifest.id, whitelist, || {
                winner.package_source.compute_sha256_hex()
            }) {
                Ok(digest) if winner.manifest.origin == PluginOrigin::Core => {
                    verified.push((winner, digest));
                }
                Ok(_) => report.rejected.push(whitelist::rejected_core_plugin(
                    &winner.manifest.id,
                    &PluginError::OriginMismatch,
                )),
                Err(rejection) => report.rejected.push(rejection),
            }
        }

        if self.plugins.len().saturating_add(verified.len()) > MAX_REGISTERED_PLUGINS {
            return Err(PluginError::RegistryLimitExceeded {
                max_plugins: MAX_REGISTERED_PLUGINS,
            });
        }

        for (winner, digest) in verified {
            let plugin_id = winner.manifest.id.clone();
            report.loaded_ids.push(plugin_id.clone());
            self.plugins.insert(
                plugin_id,
                RegisteredPlugin {
                    inline_rulesets: BTreeMap::new(),
                    inline_vault_seeds: BTreeMap::new(),
                    inline_wasm_bytes: None,
                    manifest: winner.manifest,
                    origin: PluginOrigin::Core,
                    package_sha256: Some(digest),
                    package_source: winner.package_source,
                },
            );
        }
        report.loaded_ids.sort();
        Ok(report)
    }

    /// Scans a vault's external plugins directory (for example `.stratomicon/plugins/`) for folders
    /// and `.nomp` archives and loads winning versions.
    ///
    /// Missing directories are treated as zero external plugins rather than an error.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] when a manifest or archive fails parsing, security validation, or registration.
    pub fn load_external_plugins_dir(&mut self, directory: &Path) -> Result<usize, PluginError> {
        if !directory.exists() {
            return Ok(0);
        }
        self.load_plugins_from_dir(directory, PluginOrigin::External, &[])
    }

    /// Returns all currently active plugins declaring a file handler for `extension`, sorted in
    /// deterministic precedence order (`priority` descending, `Core` before `External`, `plugin_id` ascending).
    #[must_use]
    pub fn matching_file_handlers_for_extension(
        &self,
        extension: &str,
    ) -> Vec<FileHandlerCandidate> {
        let Some(normalized) = file_routing::normalize_handled_extension(extension) else {
            return Vec::new();
        };
        let mut matches = Vec::new();
        for entry in self.plugins.values() {
            if !self.is_entry_active(entry) {
                continue;
            }
            if let Some(handler) = file_routing::find_best_handler(
                &entry.manifest.file_handlers,
                Some(&normalized),
                None,
            ) {
                matches.push(FileHandlerCandidate {
                    handler: handler.clone(),
                    origin: entry.origin,
                    plugin_id: entry.manifest.id.clone(),
                    plugin_name: entry.manifest.name.clone(),
                });
            }
        }
        matches.sort_by(file_routing::compare_candidate_precedence);
        matches
    }

    /// Returns the declared [`ConfigTierPolicy`] for `<plugin_id>_<section>`, defaulting to `Portable` (`STRAT-PLUGIN-015`).
    #[must_use]
    pub fn plugin_config_tier_policy(&self, plugin_id: &str, section: &str) -> ConfigTierPolicy {
        let Some(entry) = self.plugins.get(plugin_id) else {
            return ConfigTierPolicy::Portable;
        };
        entry
            .manifest
            .config_sections
            .iter()
            .find(|spec| spec.section == section)
            .map_or(ConfigTierPolicy::Portable, |spec| spec.tier_policy)
    }

    /// Returns a read-only reference to the active [`PluginTrustPolicy`].
    #[must_use]
    pub const fn policy(&self) -> &PluginTrustPolicy {
        &self.policy
    }

    /// Returns a mutable reference to the active [`PluginTrustPolicy`].
    pub fn policy_mut(&mut self) -> &mut PluginTrustPolicy {
        &mut self.policy
    }

    /// Scans `directory` and stages validated external plugins without mutating this registry,
    /// allowing callers to commit or roll back atomically alongside policy persistence.
    ///
    /// Missing directories stage zero external plugins rather than failing.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] when a manifest, archive, origin rule, duplicate Core ID check,
    /// or registry capacity bound fails.
    pub fn prepare_external_plugins_reload(
        &self,
        directory: &Path,
    ) -> Result<StagedExternalPlugins, PluginError> {
        if !directory.exists() {
            return Ok(StagedExternalPlugins {
                entries: Vec::new(),
            });
        }

        let winners = self.discover_winning_packages(
            directory,
            PluginOrigin::External,
            &[],
            Some(PluginOrigin::External),
            true,
        )?;
        let retained_count = self
            .plugins
            .values()
            .filter(|plugin| plugin.origin != PluginOrigin::External)
            .count();
        if retained_count.saturating_add(winners.len()) > MAX_REGISTERED_PLUGINS {
            return Err(PluginError::RegistryLimitExceeded {
                max_plugins: MAX_REGISTERED_PLUGINS,
            });
        }

        let mut entries = Vec::with_capacity(winners.len());
        for winner in winners {
            let package_sha256 = winner.package_source.compute_sha256_hex()?;
            entries.push(RegisteredPlugin {
                inline_rulesets: BTreeMap::new(),
                inline_vault_seeds: BTreeMap::new(),
                inline_wasm_bytes: None,
                manifest: winner.manifest,
                origin: PluginOrigin::External,
                package_sha256,
                package_source: winner.package_source,
            });
        }
        Ok(StagedExternalPlugins { entries })
    }

    /// Reads all starter vault seed `.nom` files declared by active [`PluginOrigin::Core`] plugins (`STRAT-PLUGIN-019`).
    ///
    /// Returns results in deterministic ascending `(plugin_id, target)` order and strictly excludes
    /// disabled or non-Core plugins.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] when reading or UTF-8-decoding a declared seed file fails.
    pub fn read_active_core_vault_seeds(&self) -> Result<Vec<ActiveCoreVaultSeed>, PluginError> {
        let mut collected = Vec::new();
        for entry in self.plugins.values() {
            if entry.origin != PluginOrigin::Core
                || !self.is_entry_active(entry)
                || entry.manifest.vault_seeds.is_empty()
            {
                continue;
            }
            collect_entry_vault_seeds(entry, &mut collected)?;
        }
        Ok(collected)
    }

    /// Reads all `STRAT-RULESET 0.5.0` `.nom` files declared by currently active plugins (`STRAT-PLUGIN-014`).
    ///
    /// Returns results in deterministic ascending `(plugin_id, path)` order and strictly excludes
    /// disabled, external-blocked, or WASM-blocked plugins.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] when reading or decoding a declared ruleset file fails.
    pub fn read_active_plugin_rulesets(&self) -> Result<Vec<ActivePluginRuleset>, PluginError> {
        let mut collected = Vec::new();
        for entry in self.plugins.values() {
            if !self.is_entry_active(entry) || entry.manifest.rulesets.is_empty() {
                continue;
            }
            collect_entry_rulesets(entry, &mut collected)?;
        }
        Ok(collected)
    }

    /// Reads a validated read-only plugin UI asset directly from either a directory or `.nomp` archive.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] when the plugin is unknown or disabled, the path attempts traversal
    /// or symlink escape, the target file is missing, or the asset exceeds `max_bytes`.
    pub fn read_plugin_asset(
        &self,
        plugin_id: &str,
        raw_asset_path: &str,
        max_bytes: usize,
    ) -> Result<Vec<u8>, PluginError> {
        let entry = self.require_active_plugin(plugin_id)?;
        entry.package_source.read_file(raw_asset_path, max_bytes)
    }

    /// Attaches an in-memory `STRAT-RULESET 0.5.0` `.nom` source to an inline-registered plugin.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] when `plugin_id` is absent, `path` is not declared in its manifest,
    /// or `raw_nom` exceeds [`MAX_RULESET_FILE_BYTES`].
    pub fn register_inline_ruleset(
        &mut self,
        plugin_id: &str,
        path: &str,
        raw_nom: String,
    ) -> Result<(), PluginError> {
        let normalized = manifest::validate_manifest_runtime_path(path)?;
        if raw_nom.len() > MAX_RULESET_FILE_BYTES {
            return Err(PluginError::RulesetFileTooLarge {
                length: raw_nom.len(),
                max_length: MAX_RULESET_FILE_BYTES,
            });
        }
        let entry = self
            .plugins
            .get_mut(plugin_id)
            .ok_or(PluginError::PluginNotFound)?;
        if !entry
            .manifest
            .rulesets
            .iter()
            .any(|spec| spec.path == normalized)
        {
            return Err(PluginError::RulesetFileNotFound { path: normalized });
        }
        entry.inline_rulesets.insert(normalized, raw_nom);
        Ok(())
    }

    /// Attaches an in-memory starter vault seed `.nom` source to an inline-registered Core plugin.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] when `plugin_id` is absent, is not Core, `source` is not declared
    /// in its manifest, or `raw_nom` exceeds [`MAX_SEED_FILE_BYTES`].
    pub fn register_inline_vault_seed(
        &mut self,
        plugin_id: &str,
        source: &str,
        raw_nom: String,
    ) -> Result<(), PluginError> {
        let normalized = manifest::validate_manifest_runtime_path(source)?;
        if raw_nom.len() > MAX_SEED_FILE_BYTES {
            return Err(PluginError::SeedFileTooLarge {
                length: raw_nom.len(),
                max_length: MAX_SEED_FILE_BYTES,
            });
        }
        let entry = self
            .plugins
            .get_mut(plugin_id)
            .ok_or(PluginError::PluginNotFound)?;
        if entry.origin != PluginOrigin::Core {
            return Err(PluginError::OriginMismatch);
        }
        if !entry
            .manifest
            .vault_seeds
            .iter()
            .any(|spec| spec.source == normalized)
        {
            return Err(PluginError::SeedFileNotFound { path: normalized });
        }
        entry.inline_vault_seeds.insert(normalized, raw_nom);
        Ok(())
    }

    /// Registers a parsed [`PluginManifest`] with an optional root directory and optional in-memory WASM bytes.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] when the manifest fails validation, origin mismatches, ID duplicates,
    /// or the registry plugin cap is exceeded.
    pub fn register_plugin(
        &mut self,
        manifest: PluginManifest,
        origin: PluginOrigin,
        root_directory: Option<PathBuf>,
        inline_wasm_bytes: Option<Vec<u8>>,
    ) -> Result<(), PluginError> {
        manifest.validate()?;
        if manifest.origin != origin
            || (origin == PluginOrigin::External && manifest.uses_core_only_features())
        {
            return Err(PluginError::OriginMismatch);
        }
        if self.plugins.contains_key(&manifest.id) {
            return Err(PluginError::DuplicatePluginId);
        }
        if self.plugins.len() >= MAX_REGISTERED_PLUGINS {
            return Err(PluginError::RegistryLimitExceeded {
                max_plugins: MAX_REGISTERED_PLUGINS,
            });
        }

        let package_source = match root_directory {
            Some(path) => {
                let source = PluginPackageSource::Directory(fs::canonicalize(path)?);
                verify_package_rulesets(&manifest, &source)?;
                verify_package_vault_seeds(&manifest, &source)?;
                source
            }
            None => PluginPackageSource::Inline,
        };
        let package_sha256 = package_source.compute_sha256_hex()?;
        let plugin_id = manifest.id.clone();
        self.plugins.insert(
            plugin_id,
            RegisteredPlugin {
                inline_rulesets: BTreeMap::new(),
                inline_vault_seeds: BTreeMap::new(),
                inline_wasm_bytes,
                manifest,
                origin,
                package_sha256,
                package_source,
            },
        );
        Ok(())
    }

    /// Verifies that `plugin_id` is registered, active, and declares `permission`.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError::PluginNotFound`] if the plugin is missing,
    /// [`PluginError::PluginDisabled`] when the plugin is inactive, or
    /// [`PluginError::PermissionDenied`] when the plugin lacks `permission`.
    pub fn require_permission(
        &self,
        plugin_id: &str,
        permission: PluginPermission,
    ) -> Result<(), PluginError> {
        let entry = self.require_active_plugin(plugin_id)?;
        if entry.manifest.has_permission(permission) {
            Ok(())
        } else {
            Err(PluginError::PermissionDenied {
                permission: permission.as_str(),
            })
        }
    }

    /// Verifies that `plugin_id` is active, declares desktop host `permission`, and holds explicit
    /// hash-pinned user approval for that permission.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError::PluginNotFound`], [`PluginError::PluginDisabled`],
    /// [`PluginError::PermissionDenied`], or [`PluginError::HostPermissionApprovalRequired`].
    pub fn require_host_permission(
        &self,
        plugin_id: &str,
        permission: PluginPermission,
    ) -> Result<(), PluginError> {
        self.require_permission(plugin_id, permission)?;
        if permission.is_host_privileged()
            && !self
                .policy
                .is_host_permission_approved(plugin_id, permission)
        {
            return Err(PluginError::HostPermissionApprovalRequired {
                permission: permission.as_str(),
            });
        }
        Ok(())
    }

    /// Resolves the highest-precedence active `block_handler` for `(<entity_directive>, <block_directive>)` (`STRAT-PLUGIN-019`).
    #[must_use]
    pub fn resolve_block_handler(
        &self,
        entity_directive: &str,
        block_directive: &str,
    ) -> Option<ResolvedBlockHandler> {
        let mut best: Option<(&RegisteredPlugin, &BlockHandlerSpec, bool)> = None;
        for entry in self.plugins.values() {
            if !self.is_entry_active(entry) || entry.manifest.ui.is_none() {
                continue;
            }
            if let Some((handler, explicit_match)) = nom_routing::find_best_block_handler(
                &entry.manifest.block_handlers,
                entity_directive,
                block_directive,
            ) {
                best = Some(select_higher_block_handler(
                    best,
                    (entry, handler, explicit_match),
                ));
            }
        }
        let (winner, handler, explicit_match) = best?;
        nom_routing::build_resolved_block_handler(
            &winner.manifest,
            winner.origin,
            handler,
            explicit_match,
        )
    }

    /// Resolves the highest-precedence active `entity_handler` for `<entity_directive>` (`STRAT-PLUGIN-019`).
    #[must_use]
    pub fn resolve_entity_handler(&self, entity_directive: &str) -> Option<ResolvedEntityHandler> {
        let mut best: Option<(&RegisteredPlugin, &EntityHandlerSpec)> = None;
        for entry in self.plugins.values() {
            if !self.is_entry_active(entry) || entry.manifest.ui.is_none() {
                continue;
            }
            if let Some(handler) = nom_routing::find_matching_entity_handler(
                &entry.manifest.entity_handlers,
                entity_directive,
            ) {
                best = Some(select_higher_entity_handler(best, (entry, handler)));
            }
        }
        let (winner, handler) = best?;
        nom_routing::build_resolved_entity_handler(&winner.manifest, winner.origin, handler)
    }

    /// Resolves the highest-priority active registered file handler matching `relative_path` or `mime_type`.
    ///
    /// Native `.nom` files never route to plugin file handlers.
    #[must_use]
    pub fn resolve_file_handler(
        &self,
        relative_path: &str,
        mime_type: Option<&str>,
    ) -> Option<ResolvedFileHandler> {
        if file_routing::has_nom_extension(relative_path) {
            return None;
        }

        let extension = file_routing::extract_lowercase_extension(relative_path);
        let normalized_mime = file_routing::normalize_mime_type(mime_type);

        let mut best_match: Option<(&RegisteredPlugin, &FileHandlerSpec)> = None;
        for entry in self.plugins.values() {
            if !self.is_entry_active(entry) {
                continue;
            }
            if let Some(handler) = file_routing::find_best_handler(
                &entry.manifest.file_handlers,
                extension.as_deref(),
                normalized_mime.as_deref(),
            ) {
                best_match = Some(select_higher_precedence_match(best_match, (entry, handler)));
            }
        }

        let (winner, handler) = best_match?;
        Some(self.build_resolved_file_handler(winner, handler))
    }

    /// Resolves a matching active file handler belonging strictly to `plugin_id`.
    ///
    /// Native `.nom` files never route to plugin file handlers.
    #[must_use]
    pub fn resolve_file_handler_for_plugin(
        &self,
        plugin_id: &str,
        relative_path: &str,
        mime_type: Option<&str>,
    ) -> Option<ResolvedFileHandler> {
        if file_routing::has_nom_extension(relative_path) {
            return None;
        }
        let entry = self.plugins.get(plugin_id)?;
        if !self.is_entry_active(entry) {
            return None;
        }
        let extension = file_routing::extract_lowercase_extension(relative_path);
        let normalized_mime = file_routing::normalize_mime_type(mime_type);
        let handler = file_routing::find_best_handler(
            &entry.manifest.file_handlers,
            extension.as_deref(),
            normalized_mime.as_deref(),
        )?;
        Some(self.build_resolved_file_handler(entry, handler))
    }

    /// Enables or disables external plugin activation globally.
    pub fn set_allow_external_plugins(&mut self, allowed: bool) {
        self.policy.set_allow_external_plugins(allowed);
    }

    /// Grants or revokes explicit WASM approval for an external plugin and returns its updated descriptor.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError::PluginNotFound`] if `plugin_id` is not registered or
    /// [`PluginError::OriginMismatch`] when targeting a [`PluginOrigin::Core`] plugin.
    pub fn set_external_wasm_approval(
        &mut self,
        plugin_id: &str,
        approved: bool,
    ) -> Result<PluginDescriptor, PluginError> {
        let Some(existing) = self.plugins.get(plugin_id) else {
            return Err(PluginError::PluginNotFound);
        };
        if existing.origin != PluginOrigin::External {
            return Err(PluginError::OriginMismatch);
        }
        if approved {
            self.policy.approve_external_wasm(plugin_id);
        } else {
            self.policy.revoke_external_wasm(plugin_id);
        }
        let entry = self
            .plugins
            .get(plugin_id)
            .ok_or(PluginError::PluginNotFound)?;
        Ok(self.describe_plugin(entry))
    }

    /// Toggles global WASM execution across all plugins (including Core plugins).
    pub fn set_global_wasm_enabled(&mut self, enabled: bool) {
        self.policy.set_global_wasm_enabled(enabled);
    }

    /// Sets the explicitly approved desktop host permissions for `plugin_id` and returns its descriptor.
    ///
    /// Every requested permission must be host-privileged (`system_fs:*` or `os:launch`) and declared
    /// in the plugin's manifest. Approving `system_fs:write` also confirms `system_fs:read` when declared.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError::PluginNotFound`] when missing or [`PluginError::PermissionDenied`]
    /// when a requested permission is non-privileged or not declared by the plugin.
    pub fn set_host_permissions_approval(
        &mut self,
        plugin_id: &str,
        approved_permissions: &[PluginPermission],
    ) -> Result<PluginDescriptor, PluginError> {
        let Some(existing) = self.plugins.get(plugin_id) else {
            return Err(PluginError::PluginNotFound);
        };
        let mut validated = Vec::with_capacity(approved_permissions.len());
        for &permission in approved_permissions {
            if !permission.is_host_privileged() || !existing.manifest.has_permission(permission) {
                return Err(PluginError::PermissionDenied {
                    permission: permission.as_str(),
                });
            }
            validated.push(permission);
        }
        if validated.contains(&PluginPermission::SystemFsWrite)
            && existing
                .manifest
                .has_permission(PluginPermission::SystemFsRead)
        {
            validated.push(PluginPermission::SystemFsRead);
        }
        self.policy.set_host_permissions(plugin_id, &validated);
        let entry = self
            .plugins
            .get(plugin_id)
            .ok_or(PluginError::PluginNotFound)?;
        Ok(self.describe_plugin(entry))
    }

    /// Enables or disables a registered plugin and returns its updated descriptor.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError::PluginNotFound`] if `plugin_id` is not registered or
    /// [`PluginError::RequiredPluginCannotBeDisabled`] when disabling a mandatory Core plugin.
    pub fn set_plugin_enabled(
        &mut self,
        plugin_id: &str,
        enabled: bool,
    ) -> Result<PluginDescriptor, PluginError> {
        let Some(entry) = self.plugins.get(plugin_id) else {
            return Err(PluginError::PluginNotFound);
        };
        if !enabled && entry.manifest.required {
            return Err(PluginError::RequiredPluginCannotBeDisabled);
        }
        self.policy.set_plugin_enabled(plugin_id, enabled);
        let updated_entry = self
            .plugins
            .get(plugin_id)
            .ok_or(PluginError::PluginNotFound)?;
        Ok(self.describe_plugin(updated_entry))
    }

    /// Resolves effective declarative sync rules for `relative_path`.
    #[must_use]
    pub fn sync_rules_for(&self, relative_path: &str) -> ResolvedSyncRules {
        if file_routing::has_nom_extension(relative_path) {
            return ResolvedSyncRules {
                plugin_id: None,
                rules: SyncRuleSpec::default_text(),
            };
        }

        if let Some(resolved) = self.resolve_file_handler(relative_path, None) {
            if let Some(entry) = self.plugins.get(&resolved.plugin_id) {
                if entry.manifest.has_permission(PluginPermission::SyncRules) {
                    if let Some(rules) = entry.manifest.sync {
                        return ResolvedSyncRules {
                            plugin_id: Some(entry.manifest.id.clone()),
                            rules,
                        };
                    }
                }
            }
        }

        ResolvedSyncRules {
            plugin_id: None,
            rules: SyncRuleSpec::default_binary(),
        }
    }

    /// Builds a [`ResolvedFileHandler`] from an already-selected active plugin and handler spec.
    fn build_resolved_file_handler(
        &self,
        winner: &RegisteredPlugin,
        handler: &FileHandlerSpec,
    ) -> ResolvedFileHandler {
        let lifecycle = self.evaluate_plugin_lifecycle(winner);
        file_routing::build_resolved_file_handler(
            &winner.manifest,
            winner.origin,
            handler,
            lifecycle.active && lifecycle.wasm_access.is_executable(),
        )
    }

    /// Builds a [`PluginDescriptor`] for one registered plugin.
    fn describe_plugin(&self, entry: &RegisteredPlugin) -> PluginDescriptor {
        let (risk_level, risk_category, risk_label) =
            security::classify_risk_metadata(&entry.manifest);
        let wasm_artifact_available = Self::has_wasm_artifact(entry);
        let lifecycle = self.evaluate_plugin_lifecycle(entry);
        let wasm_commands = entry
            .manifest
            .wasm
            .as_ref()
            .map_or_else(Vec::new, |wasm| wasm.commands.clone());
        let host_permissions_declared = entry.manifest.host_privileged_permissions();
        let approved_host_permissions = self.effective_approved_host_permissions(entry);

        PluginDescriptor {
            active: lifecycle.active,
            approved_host_permissions,
            block_handlers: entry.manifest.block_handlers.clone(),
            config_sections: entry.manifest.config_sections.clone(),
            description: entry.manifest.description.clone(),
            enabled: lifecycle.enabled,
            entity_handlers: entry.manifest.entity_handlers.clone(),
            file_handlers: entry.manifest.file_handlers.clone(),
            host_permissions_declared,
            id: entry.manifest.id.clone(),
            name: entry.manifest.name.clone(),
            origin: entry.origin,
            package_format: entry.package_source.format(),
            package_sha256: entry.package_sha256.clone(),
            permissions: entry.manifest.permissions.clone(),
            required: entry.manifest.required,
            risk_category: risk_category.to_owned(),
            risk_label: risk_label.to_owned(),
            risk_level,
            rulesets: entry.manifest.rulesets.clone(),
            status: lifecycle.status,
            sync: entry.manifest.sync,
            ui: entry.manifest.ui.clone(),
            ui_slots: entry.manifest.ui_slots.clone(),
            vault_seeds: entry.manifest.vault_seeds.clone(),
            version: entry.manifest.version.clone(),
            wasm_approved: entry.manifest.wasm.is_some()
                && (entry.origin == PluginOrigin::Core
                    || self.policy.is_external_wasm_approved(&entry.manifest.id)),
            wasm_artifact_available,
            wasm_commands,
            wasm_declared: entry.manifest.wasm.is_some(),
            wasm_enabled: lifecycle.active && lifecycle.wasm_access.is_executable(),
            wasm_mode: entry.manifest.wasm_mode(),
        }
    }

    /// Returns the sorted intersection of declared and policy-approved desktop host permissions.
    fn effective_approved_host_permissions(
        &self,
        entry: &RegisteredPlugin,
    ) -> Vec<PluginPermission> {
        entry
            .manifest
            .host_privileged_permissions()
            .into_iter()
            .filter(|permission| {
                self.policy
                    .is_host_permission_approved(&entry.manifest.id, *permission)
            })
            .collect()
    }

    /// Scans `directory`, resolves winning candidates per plugin ID, and rejects existing duplicates
    /// (optionally ignoring existing entries with `replacing_origin` during atomic reload staging).
    fn discover_winning_packages(
        &self,
        directory: &Path,
        origin: PluginOrigin,
        excluded_ids: &[&str],
        replacing_origin: Option<PluginOrigin>,
        strict_origin_match: bool,
    ) -> Result<Vec<DiscoveredPlugin>, PluginError> {
        let child_paths = collect_sorted_child_paths(directory)?;
        let mut grouped: BTreeMap<String, Vec<DiscoveredPlugin>> = BTreeMap::new();
        for path in child_paths {
            let Some(candidate) = discover_plugin_candidate(&path, origin, strict_origin_match)?
            else {
                continue;
            };
            if is_excluded_plugin_id(&candidate.manifest.id, excluded_ids) {
                continue;
            }
            if self
                .plugins
                .get(&candidate.manifest.id)
                .is_some_and(|existing| Some(existing.origin) != replacing_origin)
            {
                return Err(PluginError::DuplicatePluginId);
            }
            grouped
                .entry(candidate.manifest.id.clone())
                .or_default()
                .push(candidate);
        }

        let mut winners = Vec::with_capacity(grouped.len());
        for (_, candidates) in grouped {
            winners.push(select_winning_package(candidates)?);
        }
        Ok(winners)
    }

    /// Evaluates full runtime lifecycle state for `entry` against the active trust policy.
    fn evaluate_plugin_lifecycle(&self, entry: &RegisteredPlugin) -> PluginLifecycleState {
        self.policy.evaluate_lifecycle(
            &entry.manifest.id,
            entry.origin,
            entry.manifest.required,
            entry.manifest.wasm_mode(),
            entry.manifest.has_permission(PluginPermission::WasmExecute),
            Self::has_wasm_artifact(entry),
        )
    }

    /// Returns true when the plugin's declared `.wasm` binary exists in memory or inside its package.
    fn has_wasm_artifact(entry: &RegisteredPlugin) -> bool {
        let Some(wasm_spec) = &entry.manifest.wasm else {
            return false;
        };
        if entry.inline_wasm_bytes.is_some() {
            return true;
        }
        entry.package_source.has_file(&wasm_spec.path)
    }

    /// Returns true when `entry` is currently active under the trust policy.
    fn is_entry_active(&self, entry: &RegisteredPlugin) -> bool {
        self.evaluate_plugin_lifecycle(entry).active
    }

    /// Scans direct child folders and `.nomp` archives in `directory`, resolves versions, and inserts winners.
    fn load_plugins_from_dir(
        &mut self,
        directory: &Path,
        origin: PluginOrigin,
        excluded_ids: &[&str],
    ) -> Result<usize, PluginError> {
        if !directory.exists() {
            return Ok(0);
        }

        let winners =
            self.discover_winning_packages(directory, origin, excluded_ids, None, true)?;
        if self.plugins.len().saturating_add(winners.len()) > MAX_REGISTERED_PLUGINS {
            return Err(PluginError::RegistryLimitExceeded {
                max_plugins: MAX_REGISTERED_PLUGINS,
            });
        }

        let loaded_count = winners.len();
        for winner in winners {
            let package_sha256 = winner.package_source.compute_sha256_hex()?;
            let plugin_id = winner.manifest.id.clone();
            self.plugins.insert(
                plugin_id,
                RegisteredPlugin {
                    inline_rulesets: BTreeMap::new(),
                    inline_vault_seeds: BTreeMap::new(),
                    inline_wasm_bytes: None,
                    manifest: winner.manifest,
                    origin,
                    package_sha256,
                    package_source: winner.package_source,
                },
            );
        }
        Ok(loaded_count)
    }

    /// Looks up `plugin_id` and rejects missing or currently inactive plugins.
    fn require_active_plugin(&self, plugin_id: &str) -> Result<&RegisteredPlugin, PluginError> {
        let entry = self
            .plugins
            .get(plugin_id)
            .ok_or(PluginError::PluginNotFound)?;
        if !self.is_entry_active(entry) {
            return Err(PluginError::PluginDisabled);
        }
        Ok(entry)
    }

    /// Enforces trust policy and loads validated `.wasm` binary bytes from directory or `.nomp` archive.
    fn require_executable_wasm_bytes(
        &self,
        entry: &RegisteredPlugin,
    ) -> Result<Vec<u8>, PluginError> {
        let access = self.evaluate_plugin_lifecycle(entry).wasm_access;
        match access {
            WasmAccessState::Allowed => {}
            WasmAccessState::ArtifactMissing => return Err(PluginError::WasmArtifactMissing),
            WasmAccessState::DisabledGlobally => return Err(PluginError::WasmDisabled),
            WasmAccessState::MissingPermission => {
                return Err(PluginError::PermissionDenied {
                    permission: PluginPermission::WasmExecute.as_str(),
                });
            }
            WasmAccessState::NotDeclared => return Err(PluginError::WasmNotDeclared),
            WasmAccessState::PendingApproval => return Err(PluginError::WasmApprovalRequired),
        }

        if let Some(inline_bytes) = &entry.inline_wasm_bytes {
            return Ok(inline_bytes.clone());
        }

        let wasm_spec = entry
            .manifest
            .wasm
            .as_ref()
            .ok_or(PluginError::WasmNotDeclared)?;
        let max_bytes = self.policy.sandbox_limits().max_module_bytes;
        entry
            .package_source
            .read_file(&wasm_spec.path, max_bytes)
            .map_err(|error| match error {
                PluginError::AssetNotFound => PluginError::WasmArtifactMissing,
                PluginError::AssetTooLarge { length, max_length } => {
                    PluginError::WasmModuleTooLarge { length, max_length }
                }
                other => other,
            })
    }
}

/// Validated external plugin entries staged prior to atomic replacement in [`PluginRegistry`].
pub struct StagedExternalPlugins {
    entries: Vec<RegisteredPlugin>,
}

/// Candidate package discovered during a single directory scan prior to version resolution.
struct DiscoveredPlugin {
    manifest: PluginManifest,
    package_source: PluginPackageSource,
    version: PluginVersion,
}

/// Internal registry record pairing a validated manifest with provenance and package backend.
struct RegisteredPlugin {
    inline_rulesets: BTreeMap<String, String>,
    inline_vault_seeds: BTreeMap<String, String>,
    inline_wasm_bytes: Option<Vec<u8>>,
    manifest: PluginManifest,
    origin: PluginOrigin,
    package_sha256: Option<String>,
    package_source: PluginPackageSource,
}

/// Reads all declared starter vault seeds for one active Core [`RegisteredPlugin`] in sorted target order.
fn collect_entry_vault_seeds(
    entry: &RegisteredPlugin,
    output: &mut Vec<ActiveCoreVaultSeed>,
) -> Result<(), PluginError> {
    let mut specs: Vec<&VaultSeedSpec> = entry.manifest.vault_seeds.iter().collect();
    specs.sort_by(|left, right| left.target.cmp(&right.target));

    for spec in specs {
        let raw_nom = read_entry_vault_seed(entry, &spec.source)?;
        output.push(ActiveCoreVaultSeed {
            plugin_id: entry.manifest.id.clone(),
            raw_nom,
            source: spec.source.clone(),
            target: spec.target.clone(),
        });
    }
    Ok(())
}

/// Reads one declared vault seed UTF-8 source from an inline cache or backing package.
fn read_entry_vault_seed(entry: &RegisteredPlugin, source: &str) -> Result<String, PluginError> {
    if let Some(inline) = entry.inline_vault_seeds.get(source) {
        return Ok(inline.clone());
    }
    read_package_vault_seed(&entry.package_source, source)
}

/// Reads and UTF-8-validates one declared vault seed file from `package_source` within `MAX_SEED_FILE_BYTES`.
fn read_package_vault_seed(
    package_source: &PluginPackageSource,
    path: &str,
) -> Result<String, PluginError> {
    let bytes = package_source
        .read_file(path, MAX_SEED_FILE_BYTES)
        .map_err(|error| match error {
            PluginError::AssetNotFound => PluginError::SeedFileNotFound {
                path: path.to_owned(),
            },
            PluginError::AssetTooLarge { length, max_length } => {
                PluginError::SeedFileTooLarge { length, max_length }
            }
            other => other,
        })?;
    String::from_utf8(bytes).map_err(|_| PluginError::SeedInvalidUtf8 {
        path: path.to_owned(),
    })
}

/// Verifies every declared `vault_seed` exists, fits within size caps, and decodes as UTF-8.
fn verify_package_vault_seeds(
    manifest: &PluginManifest,
    package_source: &PluginPackageSource,
) -> Result<(), PluginError> {
    for spec in &manifest.vault_seeds {
        let _ = read_package_vault_seed(package_source, &spec.source)?;
    }
    Ok(())
}

/// Reads all declared ruleset files for one active [`RegisteredPlugin`] in sorted path order.
fn collect_entry_rulesets(
    entry: &RegisteredPlugin,
    output: &mut Vec<ActivePluginRuleset>,
) -> Result<(), PluginError> {
    let mut paths: Vec<&str> = entry
        .manifest
        .rulesets
        .iter()
        .map(|spec| spec.path.as_str())
        .collect();
    paths.sort_unstable();

    for path in paths {
        let raw_nom = read_entry_ruleset(entry, path)?;
        output.push(ActivePluginRuleset {
            origin: entry.origin,
            path: path.to_owned(),
            plugin_id: entry.manifest.id.clone(),
            raw_nom,
        });
    }
    Ok(())
}

/// Reads one declared ruleset UTF-8 source from an inline cache or backing package.
fn read_entry_ruleset(entry: &RegisteredPlugin, path: &str) -> Result<String, PluginError> {
    if let Some(inline) = entry.inline_rulesets.get(path) {
        return Ok(inline.clone());
    }
    read_package_ruleset(&entry.package_source, path)
}

/// Reads and UTF-8-validates one declared ruleset file from `package_source` within `MAX_RULESET_FILE_BYTES`.
fn read_package_ruleset(
    package_source: &PluginPackageSource,
    path: &str,
) -> Result<String, PluginError> {
    let bytes = package_source
        .read_file(path, MAX_RULESET_FILE_BYTES)
        .map_err(|error| match error {
            PluginError::AssetNotFound => PluginError::RulesetFileNotFound {
                path: path.to_owned(),
            },
            PluginError::AssetTooLarge { length, max_length } => {
                PluginError::RulesetFileTooLarge { length, max_length }
            }
            other => other,
        })?;
    String::from_utf8(bytes).map_err(|_| PluginError::RulesetInvalidUtf8 {
        path: path.to_owned(),
    })
}

/// Verifies every declared `ruleset_file` exists, fits within size caps, and decodes as UTF-8.
fn verify_package_rulesets(
    manifest: &PluginManifest,
    package_source: &PluginPackageSource,
) -> Result<(), PluginError> {
    for spec in &manifest.rulesets {
        let _ = read_package_ruleset(package_source, &spec.path)?;
    }
    Ok(())
}

/// Collects direct non-symlink child paths of `directory` in sorted order enforcing [`MAX_DISCOVERED_PACKAGES`].
fn collect_sorted_child_paths(directory: &Path) -> Result<Vec<PathBuf>, PluginError> {
    let mut children = Vec::new();
    for entry_result in fs::read_dir(directory)? {
        let entry = entry_result?;
        let file_type = entry.file_type()?;
        if file_type.is_symlink() || (!file_type.is_dir() && !file_type.is_file()) {
            continue;
        }
        if children.len() >= MAX_DISCOVERED_PACKAGES {
            return Err(PluginError::RegistryLimitExceeded {
                max_plugins: MAX_REGISTERED_PLUGINS,
            });
        }
        children.push(entry.path());
    }
    children.sort();
    Ok(children)
}

/// Compares two candidates for the same `plugin_id` by `SemVer` version, then Directory > Archive.
fn compare_package_precedence(left: &DiscoveredPlugin, right: &DiscoveredPlugin) -> Ordering {
    let version_order = left.version.cmp(&right.version);
    if version_order != Ordering::Equal {
        return version_order;
    }
    let left_is_dir = left.package_source.format() == PluginPackageFormat::Directory;
    let right_is_dir = right.package_source.format() == PluginPackageFormat::Directory;
    left_is_dir.cmp(&right_is_dir)
}

/// Inspects one direct child path and loads a plugin candidate when it is a folder or `.nomp` archive.
fn discover_plugin_candidate(
    candidate_path: &Path,
    origin: PluginOrigin,
    strict_origin_match: bool,
) -> Result<Option<DiscoveredPlugin>, PluginError> {
    let link_meta = fs::symlink_metadata(candidate_path)?;
    if link_meta.file_type().is_symlink() {
        return Ok(None);
    }

    if link_meta.is_dir() {
        return load_directory_candidate(candidate_path, origin, strict_origin_match);
    }

    if link_meta.is_file() {
        let Some(file_name) = candidate_path.file_name().and_then(|name| name.to_str()) else {
            return Ok(None);
        };
        if package::has_nomp_extension(file_name) {
            return load_archive_candidate(candidate_path, origin, strict_origin_match).map(Some);
        }
    }

    Ok(None)
}

/// Returns true when `plugin_id` matches an exact ID or trailing-`*` prefix pattern in `excluded_ids`.
fn is_excluded_plugin_id(plugin_id: &str, excluded_ids: &[&str]) -> bool {
    excluded_ids.iter().any(|pattern| {
        if let Some(prefix) = pattern.strip_suffix('*') {
            !prefix.is_empty() && plugin_id.starts_with(prefix)
        } else {
            *pattern == plugin_id
        }
    })
}

/// Opens a `.nomp` archive, validates its root `plugin.nom`, and builds a [`DiscoveredPlugin`].
fn load_archive_candidate(
    archive_path: &Path,
    origin: PluginOrigin,
    strict_origin_match: bool,
) -> Result<DiscoveredPlugin, PluginError> {
    let archive = NompArchive::open(archive_path)?;
    let raw_manifest = archive
        .read_entry(PLUGIN_MANIFEST_FILE_NAME, MAX_MANIFEST_BYTES)
        .map_err(|error| match error {
            PluginError::AssetTooLarge { length, max_length } => {
                PluginError::ManifestFileTooLarge { length, max_length }
            }
            other => other,
        })?;
    let source = String::from_utf8(raw_manifest).map_err(|_| PluginError::InvalidArchive {
        reason: "plugin.nom inside archive must be valid UTF-8".into(),
    })?;
    parse_discovered_manifest(
        &source,
        origin,
        strict_origin_match,
        PluginPackageSource::Archive(archive),
    )
}

/// Loads `plugin.nom` from an unpacked directory when present and builds a [`DiscoveredPlugin`].
fn load_directory_candidate(
    plugin_dir: &Path,
    origin: PluginOrigin,
    strict_origin_match: bool,
) -> Result<Option<DiscoveredPlugin>, PluginError> {
    let manifest_path = plugin_dir.join(PLUGIN_MANIFEST_FILE_NAME);
    let Ok(link_meta) = fs::symlink_metadata(&manifest_path) else {
        return Ok(None);
    };
    if link_meta.file_type().is_symlink() || !link_meta.is_file() {
        return Ok(None);
    }

    let declared_length = usize::try_from(link_meta.len()).unwrap_or(usize::MAX);
    if declared_length > MAX_MANIFEST_BYTES {
        return Err(PluginError::ManifestFileTooLarge {
            length: declared_length,
            max_length: MAX_MANIFEST_BYTES,
        });
    }

    let mut raw_bytes = Vec::with_capacity(declared_length);
    let limit = u64::try_from(MAX_MANIFEST_BYTES)
        .unwrap_or(u64::MAX)
        .saturating_add(1);
    File::open(&manifest_path)?
        .take(limit)
        .read_to_end(&mut raw_bytes)?;
    if raw_bytes.len() > MAX_MANIFEST_BYTES {
        return Err(PluginError::ManifestFileTooLarge {
            length: raw_bytes.len(),
            max_length: MAX_MANIFEST_BYTES,
        });
    }
    let source = String::from_utf8(raw_bytes).map_err(|_| {
        PluginError::Io(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "plugin.nom must be valid UTF-8",
        ))
    })?;
    let canonical_root = fs::canonicalize(plugin_dir)?;
    parse_discovered_manifest(
        &source,
        origin,
        strict_origin_match,
        PluginPackageSource::Directory(canonical_root),
    )
    .map(Some)
}

/// Parses and validates a candidate `plugin.nom` manifest together with origin, rulesets, and `SemVer` rules.
fn parse_discovered_manifest(
    source: &str,
    origin: PluginOrigin,
    strict_origin_match: bool,
    package_source: PluginPackageSource,
) -> Result<DiscoveredPlugin, PluginError> {
    let manifest = manifest::parse_plugin_manifest(source)?;
    manifest.validate()?;
    if origin == PluginOrigin::External
        && (manifest.origin != PluginOrigin::External || manifest.uses_core_only_features())
    {
        return Err(PluginError::OriginMismatch);
    }
    if strict_origin_match && manifest.origin != origin {
        return Err(PluginError::OriginMismatch);
    }
    verify_package_rulesets(&manifest, &package_source)?;
    verify_package_vault_seeds(&manifest, &package_source)?;
    let version = PluginVersion::parse(&manifest.version)?;
    Ok(DiscoveredPlugin {
        manifest,
        package_source,
        version,
    })
}

/// Compares two matching `(plugin, block_handler, explicit_match)` candidates by `STRAT-PLUGIN-019` precedence.
fn select_higher_block_handler<'a>(
    current: Option<(&'a RegisteredPlugin, &'a BlockHandlerSpec, bool)>,
    candidate: (&'a RegisteredPlugin, &'a BlockHandlerSpec, bool),
) -> (&'a RegisteredPlugin, &'a BlockHandlerSpec, bool) {
    let Some(best) = current else {
        return candidate;
    };
    let candidate_ref = BlockHandlerMatchRef {
        explicit_match: candidate.2,
        handler: candidate.1,
        origin: candidate.0.origin,
        plugin_id: &candidate.0.manifest.id,
    };
    let best_ref = BlockHandlerMatchRef {
        explicit_match: best.2,
        handler: best.1,
        origin: best.0.origin,
        plugin_id: &best.0.manifest.id,
    };
    if nom_routing::is_higher_block_precedence(candidate_ref, best_ref) {
        candidate
    } else {
        best
    }
}

/// Compares two matching `(plugin, entity_handler)` candidates by `STRAT-PLUGIN-019` precedence.
fn select_higher_entity_handler<'a>(
    current: Option<(&'a RegisteredPlugin, &'a EntityHandlerSpec)>,
    candidate: (&'a RegisteredPlugin, &'a EntityHandlerSpec),
) -> (&'a RegisteredPlugin, &'a EntityHandlerSpec) {
    let Some(best) = current else {
        return candidate;
    };
    let candidate_ref = EntityHandlerMatchRef {
        handler: candidate.1,
        origin: candidate.0.origin,
        plugin_id: &candidate.0.manifest.id,
    };
    let best_ref = EntityHandlerMatchRef {
        handler: best.1,
        origin: best.0.origin,
        plugin_id: &best.0.manifest.id,
    };
    if nom_routing::is_higher_entity_precedence(candidate_ref, best_ref) {
        candidate
    } else {
        best
    }
}

/// Compares two matching `(plugin, handler)` candidates using the deterministic precedence order.
fn select_higher_precedence_match<'a>(
    current: Option<(&'a RegisteredPlugin, &'a FileHandlerSpec)>,
    candidate: (&'a RegisteredPlugin, &'a FileHandlerSpec),
) -> (&'a RegisteredPlugin, &'a FileHandlerSpec) {
    let Some(best) = current else {
        return candidate;
    };
    let candidate_ref = HandlerMatchRef {
        handler: candidate.1,
        origin: candidate.0.origin,
        plugin_id: &candidate.0.manifest.id,
    };
    let best_ref = HandlerMatchRef {
        handler: best.1,
        origin: best.0.origin,
        plugin_id: &best.0.manifest.id,
    };
    if file_routing::is_higher_precedence(candidate_ref, best_ref) {
        candidate
    } else {
        best
    }
}

/// Selects the unique winning package for one `plugin_id`: highest `SemVer` wins regardless of
/// format, directory overrides `.nomp` on equal `SemVer`, and winning ties fail cleanly.
fn select_winning_package(
    candidates: Vec<DiscoveredPlugin>,
) -> Result<DiscoveredPlugin, PluginError> {
    let mut best: Option<DiscoveredPlugin> = None;
    let mut tied_at_best = false;

    for candidate in candidates {
        let Some(current) = &best else {
            best = Some(candidate);
            continue;
        };
        let order = compare_package_precedence(&candidate, current);
        if order == Ordering::Greater {
            best = Some(candidate);
            tied_at_best = false;
        } else if order == Ordering::Equal {
            tied_at_best = true;
        }
    }

    if tied_at_best {
        return Err(PluginError::DuplicatePluginId);
    }
    best.ok_or(PluginError::PluginNotFound)
}
