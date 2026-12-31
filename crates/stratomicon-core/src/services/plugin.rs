// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Internal plugin and ruleset service ([`PluginService`]) managing [`PluginRegistry`],
//! active `STRAT-RULESET 0.5.0` compilation, trust-policy persistence, and pure ruleset operations.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Write as _;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use stratomicon_library::nom_base::{parse_nom_base_str, FileNode, NomBaseError};
use stratomicon_library::NomUtcTimestamp;
use stratomicon_plugin::{
    verify_dev_plugin_root, ActiveCoreVaultSeed, ActivePluginRuleset, CorePluginLoadReport,
    CorePluginWhitelist, ExternalPluginLoadReport, PluginDescriptor, PluginError, PluginOrigin,
    PluginPermission, PluginRegistry, PluginSyncReconcileRequest, PluginTrustPolicy,
    ResolvedSyncRules, RulesetDeclSpec, SkippedPluginCandidate, SyncDecision, WasmEngine,
};
use stratomicon_ruleset::{
    check_ruleset, compile, validate, CompileError, CompileErrorCode, CompiledRegistry,
    RulesetInput, RulesetOrigin, ValidationReport, MAX_ACTIVE_RULESETS,
};

use crate::error::CoreError;
use crate::events::CoreEvent;
use crate::index_health::IndexHealthStatus;
use crate::logging::{DeferredLogQueue, LogLevel, LogSource, LogSubsystem};
use crate::runtime::{EXTERNAL_PLUGINS_SUBDIRECTORY, INTERNAL_METADATA_DIRECTORY};
use crate::settings::{
    SettingsBucket, SettingsScope, SettingsService, VaultLocalPluginPolicyRevocation,
};
use crate::storage::index::sanitize_index_error;
use crate::storage::vault::OpenVault;

use super::plugin_helpers::{
    build_stored_plugin_policies, compile_active_ruleset_entries,
    is_stored_host_permissions_approval_valid, is_stored_wasm_approval_valid, PolicyPersistUpdate,
};
use super::read_service::CoreReadHandle;
use super::telemetry::EventLogSink;

/// Maximum number of explicit desktop `--dev-plugin` root directories permitted per session.
pub const MAX_DEV_PLUGIN_DIRS: usize = 4;

/// Compact active-plugin ruleset signature used to skip redundant recompilation on policy toggles.
#[derive(Eq, PartialEq)]
struct ActiveRulesetSignature {
    package_sha256: Option<String>,
    plugin_id: String,
    rulesets: Vec<RulesetDeclSpec>,
}

/// Strictly in-memory session-scoped trust override for one `--dev-plugin` root directory.
#[derive(Clone, Debug, Eq, PartialEq)]
struct DevSessionTrustEntry {
    approved_permissions: BTreeSet<PluginPermission>,
    canonical_root: PathBuf,
    wasm_approved: bool,
}

/// Encapsulates plugin lifecycle, trust policy, active ruleset compilation, and WASM execution.
pub(crate) struct PluginService {
    deferred_logs: Option<DeferredLogQueue>,
    dev_auto_trust_host_permissions: bool,
    dev_plugin_dirs: Vec<PathBuf>,
    dev_session_trust: BTreeMap<String, DevSessionTrustEntry>,
    external_plugin_errors: Vec<SkippedPluginCandidate>,
    read_handle: CoreReadHandle,
    registry: PluginRegistry,
    rulesets: Arc<CompiledRegistry>,
}

impl PluginService {
    /// Creates an empty plugin service initialized with default restrictive trust policy.
    #[must_use]
    pub(crate) fn new(read_handle: CoreReadHandle) -> Self {
        let rulesets = Arc::new(CompiledRegistry::empty());
        read_handle.publish_rulesets(Arc::clone(&rulesets));
        Self {
            deferred_logs: None,
            dev_auto_trust_host_permissions: false,
            dev_plugin_dirs: Vec::new(),
            dev_session_trust: BTreeMap::new(),
            external_plugin_errors: Vec::new(),
            read_handle,
            registry: PluginRegistry::new(PluginTrustPolicy::new()),
            rulesets,
        }
    }

    /// Attaches a lock-free-gated [`DeferredLogQueue`] for read-only command preparation logging.
    #[must_use]
    pub(crate) fn with_log_queue(mut self, queue: DeferredLogQueue) -> Self {
        self.deferred_logs = Some(queue);
        self
    }

    /// Creates an empty plugin service backed by an explicit [`WasmEngine`] implementation.
    #[must_use]
    pub(crate) fn with_wasm_engine(
        read_handle: CoreReadHandle,
        wasm_engine: Arc<dyn WasmEngine>,
    ) -> Self {
        let rulesets = Arc::new(CompiledRegistry::empty());
        read_handle.publish_rulesets(Arc::clone(&rulesets));
        Self {
            deferred_logs: None,
            dev_auto_trust_host_permissions: false,
            dev_plugin_dirs: Vec::new(),
            dev_session_trust: BTreeMap::new(),
            external_plugin_errors: Vec::new(),
            read_handle,
            registry: PluginRegistry::with_engine(PluginTrustPolicy::new(), wasm_engine),
            rulesets,
        }
    }

    /// Borrows the attached deferred diagnostic log queue when wired by [`crate::CoreApi`].
    pub(super) fn deferred_logs(&self) -> Option<&DeferredLogQueue> {
        self.deferred_logs.as_ref()
    }

    /// Performs an isolated authoring check on a raw `NOM 1.0.0` `ruleset` string without activating it.
    ///
    /// # Errors
    ///
    /// Returns [`NomBaseError`] when Layer 1 decoding fails.
    pub(crate) fn check_ruleset_nom(
        raw_nom: &str,
        expected: Option<(RulesetOrigin, &str)>,
    ) -> Result<Result<(), Vec<CompileError>>, NomBaseError> {
        let parsed = parse_nom_base_str(raw_nom)?;
        Ok(check_ruleset(&parsed, expected))
    }

    /// Compiles explicit `(origin, verified_namespace, raw_nom)` inputs into an immutable [`CompiledRegistry`].
    ///
    /// # Errors
    ///
    /// Returns [`NomBaseError`] when any input fails Layer 1 decoding.
    pub(crate) fn compile_ruleset_registry(
        inputs: &[(RulesetOrigin, &str, &str)],
    ) -> Result<Result<CompiledRegistry, CompileError>, NomBaseError> {
        if inputs.len() > MAX_ACTIVE_RULESETS {
            return Ok(Err(CompileError::at_origin(
                CompileErrorCode::LimitExceeded,
                None,
                None,
                "Active ruleset count exceeds MAX_ACTIVE_RULESETS (256).",
            )));
        }
        let mut parsed_nodes: Vec<FileNode> = Vec::with_capacity(inputs.len());
        for (_, _, raw_nom) in inputs {
            parsed_nodes.push(parse_nom_base_str(raw_nom)?);
        }
        let mut compiler_inputs: Vec<RulesetInput<'_>> = Vec::with_capacity(inputs.len());
        for ((origin, verified_namespace, _), file_node) in inputs.iter().zip(parsed_nodes.iter()) {
            compiler_inputs.push(RulesetInput {
                file_node,
                origin: *origin,
                verified_namespace,
            });
        }
        Ok(compile(&compiler_inputs))
    }

    /// Validates a raw `NOM 1.0.0` string read-only against an explicit [`CompiledRegistry`].
    ///
    /// # Errors
    ///
    /// Returns [`NomBaseError`] when Layer 1 decoding fails.
    pub(crate) fn validate_nom_with_registry(
        raw_nom: &str,
        registry: &CompiledRegistry,
    ) -> Result<ValidationReport, NomBaseError> {
        let parsed = parse_nom_base_str(raw_nom)?;
        Ok(validate(&parsed, registry))
    }

