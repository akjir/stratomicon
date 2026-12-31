// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Central [`PluginRegistry`] store coordinating discovery, trust policy enforcement, asset
//! resolution, handler dispatch, and sandboxed WebAssembly invocations.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::Value as JsonValue;

use crate::error::PluginError;
use crate::manifest::types::{LinkTargetKind, PluginManifest, PluginOrigin, PluginPermission};
use crate::package::whitelist::{CorePluginLoadReport, CorePluginWhitelist};
use crate::registry::assets;
use crate::registry::discovery;
use crate::registry::dispatch;
use crate::registry::types::{
    ActiveCoreVaultSeed, ActivePluginRuleset, ExternalPluginLoadReport, PluginDescriptor,
    PreparedCorePluginsReload, PreparedWasmInvocation, RegisteredPlugin, ResolvedPluginAsset,
    StagedExternalPlugins, MAX_REGISTERED_PLUGINS,
};
use crate::routing::file::{FileHandlerCandidate, ResolvedFileHandler};
use crate::routing::link::{LinkHandlerCandidate, ResolvedLinkHandler};
use crate::routing::nom::{ResolvedBlockHandler, ResolvedEntityHandler};
use crate::routing::thumbnail::ResolvedThumbnailProvider;
use crate::security::PluginTrustPolicy;
use crate::sync_contract::{
    PluginSyncReconcileRequest, ResolvedSyncRules, SyncDecision, SyncHookContext,
};
use crate::views::DeclarativeViewSpec;
use crate::wasm_runtime::{self, WasmEngine, WasmFileInput, WasmPluginInfo};

