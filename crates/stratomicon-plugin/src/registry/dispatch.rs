// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Plugin lifecycle evaluation, descriptor projection, handler dispatch resolution,
//! declarative sync rules, and sandboxed WebAssembly invocation helpers.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use serde_json::Value as JsonValue;
use stratomicon_library::constant_time_eq_bytes;

use crate::error::PluginError;
use crate::manifest::types::{
    BlockHandlerSpec, EntityHandlerSpec, FileHandlerSpec, LinkHandlerSpec, LinkTargetKind,
    PluginOrigin, PluginPermission, ThumbnailProviderSpec,
};
use crate::registry::types::{
    load_wasm_bytes_for_plan, PluginDescriptor, PreparedWasmInvocation, RegisteredPlugin,
    MAX_REGISTERED_PLUGINS,
};
use crate::routing::file::{self, FileHandlerCandidate, HandlerMatchRef, ResolvedFileHandler};
use crate::routing::link::{self, LinkHandlerCandidate, LinkHandlerMatchRef, ResolvedLinkHandler};
use crate::routing::nom::{
    self, BlockHandlerMatchRef, EntityHandlerMatchRef, ResolvedBlockHandler, ResolvedEntityHandler,
};
use crate::routing::thumbnail::{self, ResolvedThumbnailProvider, ThumbnailProviderMatchRef};
use crate::security::{
    self, PluginLifecycleInput, PluginLifecycleState, PluginLoadMode, PluginStatus,
    PluginTrustPolicy, WasmAccessState, WasmSandboxLimits,
};
use crate::sync_contract::{ResolvedSyncRules, SyncDecision, SyncHookContext, SyncRuleSpec};
use crate::wasm_runtime::{WasmEngine, WasmFileInput, WasmModuleCacheKey, WasmPluginInfo};

/// Returns a sorted deduplicated list of normalized non-`.nom` extensions declared by active plugins.
#[must_use]
pub(crate) fn active_file_handler_extensions(
    plugins: &BTreeMap<String, RegisteredPlugin>,
    policy: &PluginTrustPolicy,
) -> Vec<String> {
    let active_ids = evaluate_effective_active_set(plugins, policy);
    let mut extensions = BTreeSet::new();
    for entry in plugins.values() {
        if active_ids.contains(entry.manifest.id.as_str()) {
            file::collect_plugin_handler_extensions(
                &entry.manifest.file_handlers,
                file::normalize_handled_extension,
                &mut extensions,
            );
        }
    }
    extensions.into_iter().collect()
}

/// Builds a dependency-aware [`PluginDescriptor`] for one registered plugin without probing the filesystem.
#[must_use]
pub(crate) fn describe_plugin(
    plugins: &BTreeMap<String, RegisteredPlugin>,
    policy: &PluginTrustPolicy,
    entry: &RegisteredPlugin,
) -> PluginDescriptor {
    let active_ids = evaluate_effective_active_set(plugins, policy);
    describe_plugin_with_active_set(policy, entry, &active_ids)
}

/// Builds a [`PluginDescriptor`] for `entry` against a precomputed set of effectively active plugin IDs.
#[must_use]
pub(crate) fn describe_plugin_with_active_set(
    policy: &PluginTrustPolicy,
    entry: &RegisteredPlugin,
    active_ids: &BTreeSet<&str>,
) -> PluginDescriptor {
    let profile = security::classify_trust_profile(&entry.manifest, entry.origin);
    let lifecycle = evaluate_plugin_lifecycle(policy, entry);
    let effective_is_active = active_ids.contains(entry.manifest.id.as_str());
    let missing_dependencies: Vec<String> = entry
        .manifest
        .requires
        .iter()
        .filter(|dependency| !active_ids.contains(dependency.as_str()))
        .cloned()
        .collect();
    let (active, status) = if lifecycle.active && !effective_is_active {
        (false, PluginStatus::DisabledByDependency)
    } else {
        (lifecycle.active && effective_is_active, lifecycle.status)
    };
    let wasm_commands = entry
        .manifest
        .wasm
        .as_ref()
        .map_or_else(Vec::new, |wasm| wasm.commands.clone());
    let host_permissions_declared = entry.manifest.host_privileged_permissions();
    let approved_host_permissions = if entry.origin == PluginOrigin::Core {
        host_permissions_declared.clone()
    } else {
        host_permissions_declared
            .iter()
            .copied()
            .filter(|permission| {
                policy.is_host_permission_approved(&entry.manifest.id, *permission)
            })
            .collect()
    };

    PluginDescriptor {
        active,
        approved_host_permissions,
        block_handlers: entry.manifest.block_handlers.clone(),
        code_auditability: profile.code_auditability,
        config_sections: entry.manifest.config_sections.clone(),
        declarative_view_diagnostics: entry.declarative_view_diagnostics.clone(),
        declarative_views: entry.declarative_views.clone(),
        description: entry.manifest.description.clone(),
        dev_mode: entry.dev_mode,
        dev_trust_active: entry.dev_mode && policy.is_dev_trust_active(&entry.manifest.id),
        enabled: lifecycle.enabled,
        entity_handlers: entry.manifest.entity_handlers.clone(),
        execution_model: profile.execution_model,
        file_handlers: entry.manifest.file_handlers.clone(),
        global_read_domains: entry.manifest.global_read_domains.clone(),
        global_write_domains: entry.manifest.global_write_domains.clone(),
        host_permissions_declared,
        id: entry.manifest.id.clone(),
        isolation_level: profile.isolation_level,
        link_handlers: entry.manifest.link_handlers.clone(),
        missing_dependencies,
        name: entry.manifest.name.clone(),
        origin: entry.origin,
        package_format: entry.package_source.format(),
        package_sha256: entry.package_sha256.clone(),
        permissions: entry.manifest.permissions.clone(),
        required: entry.manifest.required,
        requires: entry.manifest.requires.clone(),
        risk_category: profile.risk_category.to_owned(),
        risk_label: profile.risk_label.to_owned(),
        risk_level: profile.risk_level,
        rulesets: entry.manifest.rulesets.clone(),
        status,
        sync: entry.manifest.sync,
        thumbnail_providers: entry.manifest.thumbnail_providers.clone(),
        trust_requirement: profile.trust_requirement,
        ui: entry.manifest.ui.clone(),
        ui_slots: entry.manifest.ui_slots.clone(),
        vault_seeds: entry.manifest.vault_seeds.clone(),
        version: entry.manifest.version.clone(),
        views: entry.manifest.views.clone(),
        wasm_approved: entry.manifest.wasm.is_some()
            && (entry.origin == PluginOrigin::Core
                || policy.is_external_wasm_approved(&entry.manifest.id)),
        wasm_artifact_available: entry.wasm_artifact_available,
        wasm_commands,
        wasm_declared: entry.manifest.wasm.is_some(),
        wasm_enabled: active && lifecycle.wasm_access.is_executable(),
        wasm_mode: entry.manifest.wasm_mode(),
    }
}