    /// Returns the number of compiled WASM modules currently held in the LRU cache.
    #[must_use]
    pub(crate) fn cached_wasm_module_count(&self) -> usize {
        self.registry.cached_wasm_module_count()
    }

    /// Clears all non-dev external vault plugins from the active registry (preserving session-level
    /// `--dev-plugin` entries across vault close/open transitions), returning true when any existed.
    pub(crate) fn clear_external_plugins(&mut self) -> bool {
        self.external_plugin_errors.clear();
        self.registry.clear_non_dev_external_plugins()
    }

    /// Returns the non-superseded external plugin package failures from the latest vault scan.
    #[must_use]
    pub(crate) fn external_plugin_errors(&self) -> &[SkippedPluginCandidate] {
        &self.external_plugin_errors
    }

    /// Evicts all compiled WASM modules from the runtime LRU cache.
    pub(crate) fn clear_wasm_cache(&mut self) {
        self.registry.clear_wasm_cache();
    }

    /// Loads bundled Core plugins from `directory`, skipping any plugin ID in `excluded_ids`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when manifest parsing, validation, or registration fails, leaving
    /// any previously loaded Core plugins and active rulesets intact.
    pub(crate) fn configure_core_plugins_dir_excluding(
        &mut self,
        directory: &Path,
        excluded_ids: &[&str],
        settings: &SettingsService,
        open_vault: Option<&mut OpenVault>,
        sink: &mut EventLogSink<'_>,
    ) -> Result<usize, CoreError> {
        let count = self
            .registry
            .replace_core_plugins_dir_excluding(directory, excluded_ids)?;
        let _ = self.sync_policy_from_settings(settings);
        self.sync_active_rulesets(open_vault, sink);
        sink.record_log_lazy(
            LogLevel::Info,
            &LogSource::CoreSubsystem(LogSubsystem::Plugin),
            "plugins.core.loaded",
            None,
            |fields| {
                let loaded_ids: Vec<String> = self
                    .registry
                    .list_plugins()
                    .into_iter()
                    .filter(|descriptor| descriptor.origin == PluginOrigin::Core)
                    .map(|descriptor| descriptor.id)
                    .collect();
                fields.insert("count".to_owned(), count.to_string());
                fields.insert("plugins".to_owned(), loaded_ids.join(","));
            },
        );
        sink.emit(CoreEvent::PluginsChanged);
        Ok(count)
    }

    /// Loads bundled Core plugins from `directory` enforcing `whitelist` ID and SHA-256 checks.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when scanning, manifest validation, or registry bounds fail, leaving
    /// any previously loaded Core plugins and active rulesets intact.
    pub(crate) fn configure_core_plugins_dir_verified(
        &mut self,
        directory: &Path,
        whitelist: &CorePluginWhitelist,
        excluded_ids: &[&str],
        settings: &SettingsService,
        open_vault: Option<&mut OpenVault>,
        sink: &mut EventLogSink<'_>,
    ) -> Result<CorePluginLoadReport, CoreError> {
        let report =
            self.registry
                .replace_core_plugins_dir_verified(directory, whitelist, excluded_ids)?;
        let _ = self.sync_policy_from_settings(settings);
        self.sync_active_rulesets(open_vault, sink);
        record_core_verification_logs(sink, &report);
        sink.emit(CoreEvent::PluginsChanged);
        Ok(report)
    }

    /// Configures explicit desktop `--dev-plugin` root directories (at most [`MAX_DEV_PLUGIN_DIRS`]),
    /// staging and activating them immediately even before a vault is open or alongside an open vault.
    ///
    /// When `auto_trust_host_permissions` is `true`, populates strictly in-memory `dev_session_trust`
    /// for those exact `(plugin_id, canonical_root)` pairs without ever writing to `config.nom`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when `dirs` exceeds [`MAX_DEV_PLUGIN_DIRS`], any root is missing,
    /// symlinked, or non-directory, or staging dev plugins fails, leaving prior state untouched.
    pub(crate) fn configure_dev_plugin_dirs(
        &mut self,
        dirs: &[PathBuf],
        auto_trust_host_permissions: bool,
        settings: &SettingsService,
        open_vault: Option<&mut OpenVault>,
        sink: &mut EventLogSink<'_>,
    ) -> Result<Vec<PluginDescriptor>, CoreError> {
        if dirs.len() > MAX_DEV_PLUGIN_DIRS {
            return Err(CoreError::Plugin(PluginError::RegistryLimitExceeded {
                max_plugins: MAX_DEV_PLUGIN_DIRS,
            }));
        }
        let mut canonical_dirs = Vec::with_capacity(dirs.len());
        for dir in dirs {
            let canonical = verify_dev_plugin_root(dir)?;
            if canonical_dirs.contains(&canonical) {
                return Err(CoreError::Plugin(PluginError::DuplicatePluginId));
            }
            canonical_dirs.push(canonical);
        }

        let rescan_vault = open_vault.is_some() && self.registry.policy().allow_external_plugins();
        let mut external_report: Option<ExternalPluginLoadReport> = None;
        if rescan_vault {
            let external_dir = open_vault.as_deref().map(|vault| {
                vault
                    .files()
                    .root_directory()
                    .join(INTERNAL_METADATA_DIRECTORY)
                    .join(EXTERNAL_PLUGINS_SUBDIRECTORY)
            });
            let (staged, report) = self
                .registry
                .prepare_external_and_dev_plugins_reload_resilient(
                    external_dir.as_deref(),
                    &canonical_dirs,
                )
                .map_err(|error| {
                    record_plugin_lifecycle_error(sink, "plugins.dev.configure_failed", &error);
                    CoreError::Plugin(error)
                })?;
            self.registry
                .try_apply_staged_external_and_dev_plugins(staged)
                .map_err(|error| {
                    record_plugin_lifecycle_error(sink, "plugins.dev.configure_failed", &error);
                    CoreError::Plugin(error)
                })?;
            external_report = Some(report);
        } else {
            let staged = self
                .registry
                .prepare_dev_plugins_reload(&canonical_dirs)
                .map_err(|error| {
                    record_plugin_lifecycle_error(sink, "plugins.dev.configure_failed", &error);
                    CoreError::Plugin(error)
                })?;
            self.registry
                .try_apply_staged_dev_plugins(staged)
                .map_err(|error| {
                    record_plugin_lifecycle_error(sink, "plugins.dev.configure_failed", &error);
                    CoreError::Plugin(error)
                })?;
        }

        if let Some(report) = external_report {
            record_external_plugin_load_report(sink, &report);
            self.external_plugin_errors = report.skipped;
        }

        self.dev_plugin_dirs = canonical_dirs;
        self.dev_auto_trust_host_permissions = auto_trust_host_permissions;
        self.dev_session_trust
            .retain(|_, entry| self.dev_plugin_dirs.contains(&entry.canonical_root));
        if auto_trust_host_permissions {
            self.populate_auto_trust_for_loaded_dev_plugins();
        }

        let _ = self.sync_policy_from_settings(settings);
        self.sync_active_rulesets(open_vault, sink);
        let dev_count = self.dev_plugin_dirs.len();
        sink.record_log_lazy(
            LogLevel::Info,
            &LogSource::CoreSubsystem(LogSubsystem::Plugin),
            "plugins.dev.configured",
            None,
            |fields| {
                fields.insert("count".to_owned(), dev_count.to_string());
                fields.insert(
                    "auto_trust_host_permissions".to_owned(),
                    auto_trust_host_permissions.to_string(),
                );
            },
        );
        sink.emit(CoreEvent::PluginsChanged);
        Ok(self.registry.list_plugins())
    }

