// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure helper functions for plugin trust-policy mapping, active ruleset compilation,
//! least-privilege WASM config snapshots, and guest mutation/log parsing.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Map as JsonMap, Value as JsonValue};
use stratomicon_library::nom_base::{parse_nom_base_str, FileNode};
use stratomicon_library::{constant_time_eq_bytes, NomUtcTimestamp};
use stratomicon_plugin::{ActivePluginRuleset, PluginOrigin, PluginPermission};
use stratomicon_ruleset::{
    compile as compile_rulesets, CompiledRegistry, RulesetInput, RulesetOrigin,
};

use crate::config::{
    config_section_to_json, json_to_config_value, ConfigDocument, ConfigScope, ConfigValue,
    StoredPluginPolicy,
};
use crate::error::CoreError;
use crate::logging::{LogLevel, LogSource, LogStore};

/// Specifies which single plugin's approval pin is being explicitly updated during policy persistence.
#[derive(Clone, Copy)]
pub(super) enum PolicyPinUpdate<'a> {
    /// Update host-permission approvals and pin to the current loaded digest for one plugin.
    HostPermissionsApproval(&'a str),
    /// Preserve all existing stored WASM and host-permission approvals and pins verbatim.
    PreserveExistingPins,
    /// Update WASM approval and pin to the current loaded digest for one plugin.
    WasmApproval(&'a str),
}

/// Converts a [`ConfigDocument`] into a least-privilege read-only JSON snapshot for WASM guests (`STRAT-CONFIG-010`).
#[must_use]
pub(super) fn build_plugin_config_payload(
    document: &ConfigDocument,
    plugin_id: &str,
    is_core_plugin: bool,
) -> JsonValue {
    let mut modules = JsonMap::new();
    let mut own_plugin = JsonMap::new();
    for (scope, options) in document.sections() {
        match scope {
            ConfigScope::Module(module_name)
                if is_core_plugin || matches!(module_name.as_str(), "global" | "editor") =>
            {
                let serialized_section = config_section_to_json(options);
                modules.insert(module_name.clone(), JsonValue::Object(serialized_section));
            }
            ConfigScope::Plugin(id) if id == plugin_id => {
                own_plugin = config_section_to_json(options);
            }
            ConfigScope::Module(_) | ConfigScope::Plugin(_) => {}
        }
    }
    let mut root = JsonMap::new();
    root.insert("modules".to_owned(), JsonValue::Object(modules));
    root.insert("plugin".to_owned(), JsonValue::Object(own_plugin));
    JsonValue::Object(root)
}

/// Merges disabled plugin flags with existing stored pins, updating hash-pinned WASM or host
/// permission approvals strictly for the target plugin specified by `pin_update`.
///
/// Unrelated toggles preserve stale or unloaded plugin SHA-256 pins verbatim so a tampered plugin
/// is never silently re-approved without explicit user confirmation.
#[must_use]
pub(super) fn build_stored_plugin_policies(
    disabled_ids: &[String],
    approved_ids: &[String],
    approved_host_map: &BTreeMap<String, BTreeSet<PluginPermission>>,
    existing_policies: &BTreeMap<String, StoredPluginPolicy>,
    loaded_digests: &BTreeMap<String, String>,
    pin_update: PolicyPinUpdate<'_>,
) -> BTreeMap<String, StoredPluginPolicy> {
    let now = NomUtcTimestamp::now();
    let disabled_set: BTreeSet<&str> = disabled_ids.iter().map(String::as_str).collect();
    let mut next_policies = existing_policies.clone();

    for (plugin_id, entry) in &mut next_policies {
        if entry.enabled == Some(false) && !disabled_set.contains(plugin_id.as_str()) {
            entry.enabled = None;
        }
    }
    for plugin_id in disabled_ids {
        next_policies.entry(plugin_id.clone()).or_default().enabled = Some(false);
    }

    match pin_update {
        PolicyPinUpdate::PreserveExistingPins => {}
        PolicyPinUpdate::WasmApproval(target_id) => {
            let is_approved = approved_ids.iter().any(|id| id == target_id);
            let entry = next_policies.entry(target_id.to_owned()).or_default();
            if is_approved {
                if let Some(actual_digest) = loaded_digests.get(target_id) {
                    entry.wasm_approved = true;
                    entry.wasm_approved_present = true;
                    entry.wasm_sha256 = Some(actual_digest.clone());
                    entry.wasm_approved_at = Some(now);
                }
            } else {
                entry.wasm_approved = false;
                entry.wasm_approved_present = false;
                entry.wasm_sha256 = None;
                entry.wasm_approved_at = None;
            }
        }
        PolicyPinUpdate::HostPermissionsApproval(target_id) => {
            let perms = approved_host_map.get(target_id);
            let entry = next_policies.entry(target_id.to_owned()).or_default();
            if let (Some(granted), Some(actual_digest)) = (
                perms.filter(|set| !set.is_empty()),
                loaded_digests.get(target_id),
            ) {
                entry.approved_permissions = granted
                    .iter()
                    .map(|permission| permission.as_str().to_owned())
                    .collect();
                entry.approved_permissions_present = true;
                entry.permissions_sha256 = Some(actual_digest.clone());
                entry.permissions_approved_at = Some(now);
            } else {
                entry.approved_permissions.clear();
                entry.approved_permissions_present = false;
                entry.permissions_sha256 = None;
                entry.permissions_approved_at = None;
            }
        }
    }

    next_policies.retain(|_, policy| {
        policy.enabled == Some(false)
            || policy.wasm_approved
            || !policy.approved_permissions.is_empty()
    });
    next_policies
}

/// Decodes and compiles a list of active plugin ruleset files into a [`CompiledRegistry`].
pub(super) fn compile_active_ruleset_entries(
    entries: &[ActivePluginRuleset],
) -> Result<CompiledRegistry, (&'static str, String)> {
    if entries.is_empty() {
        return Ok(CompiledRegistry::empty());
    }
    let mut parsed_nodes: Vec<FileNode> = Vec::with_capacity(entries.len());
    for entry in entries {
        let node = parse_nom_base_str(&entry.raw_nom).map_err(|error| {
            (
                "ruleset_nom_base_error",
                format!(
                    "Plugin '{}' ruleset '{}' failed NOM Base 1.0.0 parsing: {error}",
                    entry.plugin_id, entry.path
                ),
            )
        })?;
        parsed_nodes.push(node);
    }

    let mut compiler_inputs: Vec<RulesetInput<'_>> = Vec::with_capacity(entries.len());
    for (entry, file_node) in entries.iter().zip(parsed_nodes.iter()) {
        let (origin, verified_namespace) = match entry.origin {
            PluginOrigin::Core => (RulesetOrigin::Core, "core"),
            PluginOrigin::External => (RulesetOrigin::External, entry.plugin_id.as_str()),
        };
        compiler_inputs.push(RulesetInput {
            file_node,
            origin,
            verified_namespace,
        });
    }

    compile_rulesets(&compiler_inputs).map_err(|error| ("ruleset_compile_error", error.to_string()))
}

/// Returns true strictly when stored desktop host permissions carry a SHA-256 pin that matches
/// the currently loaded plugin package SHA-256 digest in constant time.
#[must_use]
pub(super) fn is_stored_host_permissions_approval_valid(
    policy: &StoredPluginPolicy,
    loaded_package_sha256: Option<&String>,
) -> bool {
    if policy.approved_permissions.is_empty() {
        return false;
    }
    match (policy.permissions_sha256.as_deref(), loaded_package_sha256) {
        (Some(pinned), Some(actual)) => {
            constant_time_eq_bytes(pinned.as_bytes(), actual.as_bytes())
        }
        _ => false,
    }
}

/// Returns true strictly when a stored `wasm_approved` policy carries a SHA-256 pin that matches
/// the currently loaded plugin package SHA-256 digest in constant time.
#[must_use]
pub(super) fn is_stored_wasm_approval_valid(
    policy: &StoredPluginPolicy,
    loaded_package_sha256: Option<&String>,
) -> bool {
    if !policy.wasm_approved {
        return false;
    }
    match (policy.wasm_sha256.as_deref(), loaded_package_sha256) {
        (Some(pinned), Some(actual)) => {
            constant_time_eq_bytes(pinned.as_bytes(), actual.as_bytes())
        }
        _ => false,
    }
}

/// Parses one guest-emitted `"configMutations"` entry into `(key, Option<ConfigValue>)`.
///
/// # Errors
///
/// Returns [`CoreError`] when the entry is malformed or contains an invalid key or value.
pub(super) fn parse_wasm_config_mutation(
    entry: &JsonValue,
) -> Result<(String, Option<ConfigValue>), CoreError> {
    let Some(object) = entry.as_object() else {
        return Err(CoreError::ConfigInvalidValue { line: 1 });
    };
    let Some(key) = object.get("key").and_then(JsonValue::as_str) else {
        return Err(CoreError::ConfigInvalidKey);
    };
    if object
        .get("remove")
        .and_then(JsonValue::as_bool)
        .unwrap_or(false)
    {
        return Ok((key.to_owned(), None));
    }
    let raw_value = object
        .get("value")
        .ok_or(CoreError::ConfigInvalidValue { line: 1 })?;
    let parsed_value = json_to_config_value(raw_value)?;
    Ok((key.to_owned(), Some(parsed_value)))
}

/// Parses and records one guest-emitted JSON log object under `source` when accepted by filters.
///
/// Downgrades `LogLevel::Crash` emitted by external plugins to `LogLevel::Error`.
pub(super) fn record_single_wasm_log_entry(
    logger: &mut LogStore,
    source: &LogSource,
    entry: &JsonValue,
    allow_crash_level: bool,
) -> bool {
    let Some(object) = entry.as_object() else {
        return false;
    };
    let parsed_level = object
        .get("level")
        .and_then(JsonValue::as_str)
        .and_then(LogLevel::from_str_name)
        .unwrap_or(LogLevel::Info);
    let level = if !allow_crash_level && parsed_level == LogLevel::Crash {
        LogLevel::Error
    } else {
        parsed_level
    };
    if !logger.should_record(level, source) {
        return false;
    }
    let event = object
        .get("event")
        .and_then(JsonValue::as_str)
        .unwrap_or("wasm.log");
    let message = object.get("message").and_then(JsonValue::as_str);
    let mut fields = BTreeMap::new();
    if let Some(raw_fields) = object.get("fields").and_then(JsonValue::as_object) {
        for (key, value) in raw_fields {
            fields.insert(key.clone(), stringify_json_scalar(value));
        }
    }
    logger.record(level, source, event, &fields, message)
}

/// Converts a JSON value into a compact single-line string for structured log fields.
fn stringify_json_scalar(value: &JsonValue) -> String {
    match value {
        JsonValue::Null => "null".to_owned(),
        JsonValue::Bool(flag) => flag.to_string(),
        JsonValue::Number(number) => number.to_string(),
        JsonValue::String(text) => text.clone(),
        JsonValue::Array(_) | JsonValue::Object(_) => value.to_string(),
    }
}