/// Computes the cycle-safe least fixed-point set of plugin IDs that are effectively active once
/// local trust policy and all transitive `requires` dependencies are satisfied.
#[must_use]
pub(crate) fn evaluate_effective_active_set<'a>(
    plugins: &'a BTreeMap<String, RegisteredPlugin>,
    policy: &PluginTrustPolicy,
) -> BTreeSet<&'a str> {
    let mut local_active: BTreeSet<&'a str> = BTreeSet::new();
    let mut effective_active: BTreeSet<&'a str> = BTreeSet::new();

    for (plugin_id, entry) in plugins {
        if evaluate_plugin_lifecycle(policy, entry).active {
            let id = plugin_id.as_str();
            if entry.manifest.requires.is_empty() {
                effective_active.insert(id);
            } else {
                local_active.insert(id);
            }
        }
    }

    if local_active.is_empty() {
        return effective_active;
    }

    let mut changed = true;
    while changed {
        changed = false;
        for (plugin_id, entry) in plugins {
            let id = plugin_id.as_str();
            if !local_active.contains(id) || effective_active.contains(id) {
                continue;
            }
            if entry
                .manifest
                .requires
                .iter()
                .all(|dependency| effective_active.contains(dependency.as_str()))
            {
                effective_active.insert(id);
                changed = true;
            }
        }
    }
    effective_active
}

/// Returns the sorted declared host permissions granted to `entry` (always all declared host
/// permissions for verified Core plugins; intersection with policy approvals for External plugins).
#[must_use]
pub(crate) fn effective_approved_host_permissions(
    policy: &PluginTrustPolicy,
    entry: &RegisteredPlugin,
) -> Vec<PluginPermission> {
    if entry.origin == PluginOrigin::Core {
        return entry.manifest.host_privileged_permissions();
    }
    entry
        .manifest
        .host_privileged_permissions()
        .into_iter()
        .filter(|permission| policy.is_host_permission_approved(&entry.manifest.id, *permission))
        .collect()
}

/// Evaluates full runtime lifecycle state for `entry` against the active trust policy.
#[must_use]
pub(crate) fn evaluate_plugin_lifecycle(
    policy: &PluginTrustPolicy,
    entry: &RegisteredPlugin,
) -> PluginLifecycleState {
    policy.evaluate_lifecycle_for_mode(PluginLifecycleInput {
        has_wasm_permission: entry.manifest.has_permission(PluginPermission::WasmExecute),
        load_mode: if entry.dev_mode {
            PluginLoadMode::Dev
        } else {
            PluginLoadMode::Standard
        },
        origin: entry.origin,
        plugin_id: &entry.manifest.id,
        required: entry.manifest.required,
        wasm_artifact_available: entry.wasm_artifact_available,
        wasm_mode: entry.manifest.wasm_mode(),
    })
}

/// Returns true when at least one currently active plugin handles normalized `extension`.
#[must_use]
pub(crate) fn has_active_file_handler_for_extension(
    plugins: &BTreeMap<String, RegisteredPlugin>,
    policy: &PluginTrustPolicy,
    extension: &str,
) -> bool {
    let Some(normalized) = file::normalize_handled_extension(extension) else {
        return false;
    };
    for entry in plugins.values() {
        if file::find_best_handler(&entry.manifest.file_handlers, Some(&normalized), None).is_some()
            && is_entry_active(plugins, policy, entry)
        {
            return true;
        }
    }
    false
}