    /// Lists all loaded plugins with origin, risk classification, and active WASM status.
    #[must_use]
    pub(crate) fn list_plugins(&self) -> Vec<PluginDescriptor> {
        self.registry.list_plugins()
    }

    /// Loads external vault plugins from `external_plugins_dir`, replacing prior non-dev external
    /// plugins while preserving and refreshing configured `--dev-plugin` directories and isolating
    /// per-candidate discovery errors.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::Plugin`] only when reading the plugins directory itself fails.
    pub(crate) fn load_external_plugins_dir(
        &mut self,
        external_plugins_dir: &Path,
        sink: &mut EventLogSink<'_>,
    ) -> Result<usize, CoreError> {
        let _ = self.registry.clear_non_dev_external_plugins();
        if !self.dev_plugin_dirs.is_empty() {
            match self
                .registry
                .prepare_dev_plugins_reload(&self.dev_plugin_dirs)
                .and_then(|staged| self.registry.try_apply_staged_dev_plugins(staged))
            {
                Ok(()) => {
                    if self.dev_auto_trust_host_permissions {
                        self.populate_auto_trust_for_loaded_dev_plugins();
                    }
                }
                Err(error) => {
                    let detail = error.to_string();
                    sink.record_log_lazy(
                        LogLevel::Error,
                        &LogSource::CoreSubsystem(LogSubsystem::Plugin),
                        "plugins.dev.reload_failed_on_vault_open",
                        Some(&detail),
                        |fields| {
                            fields.insert("error_code".to_owned(), error.code().to_owned());
                        },
                    );
                }
            }
        }
        let report = self
            .registry
            .load_external_plugins_dir_resilient(external_plugins_dir)
            .map_err(|error| {
                record_plugin_lifecycle_error(sink, "plugins.external.load_failed", &error);
                CoreError::Plugin(error)
            })?;
        record_external_plugin_load_report(sink, &report);
        let skipped_count = report.skipped.len();
        let ignored_older_count = report.ignored_older_versions.len();
        let loaded_count = report.loaded_count;
        self.external_plugin_errors = report.skipped;
        let summary_level = if loaded_count > 0 || skipped_count > 0 {
            LogLevel::Info
        } else {
            LogLevel::Debug
        };
        sink.record_log_lazy(
            summary_level,
            &LogSource::CoreSubsystem(LogSubsystem::Plugin),
            "plugins.external.loaded",
            None,
            |fields| {
                fields.insert("count".to_owned(), loaded_count.to_string());
                fields.insert("skipped_count".to_owned(), skipped_count.to_string());
                fields.insert(
                    "ignored_older_count".to_owned(),
                    ignored_older_count.to_string(),
                );
            },
        );
        Ok(loaded_count)
    }

    /// Collects all active verified Core plugin `vault_seed` templates.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::Plugin`] when reading active seed files fails.
    pub(crate) fn read_active_core_vault_seeds(
        &self,
    ) -> Result<Vec<ActiveCoreVaultSeed>, CoreError> {
        Ok(self.registry.read_active_core_vault_seeds()?)
    }

    /// Borrows the underlying [`PluginRegistry`] read-only.
    #[must_use]
    pub(crate) const fn registry(&self) -> &PluginRegistry {
        &self.registry
    }

    /// Invokes a plugin's byte-based `on_sync_conflict` hook under active trust and WASM policy.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::Plugin`] when the plugin is inactive, lacks `sync:rules`, WASM is
    /// disallowed, or execution fails.
    pub(crate) fn reconcile_via_plugin(
        &self,
        plugin_id: &str,
        request: PluginSyncReconcileRequest<'_>,
    ) -> Result<SyncDecision, CoreError> {
        Ok(self.registry.reconcile_via_plugin(plugin_id, request)?)
    }

    /// Atomically rescans vault `.stratomicon/plugins` (when open and `allow_external_plugins` is
    /// `true`) and configured `--dev-plugin` directories, re-applying strictly in-memory
    /// `dev_session_trust`, recompiling active rulesets, invalidating changed WASM cache entries,
    /// and emitting [`CoreEvent::PluginsChanged`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] without mutating the existing registry state when staging fails.
    pub(crate) fn reload_external_plugins(
        &mut self,
        settings: &SettingsService,
        open_vault: Option<&mut OpenVault>,
        sink: &mut EventLogSink<'_>,
    ) -> Result<Vec<PluginDescriptor>, CoreError> {
        let rescan_vault = open_vault.is_some() && self.registry.policy().allow_external_plugins();
        let mut external_report: Option<ExternalPluginLoadReport> = None;
        if rescan_vault {
            let external_dir = open_vault.as_deref().map(|vault| {
                vault
                    .files()
                    .root_directory()
                    .join(INTERNAL_METADATA_DIRECTORY)
                    .join(EXTERNAL_PLUGINS_SUBDIRECTORY)
            });
            let (staged, report) = self
                .registry
                .prepare_external_and_dev_plugins_reload_resilient(
                    external_dir.as_deref(),
                    &self.dev_plugin_dirs,
                )
                .map_err(|error| {
                    record_plugin_lifecycle_error(sink, "plugins.external.reload_failed", &error);
                    CoreError::Plugin(error)
                })?;
            self.registry
                .try_apply_staged_external_and_dev_plugins(staged)
                .map_err(|error| {
                    record_plugin_lifecycle_error(sink, "plugins.external.reload_failed", &error);
                    CoreError::Plugin(error)
                })?;
            external_report = Some(report);
        } else if !self.dev_plugin_dirs.is_empty() {
            let staged = self
                .registry
                .prepare_dev_plugins_reload(&self.dev_plugin_dirs)
                .map_err(|error| {
                    record_plugin_lifecycle_error(sink, "plugins.external.reload_failed", &error);
                    CoreError::Plugin(error)
                })?;
            self.registry
                .try_apply_staged_dev_plugins(staged)
                .map_err(|error| {
                    record_plugin_lifecycle_error(sink, "plugins.external.reload_failed", &error);
                    CoreError::Plugin(error)
                })?;
        }

        if let Some(report) = external_report {
            record_external_plugin_load_report(sink, &report);
            self.external_plugin_errors = report.skipped;
        }

        if self.dev_auto_trust_host_permissions {
            self.populate_auto_trust_for_loaded_dev_plugins();
        }
        let _ = self.sync_policy_from_settings(settings);
        self.sync_active_rulesets(open_vault, sink);
        let descriptors = self.registry.list_plugins();
        let external_count = descriptors
            .iter()
            .filter(|descriptor| descriptor.origin == PluginOrigin::External)
            .count();
        let dev_count = descriptors
            .iter()
            .filter(|descriptor| descriptor.dev_mode)
            .count();
        let auto_trust = self.dev_auto_trust_host_permissions;
        sink.record_log_lazy(
            LogLevel::Info,
            &LogSource::CoreSubsystem(LogSubsystem::Plugin),
            "plugins.external.reloaded",
            None,
            |fields| {
                fields.insert("external_count".to_owned(), external_count.to_string());
                fields.insert("dev_count".to_owned(), dev_count.to_string());
                fields.insert(
                    "auto_trust_host_permissions".to_owned(),
                    auto_trust.to_string(),
                );
            },
        );
        sink.emit(CoreEvent::PluginsChanged);
        Ok(descriptors)
    }

    /// Enforces that `plugin_id` is active and declares `permission`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::Plugin`] when missing, disabled, or lacking `permission`.
    pub(crate) fn require_permission(
        &self,
        plugin_id: &str,
        permission: PluginPermission,
    ) -> Result<(), CoreError> {
        Ok(self.registry.require_permission(plugin_id, permission)?)
    }