/// Central registry managing Core and External runtime plugins, trust policy, assets, and WASM calls.
pub struct PluginRegistry {
    engine: Arc<dyn WasmEngine>,
    excluded_core_ids: BTreeSet<String>,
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
            excluded_core_ids: BTreeSet::new(),
            plugins: BTreeMap::new(),
            policy,
        }
    }

    /// Returns a sorted deduplicated list of normalized non-`.nom` extensions declared by active plugins.
    #[must_use]
    pub fn active_file_handler_extensions(&self) -> Vec<String> {
        dispatch::active_file_handler_extensions(&self.plugins, &self.policy)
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
        let entry = dispatch::require_active_plugin(&self.plugins, &self.policy, plugin_id)?;
        Ok(dispatch::effective_approved_host_permissions(
            &self.policy,
            entry,
        ))
    }

    /// Returns the number of compiled WASM modules currently cached in the backing [`WasmEngine`].
    #[must_use]
    pub fn cached_wasm_module_count(&self) -> usize {
        self.engine.cached_module_count()
    }

    /// Removes all non-dev [`PluginOrigin::External`] plugins (preserving active `--dev-plugin`
    /// entries across vault close/open transitions) and evicts removed WASM cache entries.
    pub fn clear_non_dev_external_plugins(&mut self) -> bool {
        let removed_ids: Vec<String> = self
            .plugins
            .iter()
            .filter(|(_, plugin)| plugin.origin == PluginOrigin::External && !plugin.dev_mode)
            .map(|(plugin_id, _)| plugin_id.clone())
            .collect();
        if removed_ids.is_empty() {
            return false;
        }
        self.plugins
            .retain(|_, plugin| plugin.origin != PluginOrigin::External || plugin.dev_mode);
        for plugin_id in removed_ids {
            self.engine.evict_plugin(&plugin_id);
        }
        self.evict_inactive_wasm_plugins();
        true
    }

    /// Removes all plugins with the specified [`PluginOrigin`] and evicts their cached WASM modules.
    pub fn clear_origin(&mut self, origin: PluginOrigin) {
        let removed_ids: Vec<String> = self
            .plugins
            .iter()
            .filter(|(_, plugin)| plugin.origin == origin)
            .map(|(plugin_id, _)| plugin_id.clone())
            .collect();
        self.plugins.retain(|_, plugin| plugin.origin != origin);
        if origin == PluginOrigin::Core {
            self.excluded_core_ids.clear();
        }
        for plugin_id in removed_ids {
            self.engine.evict_plugin(&plugin_id);
        }
        self.evict_inactive_wasm_plugins();
    }

    /// Drops all compiled WASM modules from the backing [`WasmEngine`] cache.
    pub fn clear_wasm_cache(&self) {
        self.engine.clear_cache();
    }

    /// Returns true when `plugin_id` is currently registered in this registry.
    #[must_use]
    pub fn contains_plugin(&self, plugin_id: &str) -> bool {
        self.plugins.contains_key(plugin_id)
    }

    /// Returns the canonical root directory for a registered dev-mode plugin, or `None` for
    /// non-dev or unknown plugins.
    #[must_use]
    pub fn dev_plugin_root(&self, plugin_id: &str) -> Option<&Path> {
        self.plugins
            .get(plugin_id)
            .filter(|entry| entry.dev_mode)
            .and_then(|entry| entry.dev_root.as_deref())
    }

    /// Returns all `(plugin_id, canonical_root)` pairs for currently registered dev-mode plugins.
    #[must_use]
    pub fn dev_plugin_roots(&self) -> BTreeMap<String, PathBuf> {
        self.plugins
            .iter()
            .filter_map(|(plugin_id, entry)| {
                if entry.dev_mode {
                    entry
                        .dev_root
                        .as_ref()
                        .map(|root| (plugin_id.clone(), root.clone()))
                } else {
                    None
                }
            })
            .collect()
    }

    /// Returns true when at least one currently active plugin handles normalized `extension`.
    #[must_use]
    pub fn has_active_file_handler_for_extension(&self, extension: &str) -> bool {
        dispatch::has_active_file_handler_for_extension(&self.plugins, &self.policy, extension)
    }

    /// Returns true when `plugin_id` is active, declares `permission`, and holds host approval
    /// when `permission` is host-privileged (verified Core plugins are always approved).
    #[must_use]
    pub fn has_approved_host_permission(
        &self,
        plugin_id: &str,
        permission: PluginPermission,
    ) -> bool {
        self.plugins.get(plugin_id).is_some_and(|entry| {
            dispatch::is_entry_active(&self.plugins, &self.policy, entry)
                && entry.manifest.has_permission(permission)
                && (entry.origin == PluginOrigin::Core
                    || !permission.is_host_privileged()
                    || self
                        .policy
                        .is_host_permission_approved(plugin_id, permission))
        })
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
            dispatch::is_entry_active(&self.plugins, &self.policy, entry)
                && entry.manifest.has_permission(permission)
        })
    }

    /// Queries `stratomicon_plugin_info` from an active registered plugin's sandboxed WASM module.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] when the plugin is missing, disabled, WASM is disallowed, or execution fails.
    pub fn inspect_wasm_plugin_info(&self, plugin_id: &str) -> Result<WasmPluginInfo, PluginError> {
        dispatch::inspect_wasm_plugin_info(
            &self.plugins,
            &self.policy,
            self.engine.as_ref(),
            plugin_id,
        )
    }

    /// Executes a declared WASM command on `plugin_id` with no attached file input.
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
        self.invoke_command_with_file(plugin_id, command, payload, &WasmFileInput::None)
    }

    /// Executes a declared WASM ABI `v2` command on `plugin_id` with an optional invocation-scoped file.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] when the plugin or command is missing, disabled, policy denies WASM,
    /// the `.wasm` artifact is absent, or sandboxed execution fails.
    pub fn invoke_command_with_file(
        &self,
        plugin_id: &str,
        command: &str,
        payload: &JsonValue,
        file_input: &WasmFileInput,
    ) -> Result<JsonValue, PluginError> {
        dispatch::invoke_command(
            &self.plugins,
            &self.policy,
            &self.engine,
            plugin_id,
            command,
            payload,
            file_input,
        )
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
        dispatch::invoke_sync_hook(
            &self.plugins,
            &self.policy,
            self.engine.as_ref(),
            plugin_id,
            context,
        )
    }

    /// Returns true when `plugin_id` is registered with verified [`PluginOrigin::Core`] provenance.
    #[must_use]
    pub fn is_core_plugin(&self, plugin_id: &str) -> bool {
        self.plugins
            .get(plugin_id)
            .is_some_and(|entry| entry.origin == PluginOrigin::Core)
    }

    /// Returns true when `plugin_id` is registered as an explicit desktop `--dev-plugin`.
    #[must_use]
    pub fn is_dev_plugin(&self, plugin_id: &str) -> bool {
        self.plugins
            .get(plugin_id)
            .is_some_and(|entry| entry.dev_mode)
    }

    /// Returns true when `plugin_id` is either a loaded verified Core plugin or a discovered Core
    /// plugin skipped by active startup exclusions (such as bare App Shell skeleton mode).
    #[must_use]
    pub fn is_known_core_plugin(&self, plugin_id: &str) -> bool {
        self.is_core_plugin(plugin_id)
            || (!self.plugins.contains_key(plugin_id) && self.excluded_core_ids.contains(plugin_id))
    }

    /// Returns true when `plugin_id` is registered and currently active under policy.
    #[must_use]
    pub fn is_plugin_active(&self, plugin_id: &str) -> bool {
        self.plugins
            .get(plugin_id)
            .is_some_and(|entry| dispatch::is_entry_active(&self.plugins, &self.policy, entry))
    }

    /// Returns a deterministic sorted list of all loaded plugins with risk, format, and policy metadata.
    #[must_use]
    pub fn list_plugins(&self) -> Vec<PluginDescriptor> {
        dispatch::list_plugins(&self.plugins, &self.policy)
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
        discovery::load_plugins_from_dir(
            &mut self.plugins,
            &mut self.excluded_core_ids,
            directory,
            PluginOrigin::Core,
            excluded_ids,
        )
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
        discovery::load_core_plugins_dir_verified(
            &mut self.plugins,
            &mut self.excluded_core_ids,
            directory,
            whitelist,
            excluded_ids,
        )
    }

    /// Scans a vault's external plugins directory (for example `.stratomicon/plugins/`) for folders
    /// and `.nomp` archives and loads winning versions.
    ///
    /// Missing directories are treated as zero external plugins rather than an error.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] when scanning the directory fails with an I/O error or when a
    /// manifest or archive fails parsing, security validation, or registration.
    pub fn load_external_plugins_dir(&mut self, directory: &Path) -> Result<usize, PluginError> {
        discovery::load_plugins_from_dir(
            &mut self.plugins,
            &mut self.excluded_core_ids,
            directory,
            PluginOrigin::External,
            &[],
        )
    }

    /// Scans a vault's external plugins directory while isolating per-candidate errors so a single
    /// malformed `plugin.nom` or corrupt `.nomp` is reported in [`ExternalPluginLoadReport::skipped`]
    /// and skipped instead of aborting vault startup.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] only when reading the plugins directory itself fails or exceeds
    /// the directory scan ceiling.
    pub fn load_external_plugins_dir_resilient(
        &mut self,
        directory: &Path,
    ) -> Result<ExternalPluginLoadReport, PluginError> {
        discovery::load_external_plugins_dir_resilient(
            &mut self.plugins,
            &self.excluded_core_ids,
            directory,
        )
    }

    /// Returns all currently active plugins declaring a file handler for `extension`, sorted in
    /// deterministic precedence order (`priority` descending, `Core` before `External`, `plugin_id` ascending).
    #[must_use]
    pub fn matching_file_handlers_for_extension(
        &self,
        extension: &str,
    ) -> Vec<FileHandlerCandidate> {
        dispatch::matching_file_handlers_for_extension(&self.plugins, &self.policy, extension)
    }

    /// Returns all currently active plugins declaring a link handler for `target`, sorted in
    /// deterministic precedence order (`priority` descending, `Core` before `External`, `plugin_id` ascending).
    #[must_use]
    pub fn matching_link_handlers_for_target(
        &self,
        target: LinkTargetKind,
    ) -> Vec<LinkHandlerCandidate> {
        dispatch::matching_link_handlers_for_target(&self.plugins, &self.policy, target)
    }

    /// Returns true when registered `plugin_id` declares `permission` in its manifest, regardless
    /// of current activation state.
    #[must_use]
    pub fn plugin_declares_permission(
        &self,
        plugin_id: &str,
        permission: PluginPermission,
    ) -> bool {
        self.plugins
            .get(plugin_id)
            .is_some_and(|entry| entry.manifest.has_permission(permission))
    }

    /// Returns the declared Global Store `(read_domains, write_domains)` for verified Core plugin
    /// `plugin_id`, or empty vectors when unregistered or non-Core.
    #[must_use]
    pub fn plugin_global_domains(&self, plugin_id: &str) -> (Vec<String>, Vec<String>) {
        let Some(entry) = self.plugins.get(plugin_id) else {
            return (Vec::new(), Vec::new());
        };
        if entry.origin == PluginOrigin::Core && entry.manifest.origin == PluginOrigin::Core {
            (
                entry.manifest.global_read_domains.clone(),
                entry.manifest.global_write_domains.clone(),
            )
        } else {
            (Vec::new(), Vec::new())
        }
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

    /// Validates trust policy and builds a self-contained [`PreparedWasmInvocation`] for off-lock execution.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] when the plugin or command is missing, disabled, or WASM is disallowed.
    pub fn prepare_command(
        &self,
        plugin_id: &str,
        command: &str,
    ) -> Result<PreparedWasmInvocation, PluginError> {
        dispatch::prepare_command(
            &self.plugins,
            &self.policy,
            &self.engine,
            plugin_id,
            command,
        )
    }

    /// Scans `dir` and stages Core plugins (optionally verified against `whitelist`) without
    /// mutating this registry.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] when scanning, manifest validation, hashing, collision checks, or
    /// capacity bounds fail.
    pub fn prepare_core_plugins_reload(
        &self,
        dir: &Path,
        whitelist: Option<&CorePluginWhitelist>,
    ) -> Result<PreparedCorePluginsReload, PluginError> {
        self.prepare_core_plugins_reload_excluding(dir, whitelist, &[])
    }

    /// Scans `dir` and stages Core plugins (optionally verified against `whitelist`), skipping
    /// candidates matching `excluded_ids` prior to directory scanning, hashing, or manifest parsing
    /// whenever their package name matches an excluded identifier or prefix pattern.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] when scanning, manifest validation, hashing, collision checks, or
    /// capacity bounds fail.
    pub fn prepare_core_plugins_reload_excluding(
        &self,
        dir: &Path,
        whitelist: Option<&CorePluginWhitelist>,
        excluded_ids: &[&str],
    ) -> Result<PreparedCorePluginsReload, PluginError> {
        discovery::prepare_core_plugins_reload_excluding(
            &self.plugins,
            dir,
            whitelist,
            excluded_ids,
        )
    }

    /// Validates trust policy and builds a thumbnail-bounded [`PreparedWasmInvocation`] for off-lock
    /// `thumbnail_provider` execution.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] when the plugin or command is missing, disabled, or WASM is disallowed.
    pub fn prepare_thumbnail_provider_command(
        &self,
        plugin_id: &str,
        command: &str,
    ) -> Result<PreparedWasmInvocation, PluginError> {
        dispatch::prepare_thumbnail_provider_command(
            &self.plugins,
            &self.policy,
            &self.engine,
            plugin_id,
            command,
        )
    }

    /// Scans explicit desktop `--dev-plugin` root directories with canonical-runtime filtering and
    /// stages validated dev-mode external plugins without mutating this registry.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] when any dev directory is missing, symlinked, violates canonical
    /// package bounds, fails `plugin_spec 0.5.0` validation, duplicates another dev or Core plugin
    /// ID, or exceeds [`MAX_REGISTERED_PLUGINS`].
    pub fn prepare_dev_plugins_reload(
        &self,
        dirs: &[PathBuf],
    ) -> Result<StagedExternalPlugins, PluginError> {
        discovery::prepare_dev_plugins_reload(&self.plugins, &self.excluded_core_ids, dirs)
    }

    /// Scans an optional vault external plugins directory together with explicit desktop
    /// `--dev-plugin` directories without mutating this registry, letting dev plugins override
    /// matching IDs from the vault external plugins directory.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] when any scanned package violates manifest, security, origin,
    /// duplicate Core ID, or registry capacity bounds.
    pub fn prepare_external_and_dev_plugins_reload(
        &self,
        external_dir: Option<&Path>,
        dev_dirs: &[PathBuf],
    ) -> Result<StagedExternalPlugins, PluginError> {
        discovery::prepare_external_and_dev_plugins_reload(
            &self.plugins,
            &self.excluded_core_ids,
            external_dir,
            dev_dirs,
        )
    }

    /// Scans an optional vault external plugins directory resiliently together with explicit
    /// desktop `--dev-plugin` directories without mutating this registry.
    ///
    /// Vault external candidate errors are isolated in [`ExternalPluginLoadReport::skipped`] and
    /// strictly older versions superseded by an active newer version are recorded in
    /// [`ExternalPluginLoadReport::ignored_older_versions`], while explicit `--dev-plugin`
    /// checkouts remain atomic fail-closed.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] when any `--dev-plugin` directory fails validation or reading the
    /// vault external plugins directory itself fails.
    pub fn prepare_external_and_dev_plugins_reload_resilient(
        &self,
        external_dir: Option<&Path>,
        dev_dirs: &[PathBuf],
    ) -> Result<(StagedExternalPlugins, ExternalPluginLoadReport), PluginError> {
        discovery::prepare_external_and_dev_plugins_reload_resilient(
            &self.plugins,
            &self.excluded_core_ids,
            external_dir,
            dev_dirs,
        )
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
        discovery::prepare_external_plugins_reload(
            &self.plugins,
            &self.excluded_core_ids,
            directory,
        )
    }

    /// Reads all `STRAT-RULESET 0.5.0` `.nom` files declared by active [`PluginOrigin::Core`] plugins.
    ///
    /// Returns results in deterministic ascending `(plugin_id, path)` order and strictly excludes
    /// disabled and external plugins so Core rulesets remain recoverable when an external ruleset fails.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] when reading or decoding a declared Core ruleset file fails.
    pub fn read_active_core_plugin_rulesets(
        &self,
    ) -> Result<Vec<ActivePluginRuleset>, PluginError> {
        assets::read_active_core_plugin_rulesets(&self.plugins, &self.policy)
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
        assets::read_active_core_vault_seeds(&self.plugins, &self.policy)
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
        assets::read_active_plugin_rulesets(&self.plugins, &self.policy)
    }

    /// Reads a validated read-only plugin UI asset directly from either a directory or `.nomp` archive.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] when the plugin is unknown or disabled, the path attempts traversal,
    /// targets excluded dev trees or `.nomp` files, is missing, or exceeds `max_bytes`.
    pub fn read_plugin_asset(
        &self,
        plugin_id: &str,
        raw_asset_path: &str,
        max_bytes: usize,
    ) -> Result<Vec<u8>, PluginError> {
        assets::read_plugin_asset(
            &self.plugins,
            &self.policy,
            plugin_id,
            raw_asset_path,
            max_bytes,
        )
    }

    /// Executes a byte-based 3-way reconciliation against `plugin_id`'s declared
    /// `on_sync_conflict` hook under active trust policy and sandbox limits.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] when the plugin is missing, disabled, lacks `sync:rules`,
    /// does not declare `on_sync_conflict`, policy denies WASM, or sandboxed execution fails.
    pub fn reconcile_via_plugin(
        &self,
        plugin_id: &str,
        request: PluginSyncReconcileRequest<'_>,
    ) -> Result<SyncDecision, PluginError> {
        let context = SyncHookContext::for_reconcile(request);
        self.invoke_sync_hook(plugin_id, &context)
    }

    /// Attaches an in-memory `STRAT-RULESET 0.5.0` `.nom` source to an inline-registered plugin.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] when `plugin_id` is absent, `path` is not declared in its manifest,
    /// or `raw_nom` exceeds [`crate::manifest::types::MAX_RULESET_FILE_BYTES`].
    pub fn register_inline_ruleset(
        &mut self,
        plugin_id: &str,
        path: &str,
        raw_nom: String,
    ) -> Result<(), PluginError> {
        assets::register_inline_ruleset(&mut self.plugins, plugin_id, path, raw_nom)
    }

    /// Attaches an in-memory starter vault seed `.nom` source to an inline-registered Core plugin.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] when `plugin_id` is absent, is not Core, `source` is not declared
    /// in its manifest, or `raw_nom` exceeds [`crate::manifest::types::MAX_SEED_FILE_BYTES`].
    pub fn register_inline_vault_seed(
        &mut self,
        plugin_id: &str,
        source: &str,
        raw_nom: String,
    ) -> Result<(), PluginError> {
        assets::register_inline_vault_seed(&mut self.plugins, plugin_id, source, raw_nom)
    }

    /// Attaches and validates an in-memory declarative `.nom` view definition for an inline plugin.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] when `plugin_id` is absent, `path` is not declared in its manifest,
    /// `raw_nom` exceeds [`crate::views::MAX_VIEW_FILE_BYTES`], view parsing/validation fails, or
    /// the parsed view ID duplicates another view in the same plugin.
    pub fn register_inline_view(
        &mut self,
        plugin_id: &str,
        path: &str,
        raw_nom: &str,
    ) -> Result<DeclarativeViewSpec, PluginError> {
        assets::register_inline_view(&mut self.plugins, plugin_id, path, raw_nom)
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
        discovery::register_plugin(
            &mut self.plugins,
            &self.excluded_core_ids,
            manifest,
            origin,
            root_directory,
            inline_wasm_bytes,
        )
    }

    /// Atomically stages Core plugins from `directory` (skipping `excluded_ids`) and replaces all
    /// existing [`PluginOrigin::Core`] entries only when discovery, validation, and hashing succeed.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] without mutating existing registered Core plugins when loading fails.
    pub fn replace_core_plugins_dir_excluding(
        &mut self,
        directory: &Path,
        excluded_ids: &[&str],
    ) -> Result<usize, PluginError> {
        let prepared = self.prepare_core_plugins_reload_excluding(directory, None, excluded_ids)?;
        let loaded_count = prepared.loaded_count();
        let _ = self.try_apply_prepared_core_plugins_reload(prepared)?;
        Ok(loaded_count)
    }

    /// Atomically stages whitelist-verified Core plugins from `directory` and replaces all
    /// existing [`PluginOrigin::Core`] entries only when scanning, verification, and bounds succeed.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] without mutating existing registered Core plugins when loading fails.
    pub fn replace_core_plugins_dir_verified(
        &mut self,
        directory: &Path,
        whitelist: &CorePluginWhitelist,
        excluded_ids: &[&str],
    ) -> Result<CorePluginLoadReport, PluginError> {
        let prepared =
            self.prepare_core_plugins_reload_excluding(directory, Some(whitelist), excluded_ids)?;
        self.try_apply_prepared_core_plugins_reload(prepared)
    }

    /// Verifies that `plugin_id` is registered and currently active.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError::PluginNotFound`] if the plugin is missing or
    /// [`PluginError::PluginDisabled`] when the plugin is inactive.
    pub fn require_active(&self, plugin_id: &str) -> Result<(), PluginError> {
        let _ = dispatch::require_active_plugin(&self.plugins, &self.policy, plugin_id)?;
        Ok(())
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
        dispatch::require_host_permission(&self.plugins, &self.policy, plugin_id, permission)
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
        dispatch::require_permission(&self.plugins, &self.policy, plugin_id, permission)
    }

    /// Resolves the highest-precedence active `block_handler` for `(<entity_directive>, <block_directive>)` (`STRAT-PLUGIN-019`).
    #[must_use]
    pub fn resolve_block_handler(
        &self,
        entity_directive: &str,
        block_directive: &str,
    ) -> Option<ResolvedBlockHandler> {
        dispatch::resolve_block_handler(
            &self.plugins,
            &self.policy,
            entity_directive,
            block_directive,
        )
    }

    /// Resolves the highest-precedence active `entity_handler` for `<entity_directive>` (`STRAT-PLUGIN-019`).
    #[must_use]
    pub fn resolve_entity_handler(&self, entity_directive: &str) -> Option<ResolvedEntityHandler> {
        dispatch::resolve_entity_handler(&self.plugins, &self.policy, entity_directive)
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
        dispatch::resolve_file_handler(&self.plugins, &self.policy, relative_path, mime_type)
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
        dispatch::resolve_file_handler_for_plugin(
            &self.plugins,
            &self.policy,
            plugin_id,
            relative_path,
            mime_type,
        )
    }

    /// Resolves the highest-precedence active registered link handler matching `target`.
    #[must_use]
    pub fn resolve_link_handler(&self, target: LinkTargetKind) -> Option<ResolvedLinkHandler> {
        dispatch::resolve_link_handler(&self.plugins, &self.policy, target)
    }

    /// Resolves the highest-precedence active, WASM-approved `thumbnail_provider` matching
    /// `file_name` or `mime_type`.
    #[must_use]
    pub fn resolve_thumbnail_provider(
        &self,
        file_name: &str,
        mime_type: Option<&str>,
        is_system_file: bool,
    ) -> Option<ResolvedThumbnailProvider> {
        dispatch::resolve_thumbnail_provider(
            &self.plugins,
            &self.policy,
            file_name,
            mime_type,
            is_system_file,
        )
    }

    /// Resolves a matching active link handler belonging strictly to `plugin_id`.
    #[must_use]
    pub fn resolve_link_handler_for_plugin(
        &self,
        plugin_id: &str,
        target: LinkTargetKind,
    ) -> Option<ResolvedLinkHandler> {
        dispatch::resolve_link_handler_for_plugin(&self.plugins, &self.policy, plugin_id, target)
    }

    /// Resolves a validated active plugin asset handle for off-lock `ETag` checks and reading.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] when the plugin is missing or disabled or the asset path is invalid or excluded.
    pub fn resolve_plugin_asset(
        &self,
        plugin_id: &str,
        raw_asset_path: &str,
    ) -> Result<ResolvedPluginAsset, PluginError> {
        assets::resolve_plugin_asset(&self.plugins, &self.policy, plugin_id, raw_asset_path)
    }

    /// Enables or disables external plugin activation globally, evicting external WASM caches when disabled.
    pub fn set_allow_external_plugins(&mut self, allowed: bool) {
        self.policy.set_allow_external_plugins(allowed);
        if !allowed {
            self.evict_inactive_wasm_plugins();
        }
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
            self.evict_inactive_wasm_plugins();
        }
        let Some(entry) = self.plugins.get(plugin_id) else {
            return Err(PluginError::PluginNotFound);
        };
        Ok(dispatch::describe_plugin(
            &self.plugins,
            &self.policy,
            entry,
        ))
    }

    /// Toggles global WASM execution across all plugins (including Core plugins), clearing cache when disabled.
    pub fn set_global_wasm_enabled(&mut self, enabled: bool) {
        self.policy.set_global_wasm_enabled(enabled);
        if !enabled {
            self.engine.clear_cache();
        }
    }

    /// Sets the explicitly approved host permissions for an external `plugin_id` and returns its descriptor.
    ///
    /// Every requested permission must be host-privileged (`clipboard:*`, `system_fs:*`, or `os:launch`)
    /// and declared in the plugin's manifest. Approving `system_fs:write` also confirms `system_fs:read`
    /// when declared. Core plugins hold all declared permissions permanently and reject modification.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError::PluginNotFound`] when missing, [`PluginError::OriginMismatch`] when
    /// targeting a [`PluginOrigin::Core`] plugin, or [`PluginError::PermissionDenied`] when a
    /// requested permission is non-privileged or not declared by the plugin.
    pub fn set_host_permissions_approval(
        &mut self,
        plugin_id: &str,
        approved_permissions: &[PluginPermission],
    ) -> Result<PluginDescriptor, PluginError> {
        let Some(existing) = self.plugins.get(plugin_id) else {
            return Err(PluginError::PluginNotFound);
        };
        if existing.origin != PluginOrigin::External {
            return Err(PluginError::OriginMismatch);
        }
        let validated =
            dispatch::validate_host_permissions_approval(existing, approved_permissions)?;
        self.policy.set_host_permissions(plugin_id, &validated);
        let Some(entry) = self.plugins.get(plugin_id) else {
            return Err(PluginError::PluginNotFound);
        };
        Ok(dispatch::describe_plugin(
            &self.plugins,
            &self.policy,
            entry,
        ))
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
        if !enabled {
            self.evict_inactive_wasm_plugins();
        }
        let Some(updated_entry) = self.plugins.get(plugin_id) else {
            return Err(PluginError::PluginNotFound);
        };
        Ok(dispatch::describe_plugin(
            &self.plugins,
            &self.policy,
            updated_entry,
        ))
    }

    /// Resolves effective declarative sync rules for `relative_path`.
    #[must_use]
    pub fn sync_rules_for(&self, relative_path: &str) -> ResolvedSyncRules {
        dispatch::sync_rules_for(&self.plugins, &self.policy, relative_path)
    }

    /// Re-verifies a [`PreparedCorePluginsReload`] against the current registry state and
    /// atomically replaces all [`PluginOrigin::Core`] entries and tracked excluded Core IDs.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError::OriginMismatch`], [`PluginError::DuplicatePluginId`], or
    /// [`PluginError::RegistryLimitExceeded`] without mutating the registry when validation fails.
    pub fn try_apply_prepared_core_plugins_reload(
        &mut self,
        prepared: PreparedCorePluginsReload,
    ) -> Result<CorePluginLoadReport, PluginError> {
        let mut seen_ids = BTreeSet::new();
        for (plugin_id, entry) in &prepared.staged.entries {
            if entry.origin != PluginOrigin::Core
                || entry.manifest.origin != PluginOrigin::Core
                || plugin_id != &entry.manifest.id
            {
                return Err(PluginError::OriginMismatch);
            }
            if !seen_ids.insert(plugin_id.as_str())
                || self
                    .plugins
                    .get(plugin_id)
                    .is_some_and(|existing| existing.origin != PluginOrigin::Core)
            {
                return Err(PluginError::DuplicatePluginId);
            }
        }
        for excluded_id in &prepared.staged.excluded_core_ids {
            if self
                .plugins
                .get(excluded_id)
                .is_some_and(|existing| existing.origin != PluginOrigin::Core)
            {
                return Err(PluginError::DuplicatePluginId);
            }
        }
        drop(seen_ids);

        let retained_non_core_count = self
            .plugins
            .values()
            .filter(|entry| entry.origin != PluginOrigin::Core)
            .count();
        if retained_non_core_count.saturating_add(prepared.staged.entries.len())
            > MAX_REGISTERED_PLUGINS
        {
            return Err(PluginError::RegistryLimitExceeded {
                max_plugins: MAX_REGISTERED_PLUGINS,
            });
        }

        self.clear_origin(PluginOrigin::Core);
        self.excluded_core_ids = prepared.staged.excluded_core_ids;
        for (plugin_id, registered) in prepared.staged.entries {
            self.plugins.insert(plugin_id, registered);
        }
        self.evict_inactive_wasm_plugins();
        Ok(prepared.report)
    }

    /// Re-verifies staged dev-mode plugins against the current registry state and atomically
    /// replaces existing `dev_mode == true` entries (overriding any matching non-dev external IDs)
    /// while preserving unrelated non-dev external plugins and selectively evicting changed WASM caches.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError::OriginMismatch`], [`PluginError::DuplicatePluginId`], or
    /// [`PluginError::RegistryLimitExceeded`] without mutating the registry when validation fails.
    pub fn try_apply_staged_dev_plugins(
        &mut self,
        staged: StagedExternalPlugins,
    ) -> Result<(), PluginError> {
        let mut seen_ids = BTreeSet::new();
        for entry in &staged.entries {
            if !entry.dev_mode
                || entry.origin != PluginOrigin::External
                || entry.manifest.origin != PluginOrigin::External
                || entry.manifest.uses_core_only_features()
            {
                return Err(PluginError::OriginMismatch);
            }
            if !seen_ids.insert(entry.manifest.id.as_str())
                || self.excluded_core_ids.contains(&entry.manifest.id)
                || self
                    .plugins
                    .get(&entry.manifest.id)
                    .is_some_and(|existing| existing.origin != PluginOrigin::External)
            {
                return Err(PluginError::DuplicatePluginId);
            }
        }
        let retained_count = self
            .plugins
            .iter()
            .filter(|(plugin_id, entry)| !entry.dev_mode && !seen_ids.contains(plugin_id.as_str()))
            .count();
        if retained_count.saturating_add(staged.entries.len()) > MAX_REGISTERED_PLUGINS {
            return Err(PluginError::RegistryLimitExceeded {
                max_plugins: MAX_REGISTERED_PLUGINS,
            });
        }

        let previous_digests: BTreeMap<String, Option<String>> = self
            .plugins
            .iter()
            .filter(|(plugin_id, entry)| entry.dev_mode || seen_ids.contains(plugin_id.as_str()))
            .map(|(plugin_id, entry)| (plugin_id.clone(), entry.package_sha256.clone()))
            .collect();
        self.plugins
            .retain(|plugin_id, entry| !entry.dev_mode && !seen_ids.contains(plugin_id.as_str()));
        drop(seen_ids);
        let mut next_digests: BTreeMap<String, Option<String>> = BTreeMap::new();
        for entry in staged.entries {
            next_digests.insert(entry.manifest.id.clone(), entry.package_sha256.clone());
            self.plugins.insert(entry.manifest.id.clone(), entry);
        }
        for (plugin_id, old_digest) in previous_digests {
            let unchanged = next_digests
                .get(&plugin_id)
                .is_some_and(|new_digest| *new_digest == old_digest);
            if !unchanged {
                self.engine.evict_plugin(&plugin_id);
            }
        }
        self.evict_inactive_wasm_plugins();
        Ok(())
    }

    /// Re-verifies staged external and dev-mode plugin entries against the current registry state
    /// and atomically replaces all [`PluginOrigin::External`] entries only when every invariant
    /// holds, evicting cached WASM modules for removed or changed packages.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError::OriginMismatch`] if a staged entry is not external or uses Core-only
    /// features, [`PluginError::DuplicatePluginId`] if a staged entry duplicates another staged
    /// entry or collides with a retained or excluded Core plugin, or
    /// [`PluginError::RegistryLimitExceeded`] when retained Core plus staged external entries
    /// exceed [`MAX_REGISTERED_PLUGINS`].
    pub fn try_apply_staged_external_and_dev_plugins(
        &mut self,
        staged: StagedExternalPlugins,
    ) -> Result<(), PluginError> {
        let mut seen_ids = BTreeSet::new();
        for entry in &staged.entries {
            if entry.origin != PluginOrigin::External
                || entry.manifest.origin != PluginOrigin::External
                || entry.manifest.uses_core_only_features()
            {
                return Err(PluginError::OriginMismatch);
            }
            if !seen_ids.insert(entry.manifest.id.as_str())
                || self.excluded_core_ids.contains(&entry.manifest.id)
                || self
                    .plugins
                    .get(&entry.manifest.id)
                    .is_some_and(|existing| existing.origin != PluginOrigin::External)
            {
                return Err(PluginError::DuplicatePluginId);
            }
        }
        drop(seen_ids);
        let retained_non_external_count = self
            .plugins
            .values()
            .filter(|entry| entry.origin != PluginOrigin::External)
            .count();
        if retained_non_external_count.saturating_add(staged.entries.len()) > MAX_REGISTERED_PLUGINS
        {
            return Err(PluginError::RegistryLimitExceeded {
                max_plugins: MAX_REGISTERED_PLUGINS,
            });
        }
        let previous_digests: BTreeMap<String, Option<String>> = self
            .plugins
            .iter()
            .filter(|(_, entry)| entry.origin == PluginOrigin::External)
            .map(|(plugin_id, entry)| (plugin_id.clone(), entry.package_sha256.clone()))
            .collect();
        self.plugins
            .retain(|_, entry| entry.origin != PluginOrigin::External);
        let mut next_digests: BTreeMap<String, Option<String>> = BTreeMap::new();
        for entry in staged.entries {
            next_digests.insert(entry.manifest.id.clone(), entry.package_sha256.clone());
            self.plugins.insert(entry.manifest.id.clone(), entry);
        }
        for (plugin_id, old_digest) in previous_digests {
            let unchanged = next_digests
                .get(&plugin_id)
                .is_some_and(|new_digest| *new_digest == old_digest);
            if !unchanged {
                self.engine.evict_plugin(&plugin_id);
            }
        }
        self.evict_inactive_wasm_plugins();
        Ok(())
    }

    /// Re-verifies staged external entries against the current registry state and atomically
    /// replaces all [`PluginOrigin::External`] entries only when every invariant holds.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError::OriginMismatch`] if a staged entry is not external or uses Core-only
    /// features, [`PluginError::DuplicatePluginId`] if a staged entry duplicates another staged
    /// entry or collides with a retained or excluded Core plugin, or
    /// [`PluginError::RegistryLimitExceeded`] when retained Core plus staged external entries
    /// exceed [`MAX_REGISTERED_PLUGINS`].
    pub fn try_apply_staged_external_plugins(
        &mut self,
        staged: StagedExternalPlugins,
    ) -> Result<(), PluginError> {
        self.try_apply_staged_external_and_dev_plugins(staged)
    }

    /// Verifies without cloning that `plugin_id` remains active, permitted to execute `command`,
    /// and matches `expected_package_sha256` from preparation time.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] when the plugin is disabled, missing, command/WASM policy changed,
    /// or the loaded package SHA-256 changed since preparation.
    pub fn verify_command_executable(
        &self,
        plugin_id: &str,
        command: &str,
        expected_package_sha256: Option<&str>,
    ) -> Result<(), PluginError> {
        dispatch::verify_command_executable(
            &self.plugins,
            &self.policy,
            plugin_id,
            command,
            expected_package_sha256,
        )
    }

    /// Evicts cached compiled WASM modules for every registered plugin that is no longer effectively active.
    fn evict_inactive_wasm_plugins(&self) {
        let active_ids = dispatch::evaluate_effective_active_set(&self.plugins, &self.policy);
        for plugin_id in self.plugins.keys() {
            if !active_ids.contains(plugin_id.as_str()) {
                self.engine.evict_plugin(plugin_id);
            }
        }
    }
}