/// Queries `stratomicon_plugin_info` from an active registered plugin's sandboxed WASM module.
pub(crate) fn inspect_wasm_plugin_info(
    plugins: &BTreeMap<String, RegisteredPlugin>,
    policy: &PluginTrustPolicy,
    engine: &dyn WasmEngine,
    plugin_id: &str,
) -> Result<WasmPluginInfo, PluginError> {
    let entry = require_active_plugin(plugins, policy, plugin_id)?;
    let (cache_key, wasm_path) = require_executable_wasm_target(policy, entry)?;
    let limits = policy.sandbox_limits();
    let mut loader = || {
        load_wasm_bytes_for_plan(
            entry.inline_wasm_bytes.as_deref(),
            &entry.package_source,
            &wasm_path,
            entry.origin,
            entry.verified_wasm_sha256,
            limits.max_module_bytes,
        )
    };
    engine.plugin_info(&cache_key, &mut loader, limits)
}

/// Executes a declared WASM command on `plugin_id` under active trust policy and sandbox limits.
pub(crate) fn invoke_command(
    plugins: &BTreeMap<String, RegisteredPlugin>,
    policy: &PluginTrustPolicy,
    engine: &Arc<dyn WasmEngine>,
    plugin_id: &str,
    command: &str,
    payload: &JsonValue,
    file_input: &WasmFileInput,
) -> Result<JsonValue, PluginError> {
    let prepared = prepare_command(plugins, policy, engine, plugin_id, command)?;
    prepared.execute(payload, file_input)
}

/// Validates policy, permissions, and command membership and builds an off-lock [`PreparedWasmInvocation`].
pub(crate) fn prepare_command(
    plugins: &BTreeMap<String, RegisteredPlugin>,
    policy: &PluginTrustPolicy,
    engine: &Arc<dyn WasmEngine>,
    plugin_id: &str,
    command: &str,
) -> Result<PreparedWasmInvocation, PluginError> {
    prepare_command_with_limits(
        plugins,
        policy,
        engine,
        plugin_id,
        command,
        *policy.sandbox_limits(),
    )
}

/// Validates policy, permissions, and command membership and builds an off-lock
/// [`PreparedWasmInvocation`] constrained by thumbnail sandbox bounds.
pub(crate) fn prepare_thumbnail_provider_command(
    plugins: &BTreeMap<String, RegisteredPlugin>,
    policy: &PluginTrustPolicy,
    engine: &Arc<dyn WasmEngine>,
    plugin_id: &str,
    command: &str,
) -> Result<PreparedWasmInvocation, PluginError> {
    prepare_command_with_limits(
        plugins,
        policy,
        engine,
        plugin_id,
        command,
        WasmSandboxLimits::for_thumbnail(),
    )
}

/// Shared off-lock WASM command preparation helper applying caller-selected [`WasmSandboxLimits`].
fn prepare_command_with_limits(
    plugins: &BTreeMap<String, RegisteredPlugin>,
    policy: &PluginTrustPolicy,
    engine: &Arc<dyn WasmEngine>,
    plugin_id: &str,
    command: &str,
    limits: WasmSandboxLimits,
) -> Result<PreparedWasmInvocation, PluginError> {
    let entry = require_active_plugin(plugins, policy, plugin_id)?;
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

    let (cache_key, wasm_path) = require_executable_wasm_target(policy, entry)?;
    Ok(PreparedWasmInvocation {
        cache_key,
        command: command.to_owned(),
        engine: Arc::clone(engine),
        inline_wasm_bytes: entry.inline_wasm_bytes.as_ref().map(Arc::clone),
        limits,
        origin: entry.origin,
        package_sha256: entry.package_sha256.clone(),
        package_source: entry.package_source.clone(),
        plugin_id: entry.manifest.id.clone(),
        verified_wasm_sha256: entry.verified_wasm_sha256,
        wasm_path,
    })
}

/// Executes a declared programmatic sync hook on `plugin_id` under active trust policy and sandbox limits.
pub(crate) fn invoke_sync_hook(
    plugins: &BTreeMap<String, RegisteredPlugin>,
    policy: &PluginTrustPolicy,
    engine: &dyn WasmEngine,
    plugin_id: &str,
    context: &SyncHookContext,
) -> Result<SyncDecision, PluginError> {
    let entry = require_active_plugin(plugins, policy, plugin_id)?;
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

    let (cache_key, wasm_path) = require_executable_wasm_target(policy, entry)?;
    let limits = policy.sandbox_limits();
    let mut loader = || {
        load_wasm_bytes_for_plan(
            entry.inline_wasm_bytes.as_deref(),
            &entry.package_source,
            &wasm_path,
            entry.origin,
            entry.verified_wasm_sha256,
            limits.max_module_bytes,
        )
    };
    engine.invoke_sync_hook(&cache_key, &mut loader, context, limits)
}

/// Returns true when `entry` is effectively active under trust policy and all declared dependencies
/// using a zero-allocation, cycle-safe depth-first traversal equivalent to the least fixed point.
#[must_use]
pub(crate) fn is_entry_active(
    plugins: &BTreeMap<String, RegisteredPlugin>,
    policy: &PluginTrustPolicy,
    entry: &RegisteredPlugin,
) -> bool {
    let mut visiting = [""; MAX_REGISTERED_PLUGINS];
    let mut verified = [""; MAX_REGISTERED_PLUGINS];
    let mut verified_len: usize = 0;
    is_entry_active_dfs(
        plugins,
        policy,
        entry,
        &mut visiting,
        0,
        &mut verified,
        &mut verified_len,
    )
}