    /// Returns read-only access to the active [`CompiledRegistry`].
    #[must_use]
    pub(crate) fn ruleset_registry(&self) -> &CompiledRegistry {
        self.rulesets.as_ref()
    }

    /// Returns a cloned shared handle to the active [`CompiledRegistry`].
    #[must_use]
    pub(crate) fn rulesets_arc(&self) -> Arc<CompiledRegistry> {
        Arc::clone(&self.rulesets)
    }

    /// Enables or disables external plugin activation globally, rescanning open-vault external
    /// plugins resiliently when enabling so malformed or legacy packages on disk are logged and
    /// skipped without blocking valid external plugins or policy toggles.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when reading the plugins directory itself, staging explicit
    /// `--dev-plugin` directories, or persisting `settings.json` fails.
    pub(crate) fn set_allow_external_plugins(
        &mut self,
        allowed: bool,
        settings: &mut SettingsService,
        open_vault: Option<&mut OpenVault>,
        now: NomUtcTimestamp,
        sink: &mut EventLogSink<'_>,
    ) -> Result<Vec<PluginDescriptor>, CoreError> {
        let staged_external = if allowed {
            open_vault
                .as_deref()
                .map(|vault| {
                    let external_plugins_dir = vault
                        .files()
                        .root_directory()
                        .join(INTERNAL_METADATA_DIRECTORY)
                        .join(EXTERNAL_PLUGINS_SUBDIRECTORY);
                    self.registry
                        .prepare_external_and_dev_plugins_reload_resilient(
                            Some(&external_plugins_dir),
                            &self.dev_plugin_dirs,
                        )
                })
                .transpose()
                .map_err(|error| {
                    record_plugin_lifecycle_error(
                        sink,
                        "plugins.external.policy_update_failed",
                        &error,
                    );
                    CoreError::Plugin(error)
                })?
        } else {
            None
        };

        let previously_active = if allowed {
            BTreeSet::new()
        } else {
            self.active_plugin_ids()
        };
        let previous_policy = self.registry.policy().clone();
        self.registry.set_allow_external_plugins(allowed);
        let mut pruned_ribbon_plugin_ids = if allowed {
            BTreeSet::new()
        } else {
            self.newly_inactive_plugin_ids(&previously_active)
        };
        if !allowed {
            for descriptor in self.registry.list_plugins() {
                if descriptor.origin == PluginOrigin::External && !descriptor.dev_mode {
                    pruned_ribbon_plugin_ids.insert(descriptor.id);
                }
            }
        }
        if let Err(error) = self.persist_policy_to_settings(
            settings,
            PolicyPersistUpdate::AllowExternal(allowed),
            &pruned_ribbon_plugin_ids,
            now,
            sink,
        ) {
            let detail = error.to_string();
            sink.record_log_lazy(
                LogLevel::Error,
                &LogSource::CoreSubsystem(LogSubsystem::Plugin),
                "plugins.external.policy_update_failed",
                Some(&detail),
                |fields| {
                    fields.insert("error_code".to_owned(), error.code().to_owned());
                },
            );
            self.rollback_failed_policy_persist(
                previous_policy,
                None,
                true,
                settings,
                open_vault,
                sink,
            );
            return Err(error);
        }
        if let Some((staged, report)) = staged_external {
            if let Err(plugin_error) = self
                .registry
                .try_apply_staged_external_and_dev_plugins(staged)
            {
                let _ = self.sync_policy_from_settings(settings);
                self.sync_active_rulesets(open_vault, sink);
                record_plugin_lifecycle_error(sink, "plugins.external.apply_failed", &plugin_error);
                sink.emit(CoreEvent::PluginsChanged);
                return Err(CoreError::Plugin(plugin_error));
            }
            record_external_plugin_load_report(sink, &report);
            self.external_plugin_errors = report.skipped;
        }
        let _ = self.sync_policy_from_settings(settings);
        let effective_allowed = self.registry.policy().allow_external_plugins();
        self.sync_active_rulesets(open_vault, sink);
        record_plugin_policy_log(
            sink,
            "plugins.external.policy",
            None,
            "allow_external",
            effective_allowed,
        );
        sink.emit(CoreEvent::PluginsChanged);
        Ok(self.registry.list_plugins())
    }

    /// Enables or disables global WASM execution across all plugins and persists to `settings.json`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when persisting `settings.json` fails.
    pub(crate) fn set_global_wasm_enabled(
        &mut self,
        enabled: bool,
        settings: &mut SettingsService,
        open_vault: Option<&mut OpenVault>,
        now: NomUtcTimestamp,
        sink: &mut EventLogSink<'_>,
    ) -> Result<Vec<PluginDescriptor>, CoreError> {
        let previously_active = if enabled {
            BTreeSet::new()
        } else {
            self.active_plugin_ids()
        };
        let previous_rulesets = self.active_ruleset_signatures();
        let previous_policy = self.registry.policy().clone();
        self.registry.set_global_wasm_enabled(enabled);
        let pruned_ribbon_plugin_ids = if enabled {
            BTreeSet::new()
        } else {
            self.newly_inactive_plugin_ids(&previously_active)
        };
        if let Err(error) = self.persist_policy_to_settings(
            settings,
            PolicyPersistUpdate::GlobalWasmEnabled(enabled),
            &pruned_ribbon_plugin_ids,
            now,
            sink,
        ) {
            self.rollback_failed_policy_persist(
                previous_policy,
                Some(&previous_rulesets),
                false,
                settings,
                open_vault,
                sink,
            );
            return Err(error);
        }
        let _ = self.sync_policy_from_settings(settings);
        let effective_enabled = self.registry.policy().global_wasm_enabled();
        if self.active_ruleset_signatures() != previous_rulesets {
            self.sync_active_rulesets(open_vault, sink);
        }
        record_plugin_policy_log(
            sink,
            "plugins.wasm.policy",
            None,
            "enabled",
            effective_enabled,
        );
        sink.emit(CoreEvent::PluginsChanged);
        Ok(self.registry.list_plugins())
    }

    /// Enables or disables a registered plugin and persists to `settings.json`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when missing, required, or persistence fails.
    pub(crate) fn set_plugin_enabled(
        &mut self,
        plugin_id: &str,
        enabled: bool,
        settings: &mut SettingsService,
        open_vault: Option<&mut OpenVault>,
        now: NomUtcTimestamp,
        sink: &mut EventLogSink<'_>,
    ) -> Result<PluginDescriptor, CoreError> {
        let previously_active = if enabled {
            BTreeSet::new()
        } else {
            self.active_plugin_ids()
        };
        let previous_rulesets = self.active_ruleset_signatures();
        let previous_policy = self.registry.policy().clone();
        let _ = self.registry.set_plugin_enabled(plugin_id, enabled)?;
        let mut pruned_ribbon_plugin_ids = if enabled {
            BTreeSet::new()
        } else {
            self.newly_inactive_plugin_ids(&previously_active)
        };
        if !enabled {
            pruned_ribbon_plugin_ids.insert(plugin_id.to_owned());
        }
        if let Err(error) = self.persist_policy_to_settings(
            settings,
            PolicyPersistUpdate::PluginEnabled { enabled, plugin_id },
            &pruned_ribbon_plugin_ids,
            now,
            sink,
        ) {
            self.rollback_failed_policy_persist(
                previous_policy,
                Some(&previous_rulesets),
                false,
                settings,
                open_vault,
                sink,
            );
            return Err(error);
        }
        let _ = self.sync_policy_from_settings(settings);
        let descriptor = self.describe_registered_plugin(plugin_id)?;
        if self.active_ruleset_signatures() != previous_rulesets {
            self.sync_active_rulesets(open_vault, sink);
        }
        record_plugin_policy_log(
            sink,
            "plugin.enabled",
            Some(plugin_id),
            "enabled",
            descriptor.enabled,
        );
        sink.emit(CoreEvent::PluginsChanged);
        Ok(descriptor)
    }

    /// Grants or revokes hash-pinned desktop host permissions and persists to `settings.json`, or
    /// updates strictly in-memory `dev_session_trust` without writing `settings.json` when targeting
    /// a `dev_mode == true` plugin.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the plugin/permissions are invalid or persistence fails.
    pub(crate) fn set_plugin_host_permissions(
        &mut self,
        plugin_id: &str,
        approved_permissions: &[PluginPermission],
        settings: &mut SettingsService,
        now: NomUtcTimestamp,
        sink: &mut EventLogSink<'_>,
    ) -> Result<PluginDescriptor, CoreError> {
        if let Some(canonical_root) = self
            .registry
            .dev_plugin_root(plugin_id)
            .map(Path::to_path_buf)
        {
            let updated = self
                .registry
                .set_host_permissions_approval(plugin_id, approved_permissions)?;
            let validated_set: BTreeSet<PluginPermission> =
                updated.approved_host_permissions.into_iter().collect();
            if validated_set.is_empty() {
                if let Some(entry) = self.dev_session_trust.get_mut(plugin_id) {
                    if entry.canonical_root == canonical_root {
                        entry.approved_permissions.clear();
                        if !entry.wasm_approved && !self.dev_auto_trust_host_permissions {
                            self.dev_session_trust.remove(plugin_id);
                        }
                    }
                }
            } else {
                let entry = self
                    .dev_session_trust
                    .entry(plugin_id.to_owned())
                    .or_insert_with(|| DevSessionTrustEntry {
                        approved_permissions: BTreeSet::new(),
                        canonical_root: canonical_root.clone(),
                        wasm_approved: false,
                    });
                if entry.canonical_root != canonical_root {
                    entry.canonical_root = canonical_root;
                    entry.wasm_approved = false;
                }
                entry.approved_permissions = validated_set;
            }
            let _ = self.sync_policy_from_settings(settings);
            let descriptor = self.describe_registered_plugin(plugin_id)?;
            sink.record_log_lazy(
                LogLevel::Info,
                &LogSource::CoreSubsystem(LogSubsystem::Plugin),
                "plugin.host_permissions.approval",
                None,
                |fields| {
                    fields.insert("plugin_id".to_owned(), plugin_id.to_owned());
                    fields.insert("dev_session".to_owned(), "true".to_owned());
                    let permission_names: Vec<&str> = descriptor
                        .approved_host_permissions
                        .iter()
                        .copied()
                        .map(PluginPermission::as_str)
                        .collect();
                    fields.insert("permissions".to_owned(), permission_names.join(","));
                },
            );
            sink.emit(CoreEvent::PluginsChanged);
            return Ok(descriptor);
        }

        let previous_policy = self.registry.policy().clone();
        let _ = self
            .registry
            .set_host_permissions_approval(plugin_id, approved_permissions)?;
        if let Err(error) = self.persist_policy_to_settings(
            settings,
            PolicyPersistUpdate::HostPermissionsApproval { plugin_id },
            &BTreeSet::new(),
            now,
            sink,
        ) {
            self.rollback_failed_policy_persist(previous_policy, None, false, settings, None, sink);
            return Err(error);
        }
        let _ = self.sync_policy_from_settings(settings);
        let descriptor = self.describe_registered_plugin(plugin_id)?;
        sink.record_log_lazy(
            LogLevel::Info,
            &LogSource::CoreSubsystem(LogSubsystem::Plugin),
            "plugin.host_permissions.approval",
            None,
            |fields| {
                fields.insert("plugin_id".to_owned(), plugin_id.to_owned());
                let permission_names: Vec<&str> = descriptor
                    .approved_host_permissions
                    .iter()
                    .copied()
                    .map(PluginPermission::as_str)
                    .collect();
                fields.insert("permissions".to_owned(), permission_names.join(","));
            },
        );
        sink.emit(CoreEvent::PluginsChanged);
        Ok(descriptor)
    }

    /// Grants or revokes explicit WASM approval for an external plugin and persists to `settings.json`,
    /// or updates strictly in-memory `dev_session_trust` without writing `settings.json` when
    /// targeting a `dev_mode == true` plugin.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the plugin is missing or persistence fails.
    pub(crate) fn set_plugin_wasm_approval(
        &mut self,
        plugin_id: &str,
        approved: bool,
        settings: &mut SettingsService,
        open_vault: Option<&mut OpenVault>,
        now: NomUtcTimestamp,
        sink: &mut EventLogSink<'_>,
    ) -> Result<PluginDescriptor, CoreError> {
        if let Some(canonical_root) = self
            .registry
            .dev_plugin_root(plugin_id)
            .map(Path::to_path_buf)
        {
            let previous_rulesets = self.active_ruleset_signatures();
            let _ = self
                .registry
                .set_external_wasm_approval(plugin_id, approved)?;
            if approved {
                let entry = self
                    .dev_session_trust
                    .entry(plugin_id.to_owned())
                    .or_insert_with(|| DevSessionTrustEntry {
                        approved_permissions: BTreeSet::new(),
                        canonical_root: canonical_root.clone(),
                        wasm_approved: false,
                    });
                if entry.canonical_root != canonical_root {
                    entry.canonical_root = canonical_root;
                    entry.approved_permissions.clear();
                }
                entry.wasm_approved = true;
            } else if let Some(entry) = self.dev_session_trust.get_mut(plugin_id) {
                if entry.canonical_root == canonical_root {
                    entry.wasm_approved = false;
                    if entry.approved_permissions.is_empty()
                        && !self.dev_auto_trust_host_permissions
                    {
                        self.dev_session_trust.remove(plugin_id);
                    }
                }
            }
            let _ = self.sync_policy_from_settings(settings);
            let descriptor = self.describe_registered_plugin(plugin_id)?;
            if self.active_ruleset_signatures() != previous_rulesets {
                self.sync_active_rulesets(open_vault, sink);
            }
            record_plugin_policy_log(
                sink,
                "plugin.wasm.approval",
                Some(plugin_id),
                "approved",
                descriptor.wasm_approved,
            );
            sink.emit(CoreEvent::PluginsChanged);
            return Ok(descriptor);
        }

        let previously_active = if approved {
            BTreeSet::new()
        } else {
            self.active_plugin_ids()
        };
        let previous_rulesets = self.active_ruleset_signatures();
        let previous_policy = self.registry.policy().clone();
        let _ = self
            .registry
            .set_external_wasm_approval(plugin_id, approved)?;
        let pruned_ribbon_plugin_ids = if approved {
            BTreeSet::new()
        } else {
            self.newly_inactive_plugin_ids(&previously_active)
        };
        if let Err(error) = self.persist_policy_to_settings(
            settings,
            PolicyPersistUpdate::WasmApproval {
                approved,
                plugin_id,
            },
            &pruned_ribbon_plugin_ids,
            now,
            sink,
        ) {
            self.rollback_failed_policy_persist(
                previous_policy,
                Some(&previous_rulesets),
                false,
                settings,
                open_vault,
                sink,
            );
            return Err(error);
        }
        let _ = self.sync_policy_from_settings(settings);
        let descriptor = self.describe_registered_plugin(plugin_id)?;
        if self.active_ruleset_signatures() != previous_rulesets {
            self.sync_active_rulesets(open_vault, sink);
        }
        record_plugin_policy_log(
            sink,
            "plugin.wasm.approval",
            Some(plugin_id),
            "approved",
            descriptor.wasm_approved,
        );
        sink.emit(CoreEvent::PluginsChanged);
        Ok(descriptor)
    }