/// Returns deterministic dependency-aware descriptors for all registered plugins.
#[must_use]
pub(crate) fn list_plugins(
    plugins: &BTreeMap<String, RegisteredPlugin>,
    policy: &PluginTrustPolicy,
) -> Vec<PluginDescriptor> {
    let active_ids = evaluate_effective_active_set(plugins, policy);
    plugins
        .values()
        .map(|entry| describe_plugin_with_active_set(policy, entry, &active_ids))
        .collect()
}

/// Returns all currently active plugins declaring a file handler for `extension`, sorted in
/// deterministic precedence order.
#[must_use]
pub(crate) fn matching_file_handlers_for_extension(
    plugins: &BTreeMap<String, RegisteredPlugin>,
    policy: &PluginTrustPolicy,
    extension: &str,
) -> Vec<FileHandlerCandidate> {
    let Some(normalized) = file::normalize_handled_extension(extension) else {
        return Vec::new();
    };
    let mut matches = Vec::new();
    for entry in plugins.values() {
        if let Some(handler) =
            file::find_best_handler(&entry.manifest.file_handlers, Some(&normalized), None)
        {
            if is_entry_active(plugins, policy, entry) {
                matches.push(FileHandlerCandidate {
                    handler: handler.clone(),
                    origin: entry.origin,
                    plugin_id: entry.manifest.id.clone(),
                    plugin_name: entry.manifest.name.clone(),
                });
            }
        }
    }
    matches.sort_unstable_by(file::compare_candidate_precedence);
    matches
}

/// Returns all currently active plugins declaring a link handler for `target`, sorted in
/// deterministic precedence order.
#[must_use]
pub(crate) fn matching_link_handlers_for_target(
    plugins: &BTreeMap<String, RegisteredPlugin>,
    policy: &PluginTrustPolicy,
    target: LinkTargetKind,
) -> Vec<LinkHandlerCandidate> {
    let mut matches = Vec::new();
    for entry in plugins.values() {
        if let Some(handler) = link::find_best_link_handler(&entry.manifest.link_handlers, target) {
            if is_entry_active(plugins, policy, entry) {
                matches.push(LinkHandlerCandidate {
                    handler: handler.clone(),
                    origin: entry.origin,
                    plugin_id: entry.manifest.id.clone(),
                    plugin_name: entry.manifest.name.clone(),
                });
            }
        }
    }
    matches.sort_unstable_by(link::compare_candidate_precedence);
    matches
}

/// Looks up `plugin_id` and rejects missing or currently inactive plugins.
pub(crate) fn require_active_plugin<'a>(
    plugins: &'a BTreeMap<String, RegisteredPlugin>,
    policy: &PluginTrustPolicy,
    plugin_id: &str,
) -> Result<&'a RegisteredPlugin, PluginError> {
    let entry = plugins.get(plugin_id).ok_or(PluginError::PluginNotFound)?;
    if !is_entry_active(plugins, policy, entry) {
        return Err(PluginError::PluginDisabled);
    }
    Ok(entry)
}

/// Verifies that `plugin_id` is active, declares `permission`, and holds host approval when required.
/// Verified Core plugins hold all declared permissions automatically without revocable approval gates.
pub(crate) fn require_host_permission(
    plugins: &BTreeMap<String, RegisteredPlugin>,
    policy: &PluginTrustPolicy,
    plugin_id: &str,
    permission: PluginPermission,
) -> Result<(), PluginError> {
    let entry = require_active_plugin(plugins, policy, plugin_id)?;
    if !entry.manifest.has_permission(permission) {
        return Err(PluginError::PermissionDenied {
            permission: permission.as_str(),
        });
    }
    if entry.origin != PluginOrigin::Core
        && permission.is_host_privileged()
        && !policy.is_host_permission_approved(plugin_id, permission)
    {
        return Err(PluginError::HostPermissionApprovalRequired {
            permission: permission.as_str(),
        });
    }
    Ok(())
}

/// Verifies that `plugin_id` is registered, active, and declares `permission`.
pub(crate) fn require_permission(
    plugins: &BTreeMap<String, RegisteredPlugin>,
    policy: &PluginTrustPolicy,
    plugin_id: &str,
    permission: PluginPermission,
) -> Result<(), PluginError> {
    let entry = require_active_plugin(plugins, policy, plugin_id)?;
    if entry.manifest.has_permission(permission) {
        Ok(())
    } else {
        Err(PluginError::PermissionDenied {
            permission: permission.as_str(),
        })
    }
}

/// Resolves the highest-precedence active `block_handler` for `(<entity_directive>, <block_directive>)`.
#[must_use]
pub(crate) fn resolve_block_handler(
    plugins: &BTreeMap<String, RegisteredPlugin>,
    policy: &PluginTrustPolicy,
    entity_directive: &str,
    block_directive: &str,
) -> Option<ResolvedBlockHandler> {
    let mut best: Option<(&RegisteredPlugin, &BlockHandlerSpec, bool)> = None;
    for entry in plugins.values() {
        if entry.manifest.ui.is_none() || entry.manifest.block_handlers.is_empty() {
            continue;
        }
        if let Some((handler, explicit_match)) = nom::find_best_block_handler(
            &entry.manifest.block_handlers,
            entity_directive,
            block_directive,
        ) {
            if is_entry_active(plugins, policy, entry) {
                best = Some(select_higher_block_handler(
                    best,
                    (entry, handler, explicit_match),
                ));
            }
        }
    }
    let (winner, handler, explicit_match) = best?;
    nom::build_resolved_block_handler(&winner.manifest, winner.origin, handler, explicit_match)
}

/// Resolves the highest-precedence active `entity_handler` for `<entity_directive>`.
#[must_use]
pub(crate) fn resolve_entity_handler(
    plugins: &BTreeMap<String, RegisteredPlugin>,
    policy: &PluginTrustPolicy,
    entity_directive: &str,
) -> Option<ResolvedEntityHandler> {
    let mut best: Option<(&RegisteredPlugin, &EntityHandlerSpec)> = None;
    for entry in plugins.values() {
        if entry.manifest.ui.is_none() || entry.manifest.entity_handlers.is_empty() {
            continue;
        }
        if let Some(handler) =
            nom::find_matching_entity_handler(&entry.manifest.entity_handlers, entity_directive)
        {
            if is_entry_active(plugins, policy, entry) {
                best = Some(select_higher_entity_handler(best, (entry, handler)));
            }
        }
    }
    let (winner, handler) = best?;
    nom::build_resolved_entity_handler(&winner.manifest, winner.origin, handler)
}

/// Resolves the highest-priority active registered file handler matching `relative_path` or `mime_type`.
#[must_use]
pub(crate) fn resolve_file_handler(
    plugins: &BTreeMap<String, RegisteredPlugin>,
    policy: &PluginTrustPolicy,
    relative_path: &str,
    mime_type: Option<&str>,
) -> Option<ResolvedFileHandler> {
    let (winner, handler) = find_winning_file_handler(plugins, policy, relative_path, mime_type)?;
    Some(build_resolved_file_handler(policy, winner, handler))
}

/// Resolves a matching active file handler belonging strictly to `plugin_id`.
#[must_use]
pub(crate) fn resolve_file_handler_for_plugin(
    plugins: &BTreeMap<String, RegisteredPlugin>,
    policy: &PluginTrustPolicy,
    plugin_id: &str,
    relative_path: &str,
    mime_type: Option<&str>,
) -> Option<ResolvedFileHandler> {
    if file::has_nom_extension(relative_path) {
        return None;
    }
    let entry = plugins.get(plugin_id)?;
    if !is_entry_active(plugins, policy, entry) {
        return None;
    }
    let extension = file::extract_lowercase_extension(relative_path);
    let normalized_mime = file::normalize_mime_type(mime_type);
    let handler = file::find_best_handler(
        &entry.manifest.file_handlers,
        extension.as_deref(),
        normalized_mime.as_deref(),
    )?;
    Some(build_resolved_file_handler(policy, entry, handler))
}

/// Resolves the highest-precedence active registered link handler matching `target`.
#[must_use]
pub(crate) fn resolve_link_handler(
    plugins: &BTreeMap<String, RegisteredPlugin>,
    policy: &PluginTrustPolicy,
    target: LinkTargetKind,
) -> Option<ResolvedLinkHandler> {
    let mut best_match: Option<(&RegisteredPlugin, &LinkHandlerSpec)> = None;
    for entry in plugins.values() {
        if let Some(handler) = link::find_best_link_handler(&entry.manifest.link_handlers, target) {
            if is_entry_active(plugins, policy, entry) {
                best_match = Some(select_higher_link_handler(best_match, (entry, handler)));
            }
        }
    }
    let (winner, handler) = best_match?;
    Some(link::build_resolved_link_handler(
        &winner.manifest,
        winner.origin,
        handler,
    ))
}

/// Resolves a matching active link handler belonging strictly to `plugin_id`.
#[must_use]
pub(crate) fn resolve_link_handler_for_plugin(
    plugins: &BTreeMap<String, RegisteredPlugin>,
    policy: &PluginTrustPolicy,
    plugin_id: &str,
    target: LinkTargetKind,
) -> Option<ResolvedLinkHandler> {
    let entry = plugins.get(plugin_id)?;
    if !is_entry_active(plugins, policy, entry) {
        return None;
    }
    let handler = link::find_best_link_handler(&entry.manifest.link_handlers, target)?;
    Some(link::build_resolved_link_handler(
        &entry.manifest,
        entry.origin,
        handler,
    ))
}