    /// Recompiles the active [`CompiledRegistry`] strictly from active plugins and refreshes an open index.
    pub(crate) fn sync_active_rulesets(
        &mut self,
        open_vault: Option<&mut OpenVault>,
        sink: &mut EventLogSink<'_>,
    ) {
        let previous = Arc::clone(&self.rulesets);
        let active_entries = match self.registry.read_active_plugin_rulesets() {
            Ok(entries) => entries,
            Err(error) => {
                record_ruleset_read_fallback_warning(sink, error.code(), error.public_message());
                match self.registry.read_active_core_plugin_rulesets() {
                    Ok(core_entries) => core_entries,
                    Err(core_error) => {
                        record_ruleset_compile_failure(
                            sink,
                            core_error.code(),
                            core_error.public_message(),
                        );
                        self.rulesets = Arc::new(CompiledRegistry::empty());
                        self.read_handle
                            .publish_rulesets(Arc::clone(&self.rulesets));
                        self.refresh_open_vault_index_if_rulesets_changed(
                            previous.as_ref(),
                            open_vault,
                            sink,
                        );
                        return;
                    }
                }
            }
        };

        match compile_active_ruleset_entries(&active_entries) {
            Ok(compiled) => {
                let count = active_entries.len();
                self.rulesets = Arc::new(compiled);
                if count > 0 {
                    sink.record_log_lazy(
                        LogLevel::Debug,
                        &LogSource::CoreSubsystem(LogSubsystem::Plugin),
                        "plugins.rulesets.compiled",
                        None,
                        |fields| {
                            fields.insert("count".to_owned(), count.to_string());
                        },
                    );
                }
            }
            Err((error_code, detail)) => {
                record_ruleset_compile_failure(sink, error_code, &detail);
                let core_only: Vec<ActivePluginRuleset> = active_entries
                    .into_iter()
                    .filter(|entry| entry.origin == PluginOrigin::Core)
                    .collect();
                self.rulesets = Arc::new(
                    compile_active_ruleset_entries(&core_only)
                        .unwrap_or_else(|_| CompiledRegistry::empty()),
                );
            }
        }
        self.read_handle
            .publish_rulesets(Arc::clone(&self.rulesets));
        self.refresh_open_vault_index_if_rulesets_changed(previous.as_ref(), open_vault, sink);
    }

    /// Synchronizes [`PluginTrustPolicy`] from effective `device` + `vault_local` `settings.json`
    /// policies for regular plugins and overlays strictly in-memory `dev_session_trust` for exact
    /// `(plugin_id, canonical_root)` matches on registered `dev_mode == true` plugins.
    pub(crate) fn sync_policy_from_settings(&mut self, settings: &SettingsService) -> bool {
        let document = settings.effective();
        let allow_external = document
            .get_global_bool("plugins", "allow_external")
            .unwrap_or(false);
        let wasm_enabled = document
            .get_global_bool("plugins", "wasm_enabled")
            .unwrap_or(true);
        let stored_policies = settings.read_effective_plugin_policies();
        let loaded_digests = self.loaded_package_digests();
        let dev_roots = self.registry.dev_plugin_roots();

        let mut disabled = Vec::new();
        let mut approved_external_wasm: BTreeSet<String> = BTreeSet::new();
        let mut approved_host_permissions: BTreeMap<String, BTreeSet<PluginPermission>> =
            BTreeMap::new();
        for (plugin_id, policy) in &stored_policies {
            if policy.enabled == Some(false) {
                disabled.push(plugin_id.clone());
            }
            // Dev-mode plugins use strictly in-memory session trust and never inherit persisted
            // hash-pinned WASM or host-permission approvals from config.nom.
            if dev_roots.contains_key(plugin_id) {
                continue;
            }
            if is_stored_wasm_approval_valid(policy, loaded_digests.get(plugin_id)) {
                approved_external_wasm.insert(plugin_id.clone());
            }
            if is_stored_host_permissions_approval_valid(policy, loaded_digests.get(plugin_id)) {
                let parsed: BTreeSet<PluginPermission> = policy
                    .approved_permissions
                    .iter()
                    .filter_map(|token| PluginPermission::from_str_name(token))
                    .filter(|permission| permission.is_host_privileged())
                    .collect();
                if !parsed.is_empty() {
                    approved_host_permissions.insert(plugin_id.clone(), parsed);
                }
            }
        }

        // Overlay strictly in-memory session trust for exact (plugin_id, canonical_root) dev roots.
        let mut dev_trusted_plugins: BTreeSet<String> = BTreeSet::new();
        for (plugin_id, canonical_root) in &dev_roots {
            let Some(trust_entry) = self.dev_session_trust.get(plugin_id) else {
                continue;
            };
            if trust_entry.canonical_root != *canonical_root {
                continue;
            }
            let mut has_active_grant = false;
            if trust_entry.wasm_approved {
                approved_external_wasm.insert(plugin_id.clone());
                has_active_grant = true;
            }
            let declared_approved: BTreeSet<PluginPermission> = trust_entry
                .approved_permissions
                .iter()
                .copied()
                .filter(|permission| {
                    permission.is_host_privileged()
                        && self
                            .registry
                            .plugin_declares_permission(plugin_id, *permission)
                })
                .collect();
            if !declared_approved.is_empty() {
                approved_host_permissions.insert(plugin_id.clone(), declared_approved);
                has_active_grant = true;
            }
            if has_active_grant {
                dev_trusted_plugins.insert(plugin_id.clone());
            }
        }

        let previous = self.registry.policy().clone();
        let policy = self.registry.policy_mut();
        policy.set_allow_external_plugins(allow_external);
        policy.set_global_wasm_enabled(wasm_enabled);
        policy.replace_disabled_plugins(disabled);
        policy.replace_approved_external_wasm(approved_external_wasm);
        policy.replace_approved_host_permissions(approved_host_permissions);
        policy.replace_dev_trusted_plugins(dev_trusted_plugins);
        *self.registry.policy() != previous
    }

    /// Synchronizes plugin policy from `settings` and returns `(policy_changed, newly_inactive_ids)`.
    pub(crate) fn sync_policy_from_settings_collecting_disabled(
        &mut self,
        settings: &SettingsService,
    ) -> (bool, BTreeSet<String>) {
        let before_active = self.active_plugin_ids();
        let changed = self.sync_policy_from_settings(settings);
        let newly_inactive = if changed {
            self.newly_inactive_plugin_ids(&before_active)
        } else {
            BTreeSet::new()
        };
        (changed, newly_inactive)
    }

    /// Resolves effective declarative sync rules for a validated relative vault file path.
    #[must_use]
    pub(crate) fn sync_rules_for(&self, normalized_path: &str) -> ResolvedSyncRules {
        self.registry.sync_rules_for(normalized_path)
    }

    /// Validates a raw `NOM 1.0.0` string read-only against the currently active rulesets.
    ///
    /// # Errors
    ///
    /// Returns [`NomBaseError`] when Layer 1 decoding fails.
    pub(crate) fn validate_nom_against_active_rulesets(
        &self,
        raw_nom: &str,
    ) -> Result<ValidationReport, NomBaseError> {
        Self::validate_nom_with_registry(raw_nom, &self.rulesets)
    }

    /// Collects all currently active plugin identifiers before a policy mutation.
    fn active_plugin_ids(&self) -> BTreeSet<String> {
        self.registry
            .list_plugins()
            .into_iter()
            .filter(|descriptor| descriptor.active)
            .map(|descriptor| descriptor.id)
            .collect()
    }