/// Resolves the highest-precedence active, WASM-executable `thumbnail_provider` matching
/// `file_name` or `mime_type` (skipping providers without `supports_system_files` for desktop
/// out-of-vault system files and skipping unapproved external WASM plugins).
#[must_use]
pub(crate) fn resolve_thumbnail_provider(
    plugins: &BTreeMap<String, RegisteredPlugin>,
    policy: &PluginTrustPolicy,
    file_name: &str,
    mime_type: Option<&str>,
    is_system_file: bool,
) -> Option<ResolvedThumbnailProvider> {
    if file::has_nom_extension(file_name) {
        return None;
    }
    let extension = file::extract_lowercase_extension(file_name);
    let normalized_mime = file::normalize_mime_type(mime_type);

    let mut best_match: Option<(&RegisteredPlugin, &ThumbnailProviderSpec)> = None;
    for entry in plugins.values() {
        if entry.manifest.thumbnail_providers.is_empty() {
            continue;
        }
        let Some(provider) = thumbnail::find_best_thumbnail_provider(
            &entry.manifest.thumbnail_providers,
            extension.as_deref(),
            normalized_mime.as_deref(),
            is_system_file,
        ) else {
            continue;
        };
        if !is_entry_active(plugins, policy, entry) {
            continue;
        }
        let lifecycle = evaluate_plugin_lifecycle(policy, entry);
        if !lifecycle.wasm_access.is_executable() {
            continue;
        }
        best_match = Some(select_higher_thumbnail_provider(
            best_match,
            (entry, provider),
        ));
    }
    let (winner, provider) = best_match?;
    Some(thumbnail::build_resolved_thumbnail_provider(
        &winner.manifest,
        winner.origin,
        winner.package_sha256.as_deref(),
        provider,
    ))
}

/// Resolves effective declarative sync rules for `relative_path`.
#[must_use]
pub(crate) fn sync_rules_for(
    plugins: &BTreeMap<String, RegisteredPlugin>,
    policy: &PluginTrustPolicy,
    relative_path: &str,
) -> ResolvedSyncRules {
    if file::has_nom_extension(relative_path) {
        return ResolvedSyncRules {
            plugin_id: None,
            rules: SyncRuleSpec::default_text(),
        };
    }

    let Some((winner, _)) = find_winning_file_handler(plugins, policy, relative_path, None) else {
        return default_binary_sync_rules();
    };
    if !winner.manifest.has_permission(PluginPermission::SyncRules) {
        return default_binary_sync_rules();
    }
    let Some(rules) = winner.manifest.sync else {
        return default_binary_sync_rules();
    };
    ResolvedSyncRules {
        plugin_id: Some(winner.manifest.id.clone()),
        rules,
    }
}

/// Validates requested desktop host permission approvals against `entry.manifest`, adding
/// `system_fs:read` when `system_fs:write` is approved (and declared) and `system_devices:read`
/// when `system_devices:manage` is approved (and declared).
pub(crate) fn validate_host_permissions_approval(
    entry: &RegisteredPlugin,
    approved_permissions: &[PluginPermission],
) -> Result<Vec<PluginPermission>, PluginError> {
    let mut validated = Vec::with_capacity(approved_permissions.len());
    for &permission in approved_permissions {
        if !permission.is_host_privileged() || !entry.manifest.has_permission(permission) {
            return Err(PluginError::PermissionDenied {
                permission: permission.as_str(),
            });
        }
        validated.push(permission);
    }
    if validated.contains(&PluginPermission::SystemFsWrite)
        && entry
            .manifest
            .has_permission(PluginPermission::SystemFsRead)
    {
        validated.push(PluginPermission::SystemFsRead);
    }
    if validated.contains(&PluginPermission::SystemDevicesManage)
        && entry
            .manifest
            .has_permission(PluginPermission::SystemDevicesRead)
    {
        validated.push(PluginPermission::SystemDevicesRead);
    }
    Ok(validated)
}

/// Verifies without cloning that `plugin_id` is still active, executable for `command` under the
/// current trust policy, and matches `expected_package_sha256` from preparation time.
pub(crate) fn verify_command_executable(
    plugins: &BTreeMap<String, RegisteredPlugin>,
    policy: &PluginTrustPolicy,
    plugin_id: &str,
    command: &str,
    expected_package_sha256: Option<&str>,
) -> Result<(), PluginError> {
    let entry = require_active_plugin(plugins, policy, plugin_id)?;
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
    ensure_wasm_access_allowed(policy, entry)?;

    let digest_matches = match (expected_package_sha256, entry.package_sha256.as_deref()) {
        (Some(expected), Some(current)) => {
            constant_time_eq_bytes(expected.as_bytes(), current.as_bytes())
        }
        (None, None) => true,
        _ => false,
    };
    if !digest_matches {
        return Err(PluginError::WasmExecutionFailed {
            reason: "plugin package changed before command commit".into(),
        });
    }
    Ok(())
}

/// Builds a [`ResolvedFileHandler`] from an already-selected active plugin and handler spec.
fn build_resolved_file_handler(
    policy: &PluginTrustPolicy,
    winner: &RegisteredPlugin,
    handler: &FileHandlerSpec,
) -> ResolvedFileHandler {
    let lifecycle = evaluate_plugin_lifecycle(policy, winner);
    file::build_resolved_file_handler(
        &winner.manifest,
        winner.origin,
        handler,
        lifecycle.active && lifecycle.wasm_access.is_executable(),
    )
}

/// Returns default binary sync rules with no owning plugin.
const fn default_binary_sync_rules() -> ResolvedSyncRules {
    ResolvedSyncRules {
        plugin_id: None,
        rules: SyncRuleSpec::default_binary(),
    }
}

/// Finds the highest-precedence active `(RegisteredPlugin, FileHandlerSpec)` without cloning.
fn find_winning_file_handler<'a>(
    plugins: &'a BTreeMap<String, RegisteredPlugin>,
    policy: &PluginTrustPolicy,
    relative_path: &str,
    mime_type: Option<&str>,
) -> Option<(&'a RegisteredPlugin, &'a FileHandlerSpec)> {
    if file::has_nom_extension(relative_path) {
        return None;
    }

    let extension = file::extract_lowercase_extension(relative_path);
    let normalized_mime = file::normalize_mime_type(mime_type);

    let mut best_match: Option<(&RegisteredPlugin, &FileHandlerSpec)> = None;
    for entry in plugins.values() {
        if let Some(handler) = file::find_best_handler(
            &entry.manifest.file_handlers,
            extension.as_deref(),
            normalized_mime.as_deref(),
        ) {
            if is_entry_active(plugins, policy, entry) {
                best_match = Some(select_higher_precedence_match(best_match, (entry, handler)));
            }
        }
    }
    best_match
}

/// Evaluates effective activity for `entry` with a fixed-capacity cycle guard and verified-node
/// memoization buffer (`0` heap allocations, `O(V + E)` on diamond dependency DAGs).
fn is_entry_active_dfs<'a>(
    plugins: &'a BTreeMap<String, RegisteredPlugin>,
    policy: &PluginTrustPolicy,
    entry: &'a RegisteredPlugin,
    visiting: &mut [&'a str; MAX_REGISTERED_PLUGINS],
    depth: usize,
    verified: &mut [&'a str; MAX_REGISTERED_PLUGINS],
    verified_len: &mut usize,
) -> bool {
    let plugin_id = entry.manifest.id.as_str();
    if verified[..*verified_len].contains(&plugin_id) {
        return true;
    }
    if !evaluate_plugin_lifecycle(policy, entry).active {
        return false;
    }
    if entry.manifest.requires.is_empty() {
        if *verified_len < verified.len() {
            verified[*verified_len] = plugin_id;
            *verified_len += 1;
        }
        return true;
    }
    if depth >= visiting.len() || visiting[..depth].contains(&plugin_id) {
        return false;
    }
    visiting[depth] = plugin_id;
    for dependency_id in &entry.manifest.requires {
        let Some(dependency) = plugins.get(dependency_id.as_str()) else {
            return false;
        };
        if !is_entry_active_dfs(
            plugins,
            policy,
            dependency,
            visiting,
            depth + 1,
            verified,
            verified_len,
        ) {
            return false;
        }
    }
    if *verified_len < verified.len() {
        verified[*verified_len] = plugin_id;
        *verified_len += 1;
    }
    true
}

/// Verifies that `entry` is currently permitted to execute WebAssembly under `policy`.
fn ensure_wasm_access_allowed(
    policy: &PluginTrustPolicy,
    entry: &RegisteredPlugin,
) -> Result<(), PluginError> {
    match evaluate_plugin_lifecycle(policy, entry).wasm_access {
        WasmAccessState::Allowed => Ok(()),
        WasmAccessState::ArtifactMissing => Err(PluginError::WasmArtifactMissing),
        WasmAccessState::DisabledGlobally => Err(PluginError::WasmDisabled),
        WasmAccessState::MissingPermission => Err(PluginError::PermissionDenied {
            permission: PluginPermission::WasmExecute.as_str(),
        }),
        WasmAccessState::NotDeclared => Err(PluginError::WasmNotDeclared),
        WasmAccessState::PendingApproval => Err(PluginError::WasmApprovalRequired),
    }
}

/// Enforces trust policy and builds a zero-I/O cache key + relative `.wasm` path for `entry`.
fn require_executable_wasm_target(
    policy: &PluginTrustPolicy,
    entry: &RegisteredPlugin,
) -> Result<(WasmModuleCacheKey, String), PluginError> {
    ensure_wasm_access_allowed(policy, entry)?;

    let wasm_spec = entry
        .manifest
        .wasm
        .as_ref()
        .ok_or(PluginError::WasmNotDeclared)?;

    let cache_key = if let Some(inline_sha256) = entry.inline_wasm_sha256 {
        WasmModuleCacheKey::from_inline_digest(Some(&entry.manifest.id), inline_sha256)
    } else if let Some(package_sha256) = &entry.package_sha256 {
        WasmModuleCacheKey::from_package(&entry.manifest.id, package_sha256, &wasm_spec.path)
    } else {
        let fallback_bytes = load_wasm_bytes_for_plan(
            None,
            &entry.package_source,
            &wasm_spec.path,
            entry.origin,
            entry.verified_wasm_sha256,
            policy.sandbox_limits().max_module_bytes,
        )?;
        WasmModuleCacheKey::from_inline(Some(&entry.manifest.id), &fallback_bytes)
    };

    Ok((cache_key, wasm_spec.path.clone()))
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
    if nom::is_higher_block_precedence(candidate_ref, best_ref) {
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
    if nom::is_higher_entity_precedence(candidate_ref, best_ref) {
        candidate
    } else {
        best
    }
}

/// Compares two matching `(plugin, link_handler)` candidates using deterministic precedence order.
fn select_higher_link_handler<'a>(
    current: Option<(&'a RegisteredPlugin, &'a LinkHandlerSpec)>,
    candidate: (&'a RegisteredPlugin, &'a LinkHandlerSpec),
) -> (&'a RegisteredPlugin, &'a LinkHandlerSpec) {
    let Some(best) = current else {
        return candidate;
    };
    let candidate_ref = LinkHandlerMatchRef {
        handler: candidate.1,
        origin: candidate.0.origin,
        plugin_id: &candidate.0.manifest.id,
    };
    let best_ref = LinkHandlerMatchRef {
        handler: best.1,
        origin: best.0.origin,
        plugin_id: &best.0.manifest.id,
    };
    if link::is_higher_precedence(candidate_ref, best_ref) {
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
    if file::is_higher_precedence(candidate_ref, best_ref) {
        candidate
    } else {
        best
    }
}

/// Compares two matching `(plugin, thumbnail_provider)` candidates using deterministic precedence order.
fn select_higher_thumbnail_provider<'a>(
    current: Option<(&'a RegisteredPlugin, &'a ThumbnailProviderSpec)>,
    candidate: (&'a RegisteredPlugin, &'a ThumbnailProviderSpec),
) -> (&'a RegisteredPlugin, &'a ThumbnailProviderSpec) {
    let Some(best) = current else {
        return candidate;
    };
    let candidate_ref = ThumbnailProviderMatchRef {
        origin: candidate.0.origin,
        plugin_id: &candidate.0.manifest.id,
        provider: candidate.1,
    };
    let best_ref = ThumbnailProviderMatchRef {
        origin: best.0.origin,
        plugin_id: &best.0.manifest.id,
        provider: best.1,
    };
    if thumbnail::is_higher_precedence(candidate_ref, best_ref) {
        candidate
    } else {
        best
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use crate::manifest::types::{PluginManifest, PluginOrigin};
    use crate::package::directory::PluginPackageSource;
    use crate::registry::types::{RegisteredPlugin, RegisteredPluginInit};
    use crate::security::PluginTrustPolicy;

    use super::*;

    fn synthetic_plugin(id: &str, entity_id: &str, requires: Vec<String>) -> RegisteredPlugin {
        let manifest = PluginManifest {
            block_handlers: Vec::new(),
            config_sections: Vec::new(),
            description: String::new(),
            entity_handlers: Vec::new(),
            entity_id: entity_id.to_owned(),
            file_handlers: Vec::new(),
            global_read_domains: Vec::new(),
            global_write_domains: Vec::new(),
            id: id.to_owned(),
            link_handlers: Vec::new(),
            name: id.to_owned(),
            origin: PluginOrigin::Core,
            permissions: Vec::new(),
            plugin_spec: "0.5.0".to_owned(),
            required: false,
            requires,
            rulesets: Vec::new(),
            sync: None,
            thumbnail_providers: Vec::new(),
            ui: None,
            ui_slots: Vec::new(),
            vault_seeds: Vec::new(),
            version: "0.1.0".to_owned(),
            views: Vec::new(),
            wasm: None,
        };
        RegisteredPlugin::new(RegisteredPluginInit {
            declarative_view_diagnostics: Vec::new(),
            declarative_views: Vec::new(),
            hash_summary: None,
            inline_wasm_bytes: None,
            manifest,
            origin: PluginOrigin::Core,
            package_source: PluginPackageSource::Inline,
            whitelist_verified: false,
        })
    }

    #[test]
    fn is_entry_active_handles_30_layer_diamond_dag_in_linear_time_and_detects_disabled_and_cycles()
    {
        let mut plugins = BTreeMap::new();
        for layer in 0..30_usize {
            let requires = if layer == 0 {
                Vec::new()
            } else {
                vec![
                    format!("diam-{:02}-a", layer - 1),
                    format!("diam-{:02}-b", layer - 1),
                ]
            };
            for suffix in ['a', 'b'] {
                let id = format!("diam-{layer:02}-{suffix}");
                let entity_id = format!("7dIaM{layer:02}{suffix}00");
                plugins.insert(
                    id.clone(),
                    synthetic_plugin(&id, &entity_id, requires.clone()),
                );
            }
        }
        assert_eq!(plugins.len(), 60);

        let mut policy = PluginTrustPolicy::new();
        let top_a = plugins.get("diam-29-a").expect("top layer plugin");
        assert!(
            is_entry_active(&plugins, &policy, top_a),
            "30-layer diamond DAG must resolve active in O(V + E)"
        );
        let active_set = evaluate_effective_active_set(&plugins, &policy);
        assert_eq!(active_set.len(), 60);

        // Disabling one bottom-layer dependency must deactivate the top layer immediately.
        policy.set_plugin_enabled("diam-00-b", false);
        assert!(
            !is_entry_active(&plugins, &policy, top_a),
            "disabled bottom dependency must propagate to top of diamond DAG"
        );
        let remaining_active = evaluate_effective_active_set(&plugins, &policy);
        assert!(remaining_active.contains("diam-00-a"));
        assert!(!remaining_active.contains("diam-29-a"));

        // Re-enable bottom leaf and inject a back-edge cycle: cycle must resolve inactive safely.
        policy.set_plugin_enabled("diam-00-b", true);
        plugins
            .get_mut("diam-00-a")
            .expect("bottom leaf")
            .manifest
            .requires
            .push("diam-29-a".to_owned());
        let top_a_cyclic = plugins.get("diam-29-a").expect("top layer plugin");
        assert!(
            !is_entry_active(&plugins, &policy, top_a_cyclic),
            "cyclic diamond dependency must resolve inactive"
        );
    }
}