    /// Captures active plugin ruleset descriptors to detect whether a policy toggle affects active rulesets.
    fn active_ruleset_signatures(&self) -> Vec<ActiveRulesetSignature> {
        self.registry
            .list_plugins()
            .into_iter()
            .filter(|descriptor| descriptor.active && !descriptor.rulesets.is_empty())
            .map(|descriptor| ActiveRulesetSignature {
                package_sha256: descriptor.package_sha256,
                plugin_id: descriptor.id,
                rulesets: descriptor.rulesets,
            })
            .collect()
    }

    /// Builds the post-sync effective [`PluginDescriptor`] for a registered plugin.
    fn describe_registered_plugin(&self, plugin_id: &str) -> Result<PluginDescriptor, CoreError> {
        self.registry
            .list_plugins()
            .into_iter()
            .find(|descriptor| descriptor.id == plugin_id)
            .ok_or(CoreError::Plugin(PluginError::PluginNotFound))
    }

    /// Collects SHA-256 package digests of all currently loaded plugins keyed by plugin ID.
    fn loaded_package_digests(&self) -> BTreeMap<String, String> {
        self.registry
            .list_plugins()
            .into_iter()
            .filter_map(|descriptor| {
                descriptor
                    .package_sha256
                    .map(|digest| (descriptor.id, digest))
            })
            .collect()
    }

    /// Computes plugin IDs that transitioned from active to inactive after a policy update.
    fn newly_inactive_plugin_ids(&self, previously_active: &BTreeSet<String>) -> BTreeSet<String> {
        let still_active = self.active_plugin_ids();
        previously_active
            .difference(&still_active)
            .cloned()
            .collect()
    }

    /// Persists a single targeted plugin policy change into `device` `settings.json` without
    /// copying `vault_local` overrides or erasing unrelated `device` entries, revoking any
    /// conflicting `vault_local` grant when the user tightens policy and pruning disabled
    /// plugins from `app.ribbon_order`.
    fn persist_policy_to_settings(
        &self,
        settings: &mut SettingsService,
        update: PolicyPersistUpdate<'_>,
        prune_ribbon_plugin_ids: &BTreeSet<String>,
        now: NomUtcTimestamp,
        sink: &mut EventLogSink<'_>,
    ) -> Result<(), CoreError> {
        let device_document = settings.device_document_snapshot();
        let mut allow_external = device_document
            .get_global_bool("plugins", "allow_external")
            .unwrap_or(false);
        let mut wasm_enabled = device_document
            .get_global_bool("plugins", "wasm_enabled")
            .unwrap_or(true);
        let approved_host_map = self.registry.policy().approved_host_permissions_map();
        let vault_local_revocation = match update {
            PolicyPersistUpdate::AllowExternal(value) => {
                allow_external = value;
                (!value).then_some(VaultLocalPluginPolicyRevocation::AllowExternal)
            }
            PolicyPersistUpdate::GlobalWasmEnabled(value) => {
                wasm_enabled = value;
                None
            }
            PolicyPersistUpdate::HostPermissionsApproval { plugin_id } => {
                Some(VaultLocalPluginPolicyRevocation::HostPermissions { plugin_id })
            }
            PolicyPersistUpdate::PluginEnabled { enabled, plugin_id } => {
                (!enabled).then_some(VaultLocalPluginPolicyRevocation::PluginEnabled { plugin_id })
            }
            PolicyPersistUpdate::WasmApproval { plugin_id, .. } => {
                Some(VaultLocalPluginPolicyRevocation::WasmApproval { plugin_id })
            }
        };

        let existing_policies = settings.read_stored_plugin_policies();
        let loaded_digests = self.loaded_package_digests();
        let next_policies = build_stored_plugin_policies(
            approved_host_map,
            &existing_policies,
            &loaded_digests,
            update,
        );
        let ribbon_pruned = settings.set_plugin_policies_quiet(
            allow_external,
            wasm_enabled,
            &next_policies,
            vault_local_revocation,
            prune_ribbon_plugin_ids,
            now,
        )?;
        sink.emit(CoreEvent::SettingsChanged {
            bucket: SettingsBucket::Device,
            keys: vec![
                "allow_external".to_owned(),
                "policies".to_owned(),
                "wasm_enabled".to_owned(),
            ],
            scope: SettingsScope::Global("plugins".to_owned()),
        });
        if ribbon_pruned {
            sink.emit(CoreEvent::SettingsChanged {
                bucket: SettingsBucket::Device,
                keys: vec!["ribbon_order".to_owned()],
                scope: SettingsScope::Global("app".to_owned()),
            });
        }
        Ok(())
    }

    /// Populates strictly in-memory `dev_session_trust` host-permission approvals for every loaded
    /// `dev_mode == true` plugin whose `(plugin_id, canonical_root)` is not yet recorded in the
    /// session table (preserving any explicit in-session revocations).
    fn populate_auto_trust_for_loaded_dev_plugins(&mut self) {
        let dev_roots = self.registry.dev_plugin_roots();
        for descriptor in self.registry.list_plugins() {
            if !descriptor.dev_mode {
                continue;
            }
            let Some(canonical_root) = dev_roots.get(&descriptor.id) else {
                continue;
            };
            let declared_host: BTreeSet<PluginPermission> = descriptor
                .host_permissions_declared
                .into_iter()
                .filter(|permission| permission.is_host_privileged())
                .collect();
            if declared_host.is_empty() {
                continue;
            }
            if self
                .dev_session_trust
                .get(&descriptor.id)
                .is_some_and(|existing| existing.canonical_root == *canonical_root)
            {
                continue;
            }
            self.dev_session_trust.insert(
                descriptor.id,
                DevSessionTrustEntry {
                    approved_permissions: declared_host,
                    canonical_root: canonical_root.clone(),
                    wasm_approved: false,
                },
            );
        }
    }

    /// Re-indexes an open vault in place when active rulesets changed without clobbering
    /// active off-lock `Rebuilding` sessions or overwriting `Degraded` root-cause diagnostics.
    fn refresh_open_vault_index_if_rulesets_changed(
        &self,
        previous: &CompiledRegistry,
        open_vault: Option<&mut OpenVault>,
        sink: &mut EventLogSink<'_>,
    ) {
        if *previous == *self.rulesets {
            return;
        }
        let Some(vault) = open_vault else {
            return;
        };
        let (files, index, _history) = vault.parts_mut();
        match index.health_status() {
            IndexHealthStatus::Degraded => return,
            IndexHealthStatus::Rebuilding => {
                if let Some(health) = index.mark_full_rebuild_required_during_rebuild() {
                    sink.emit(CoreEvent::IndexHealthChanged { health });
                }
                return;
            }
            IndexHealthStatus::Current | IndexHealthStatus::Dirty => {}
        }
        match index.rebuild_from_vault_directory(files.root_directory(), self.rulesets.as_ref()) {
            Ok((stats, health_change)) => {
                sink.record_log_lazy(
                    LogLevel::Info,
                    &LogSource::CoreSubsystem(LogSubsystem::Index),
                    "index.ruleset_rebuilt",
                    None,
                    |fields| {
                        fields.insert("entities".to_owned(), stats.entity_count.to_string());
                        fields.insert("blocks".to_owned(), stats.block_count.to_string());
                    },
                );
                if let Some(health) = health_change {
                    sink.emit(CoreEvent::IndexHealthChanged { health });
                }
            }
            Err(error) => {
                let transition = index.mark_degraded(sanitize_index_error(&error));
                sink.record_log_lazy(
                    LogLevel::Error,
                    &LogSource::CoreSubsystem(LogSubsystem::Index),
                    "index.ruleset_refresh_failed",
                    Some(error.public_message()),
                    |fields| {
                        fields.insert("error_code".to_owned(), error.code().to_owned());
                    },
                );
                if let Some(health) = transition {
                    sink.emit(CoreEvent::IndexHealthChanged { health });
                }
            }
        }
    }

    /// Restores the pre-mutation policy after a failed `settings.json` write and resynchronizes
    /// rulesets + [`CoreEvent::PluginsChanged`] if a committed `vault_local` revocation altered
    /// effective plugin trust policy before device persistence failed.
    fn rollback_failed_policy_persist(
        &mut self,
        previous_policy: PluginTrustPolicy,
        previous_rulesets: Option<&[ActiveRulesetSignature]>,
        always_resync_rulesets: bool,
        settings: &SettingsService,
        open_vault: Option<&mut OpenVault>,
        sink: &mut EventLogSink<'_>,
    ) {
        *self.registry.policy_mut() = previous_policy;
        let policy_changed = self.sync_policy_from_settings(settings);
        let should_resync = policy_changed
            && (always_resync_rulesets
                || previous_rulesets
                    .is_some_and(|previous| self.active_ruleset_signatures() != previous));
        sink.record_log_lazy(
            LogLevel::Warn,
            &LogSource::CoreSubsystem(LogSubsystem::Plugin),
            "plugin.policy.rollback",
            None,
            |fields| {
                fields.insert("policy_changed".to_owned(), policy_changed.to_string());
                fields.insert("resynced_rulesets".to_owned(), should_resync.to_string());
            },
        );
        if !policy_changed {
            return;
        }
        if should_resync {
            self.sync_active_rulesets(open_vault, sink);
        }
        sink.emit(CoreEvent::SettingsChanged {
            bucket: SettingsBucket::VaultLocal,
            keys: vec![
                "allow_external".to_owned(),
                "policies".to_owned(),
                "wasm_enabled".to_owned(),
            ],
            scope: SettingsScope::Global("plugins".to_owned()),
        });
        sink.emit(CoreEvent::PluginsChanged);
    }
}

/// Records Core plugin verification summary and rejection diagnostics with zero allocs when disabled.
fn record_core_verification_logs(sink: &mut EventLogSink<'_>, report: &CorePluginLoadReport) {
    let source = LogSource::CoreSubsystem(LogSubsystem::Plugin);
    let mut recorded_any = false;
    {
        let logger = sink.logger_mut();
        if logger.should_record(LogLevel::Info, &source) {
            let mut loaded_fields = BTreeMap::new();
            loaded_fields.insert("count".to_owned(), report.loaded_ids.len().to_string());
            loaded_fields.insert("plugins".to_owned(), report.loaded_ids.join(","));
            recorded_any |= logger.record(
                LogLevel::Info,
                &source,
                "plugins.core.verified",
                &loaded_fields,
                None,
            );
        }
        if logger.should_record(LogLevel::Error, &source) {
            for rejected in &report.rejected {
                let mut rejected_fields = BTreeMap::new();
                rejected_fields.insert("plugin_id".to_owned(), rejected.plugin_id.clone());
                rejected_fields.insert("reason".to_owned(), rejected.reason_code.to_owned());
                recorded_any |= logger.record(
                    LogLevel::Error,
                    &source,
                    "plugins.core.rejected",
                    &rejected_fields,
                    Some(&rejected.detail),
                );
            }
        }
    }
    sink.emit_log_update_if_recorded(recorded_any);
}

/// Records per-candidate external plugin errors (`LogLevel::Error`) and superseded older-version
/// skips (`LogLevel::Debug`) with zero allocations when diagnostic logging filters them out.
fn record_external_plugin_load_report(
    sink: &mut EventLogSink<'_>,
    report: &ExternalPluginLoadReport,
) {
    let source = LogSource::CoreSubsystem(LogSubsystem::Plugin);
    let mut recorded_any = false;
    {
        let logger = sink.logger_mut();
        if logger.should_record(LogLevel::Error, &source) {
            for skipped in &report.skipped {
                let mut fields = BTreeMap::new();
                fields.insert("candidate".to_owned(), skipped.candidate_name.clone());
                fields.insert("error_code".to_owned(), skipped.error_code.to_owned());
                if let Some(plugin_id) = &skipped.plugin_id {
                    fields.insert("plugin_id".to_owned(), plugin_id.clone());
                }
                if let Some(version) = &skipped.version {
                    fields.insert("version".to_owned(), version.clone());
                }
                recorded_any |= logger.record(
                    LogLevel::Error,
                    &source,
                    "plugins.external.candidate_failed",
                    &fields,
                    Some(&skipped.reason),
                );
            }
        }
        if logger.should_record(LogLevel::Debug, &source) {
            let mut message = String::new();
            for ignored in &report.ignored_older_versions {
                let mut fields = BTreeMap::new();
                fields.insert("active_version".to_owned(), ignored.active_version.clone());
                fields.insert("candidate".to_owned(), ignored.candidate_name.clone());
                fields.insert("plugin_id".to_owned(), ignored.plugin_id.clone());
                fields.insert("version".to_owned(), ignored.version.clone());
                if let Some(code) = ignored.superseded_error_code {
                    fields.insert("superseded_error_code".to_owned(), code.to_owned());
                }
                message.clear();
                let _ = write!(
                    &mut message,
                    "Ignored older external plugin package '{}' ({} {}) because newer version {} is active.",
                    ignored.candidate_name, ignored.plugin_id, ignored.version, ignored.active_version
                );
                recorded_any |= logger.record(
                    LogLevel::Debug,
                    &source,
                    "plugins.external.version_ignored",
                    &fields,
                    Some(&message),
                );
            }
        }
    }
    sink.emit_log_update_if_recorded(recorded_any);
}

/// Records a fatal plugin lifecycle error at `LogLevel::Error` with its full display detail.
fn record_plugin_lifecycle_error(sink: &mut EventLogSink<'_>, event: &str, error: &PluginError) {
    let detail = error.to_string();
    sink.record_log_lazy(
        LogLevel::Error,
        &LogSource::CoreSubsystem(LogSubsystem::Plugin),
        event,
        Some(&detail),
        |fields| {
            fields.insert("error_code".to_owned(), error.code().to_owned());
        },
    );
}

/// Records a structured diagnostic entry for a plugin policy or enablement change.
fn record_plugin_policy_log(
    sink: &mut EventLogSink<'_>,
    event: &str,
    plugin_id: Option<&str>,
    field_key: &str,
    value: bool,
) {
    sink.record_log_lazy(
        LogLevel::Info,
        &LogSource::CoreSubsystem(LogSubsystem::Plugin),
        event,
        None,
        |fields| {
            if let Some(id) = plugin_id {
                fields.insert("plugin_id".to_owned(), id.to_owned());
            }
            fields.insert(field_key.to_owned(), value.to_string());
        },
    );
}

/// Records a structured diagnostic error when active plugin ruleset compilation fails.
fn record_ruleset_compile_failure(sink: &mut EventLogSink<'_>, error_code: &str, detail: &str) {
    sink.record_log_lazy(
        LogLevel::Error,
        &LogSource::CoreSubsystem(LogSubsystem::Plugin),
        "plugins.rulesets.compile_failed",
        Some(detail),
        |fields| {
            fields.insert("error_code".to_owned(), error_code.to_owned());
        },
    );
}

/// Records a sanitized warning when reading active plugin rulesets fails and falls back to Core rulesets.
fn record_ruleset_read_fallback_warning(
    sink: &mut EventLogSink<'_>,
    error_code: &str,
    detail: &str,
) {
    sink.record_log_lazy(
        LogLevel::Warn,
        &LogSource::CoreSubsystem(LogSubsystem::Plugin),
        "plugins.rulesets.read_failed_fallback",
        Some(detail),
        |fields| {
            fields.insert("error_code".to_owned(), error_code.to_owned());
        },
    );
}
