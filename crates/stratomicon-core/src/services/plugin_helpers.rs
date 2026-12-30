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
    compile as compile_rulesets, CompiledRegistry, RulesetInput, RulesetOrigin, MAX_ACTIVE_RULESETS,
};

use crate::error::CoreError;
use crate::logging::{sanitize_field_key, LogLevel, LogSource, LogStore};
use crate::settings::{
    json_to_settings_value, settings_scope_to_json, SettingsBucket, SettingsCaller,
    SettingsReadView, SettingsScope, SettingsService, SettingsValue, StoredPluginPolicy,
};

/// Maximum structured fields accepted from one WASM log entry (mirrors `logging::types::MAX_LOG_FIELD_COUNT`).
const MAX_WASM_LOG_FIELD_COUNT: usize = 24;

/// Specifies the exact targeted policy mutation to persist into `device` `config.nom` without
/// copying `vault_local` overrides or erasing unrelated `device` entries.
#[derive(Clone, Copy)]
pub(super) enum PolicyPersistUpdate<'a> {
    /// Update only the global `plugins.allow_external` boolean in `device` `config.nom`.
    AllowExternal(bool),
    /// Update only the global `plugins.wasm_enabled` boolean in `device` `config.nom`.
    GlobalWasmEnabled(bool),
    /// Update only host-permission approvals and SHA-256 pin for one plugin in `device` `config.nom`.
    HostPermissionsApproval {
        /// Canonical plugin identifier whose host permission approval changed.
        plugin_id: &'a str,
    },
    /// Update only the persisted enablement flag for one plugin in `device` `config.nom`.
    PluginEnabled {
        /// Target persisted enablement state (`false` persists `enabled false`, `true` clears it).
        enabled: bool,
        /// Canonical plugin identifier whose enablement changed.
        plugin_id: &'a str,
    },
    /// Update only WASM approval and SHA-256 pin for one plugin in `device` `config.nom`.
    WasmApproval {
        /// Target WASM approval state (`true` pins current loaded digest, `false` revokes).
        approved: bool,
        /// Canonical plugin identifier whose WASM approval changed.
        plugin_id: &'a str,
    },
}

/// Builds a least-privilege read-only JSON settings snapshot (`{ own, global }`) for WASM guests
/// mediated strictly through [`SettingsService::get`] with zero cross-plugin leakage.
#[must_use]
pub(super) fn build_plugin_settings_payload(
    settings: &SettingsService,
    plugin_id: &str,
    is_core_plugin: bool,
    global_read_domains: &[String],
    global_write_domains: &[String],
) -> JsonValue {
    let caller = if is_core_plugin {
        SettingsCaller::VerifiedCorePlugin {
            global_read_domains,
            global_write_domains,
            plugin_id,
        }
    } else {
        SettingsCaller::ExternalPlugin { plugin_id }
    };
    let own_scope = SettingsScope::Plugin(plugin_id.to_owned());
    let read_map = |scope: &SettingsScope, view: SettingsReadView| -> JsonMap<String, JsonValue> {
        settings
            .get(caller, scope, None, view)
            .map_or_default(|result| settings_scope_to_json(&result.entries))
    };

    let mut own_buckets = JsonMap::new();
    own_buckets.insert(
        "device".to_owned(),
        JsonValue::Object(read_map(
            &own_scope,
            SettingsReadView::Bucket(SettingsBucket::Device),
        )),
    );
    own_buckets.insert(
        "vault_local".to_owned(),
        JsonValue::Object(read_map(
            &own_scope,
            SettingsReadView::Bucket(SettingsBucket::VaultLocal),
        )),
    );
    own_buckets.insert(
        "vault_shared".to_owned(),
        JsonValue::Object(read_map(
            &own_scope,
            SettingsReadView::Bucket(SettingsBucket::VaultShared),
        )),
    );

    let mut own = JsonMap::new();
    own.insert("buckets".to_owned(), JsonValue::Object(own_buckets));
    own.insert(
        "effective".to_owned(),
        JsonValue::Object(read_map(&own_scope, SettingsReadView::Effective)),
    );

    let mut readable_domains: BTreeSet<&str> = BTreeSet::new();
    readable_domains.insert("global");
    readable_domains.insert("editor");
    if is_core_plugin {
        for domain in global_read_domains {
            readable_domains.insert(domain.as_str());
        }
        for domain in global_write_domains {
            readable_domains.insert(domain.as_str());
        }
    }
    let mut global_map = JsonMap::new();
    for domain in readable_domains {
        let scope = SettingsScope::Global(domain.to_owned());
        if let Ok(result) = settings.get(caller, &scope, None, SettingsReadView::Effective) {
            global_map.insert(
                domain.to_owned(),
                JsonValue::Object(settings_scope_to_json(&result.entries)),
            );
        }
    }

    let mut root = JsonMap::new();
    root.insert("global".to_owned(), JsonValue::Object(global_map));
    root.insert("own".to_owned(), JsonValue::Object(own));
    JsonValue::Object(root)
}

/// Applies one targeted [`PolicyPersistUpdate`] onto stored `device`-tier plugin policies,
/// leaving all unrelated `device` entries intact and never copying `vault_local` overrides.
#[must_use]
pub(super) fn build_stored_plugin_policies(
    approved_host_map: &BTreeMap<String, BTreeSet<PluginPermission>>,
    existing_policies: &BTreeMap<String, StoredPluginPolicy>,
    loaded_digests: &BTreeMap<String, String>,
    update: PolicyPersistUpdate<'_>,
) -> BTreeMap<String, StoredPluginPolicy> {
    let now = NomUtcTimestamp::now();
    let mut next_policies = existing_policies.clone();

    match update {
        PolicyPersistUpdate::AllowExternal(_) | PolicyPersistUpdate::GlobalWasmEnabled(_) => {}
        PolicyPersistUpdate::PluginEnabled { enabled, plugin_id } => {
            if enabled {
                if let Some(entry) = next_policies.get_mut(plugin_id) {
                    entry.enabled = None;
                }
            } else {
                next_policies
                    .entry(plugin_id.to_owned())
                    .or_default()
                    .enabled = Some(false);
            }
        }
        PolicyPersistUpdate::WasmApproval {
            approved,
            plugin_id,
        } => {
            let entry = next_policies.entry(plugin_id.to_owned()).or_default();
            if approved {
                if let Some(actual_digest) = loaded_digests.get(plugin_id) {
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
        PolicyPersistUpdate::HostPermissionsApproval { plugin_id } => {
            let perms = approved_host_map.get(plugin_id);
            let entry = next_policies.entry(plugin_id.to_owned()).or_default();
            if let (Some(granted), Some(actual_digest)) = (
                perms.filter(|set| !set.is_empty()),
                loaded_digests.get(plugin_id),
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

/// Decodes and compiles a list of active plugin ruleset files into a [`CompiledRegistry`],
/// rejecting batches exceeding [`MAX_ACTIVE_RULESETS`] before allocating or running Layer 1 parsing.
pub(super) fn compile_active_ruleset_entries(
    entries: &[ActivePluginRuleset],
) -> Result<CompiledRegistry, (&'static str, String)> {
    if entries.is_empty() {
        return Ok(CompiledRegistry::empty());
    }
    if entries.len() > MAX_ACTIVE_RULESETS {
        return Err((
            "ruleset_compile_error",
            format!(
                "Active ruleset count ({}) exceeds MAX_ACTIVE_RULESETS ({MAX_ACTIVE_RULESETS}).",
                entries.len()
            ),
        ));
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
        let (origin, verified_namespace) = match (entry.origin, entry.required) {
            (PluginOrigin::Core, true) => (RulesetOrigin::Core, "core"),
            (PluginOrigin::Core, false) | (PluginOrigin::External, _) => {
                (RulesetOrigin::External, entry.plugin_id.as_str())
            }
        };
        compiler_inputs.push(RulesetInput {
            file_node,
            origin,
            verified_namespace,
        });
    }

    compile_rulesets(&compiler_inputs).map_err(|error| ("ruleset_compile_error", error.to_string()))
}

/// Returns true strictly when stored desktop host permissions carry a SHA-256 pin matching
/// the currently loaded plugin package digest in constant time.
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

/// Returns true strictly when a stored `wasm_approved` policy carries a SHA-256 pin matching
/// the currently loaded plugin package digest in constant time.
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

/// Parses one guest-emitted `"settingsMutations"` entry into `(bucket, key, Option<SettingsValue>)`.
///
/// # Errors
///
/// Returns [`CoreError`] when the entry is malformed or contains an invalid bucket, key, or value.
pub(super) fn parse_wasm_settings_mutation(
    entry: &JsonValue,
) -> Result<(SettingsBucket, String, Option<SettingsValue>), CoreError> {
    let Some(object) = entry.as_object() else {
        return Err(CoreError::ConfigInvalidValue { line: 1 });
    };
    let Some(key) = object.get("key").and_then(JsonValue::as_str) else {
        return Err(CoreError::ConfigInvalidKey);
    };
    let bucket = match object.get("bucket") {
        Some(JsonValue::String(raw_bucket)) => match raw_bucket.as_str() {
            "device" => SettingsBucket::Device,
            "vault_local" => SettingsBucket::VaultLocal,
            "vault_shared" => SettingsBucket::VaultShared,
            _ => return Err(CoreError::ConfigInvalidValue { line: 1 }),
        },
        None => SettingsBucket::Device,
        Some(_) => return Err(CoreError::ConfigInvalidValue { line: 1 }),
    };
    if object
        .get("remove")
        .and_then(JsonValue::as_bool)
        .unwrap_or(false)
    {
        return Ok((bucket, key.to_owned(), None));
    }
    let raw_value = object
        .get("value")
        .ok_or(CoreError::ConfigInvalidValue { line: 1 })?;
    if raw_value.is_null() {
        return Ok((bucket, key.to_owned(), None));
    }
    let parsed_value = json_to_settings_value(raw_value, bucket)?;
    Ok((bucket, key.to_owned(), Some(parsed_value)))
}

/// Parses and records one guest-emitted JSON log object under `source` when accepted by filters.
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
        for (key, value) in raw_fields.iter().take(MAX_WASM_LOG_FIELD_COUNT) {
            let bounded_key = sanitize_field_key(key);
            if !bounded_key.is_empty() {
                fields.insert(bounded_key, stringify_json_scalar(value));
            }
        }
    }
    logger.record(level, source, event, &fields, message)
}

/// Converts a JSON value into a string for structured log fields, summarizing arrays and objects
/// in `O(1)` while passing full strings to `LogStore` for lookahead secret/URL redaction before clamping.
fn stringify_json_scalar(value: &JsonValue) -> String {
    match value {
        JsonValue::Null => "null".to_owned(),
        JsonValue::Bool(flag) => flag.to_string(),
        JsonValue::Number(number) => number.to_string(),
        JsonValue::String(text) => text.clone(),
        JsonValue::Array(items) => format!("[array len={}]", items.len()),
        JsonValue::Object(entries) => format!("{{object keys={}}}", entries.len()),
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn record_single_wasm_log_entry_caps_field_count_and_avoids_unbounded_nested_serialization() {
        let mut logger = LogStore::new();
        logger.configure_from_settings(true, LogLevel::Debug, true);

        let mut raw_fields = JsonMap::new();
        for index in 0..40 {
            raw_fields.insert(format!("field_{index:02}"), json!(index));
        }
        raw_fields.insert(
            "aa_nested_array".to_owned(),
            json!([1, 2, 3, { "secret_deep": "should_not_serialize_full_tree" }]),
        );
        raw_fields.insert(
            "ab_nested_object".to_owned(),
            json!({ "a": "x".repeat(4_096), "b": [1, 2, 3] }),
        );
        raw_fields.insert("ac_huge_string".to_owned(), json!("z".repeat(4_096)));

        let entry = json!({
            "level": "info",
            "event": "wasm.bounded_test",
            "fields": raw_fields,
        });
        let source = LogSource::Plugin("demo".to_owned());
        assert!(record_single_wasm_log_entry(
            &mut logger,
            &source,
            &entry,
            false
        ));

        let snapshot = logger.snapshot();
        let line = snapshot
            .lines
            .iter()
            .find(|row| row.text.contains("wasm.bounded_test"))
            .expect("recorded wasm log line");
        assert!(
            !line.text.contains("should_not_serialize_full_tree"),
            "nested array must be summarized rather than serialized recursively: {}",
            line.text
        );
        assert!(
            line.text.contains("[array len=4]"),
            "nested array summary expected in log line: {}",
            line.text
        );
        assert!(
            line.text.contains("{object keys=2}"),
            "nested object summary expected in log line: {}",
            line.text
        );
        assert!(
            !line.text.contains("field_39="),
            "field iteration must stop at MAX_LOG_FIELD_COUNT: {}",
            line.text
        );
    }

    #[test]
    fn compile_active_ruleset_entries_rejects_over_max_active_rulesets_before_parsing() {
        let oversized: Vec<ActivePluginRuleset> = (0..=stratomicon_ruleset::MAX_ACTIVE_RULESETS)
            .map(|index| ActivePluginRuleset {
                origin: PluginOrigin::External,
                path: format!("rules-{index}.nom"),
                plugin_id: "ext-flood".to_owned(),
                raw_nom: "not valid nom {".to_owned(),
                required: false,
            })
            .collect();
        let error = compile_active_ruleset_entries(&oversized)
            .expect_err("over-cap rulesets must fail fast before Layer 1 parsing");
        assert_eq!(
            error.0, "ruleset_compile_error",
            "must fail fast with ruleset_compile_error instead of parsing invalid syntax: {error:?}"
        );
        assert!(
            error.1.contains("MAX_ACTIVE_RULESETS"),
            "error detail must cite MAX_ACTIVE_RULESETS: {}",
            error.1
        );
    }

    #[test]
    fn record_single_wasm_log_entry_redacts_secrets_and_url_userinfo_straddling_512_bytes() {
        let mut logger = LogStore::new();
        logger.configure_from_settings(true, LogLevel::Debug, true);
        let secret = "SECRET_WEBDAV_TOKEN_0123456789AB";
        logger.register_secret(secret);

        let entry = json!({
            "level": "warn",
            "event": "wasm.boundary_leak",
            "fields": {
                "detail": format!("{}{secret}", "a".repeat(496)),
                "endpoint": format!("{} https://alice:mysecretpass@dav.example/dav", "b".repeat(492)),
            }
        });
        let source = LogSource::Plugin("demo".to_owned());
        assert!(record_single_wasm_log_entry(
            &mut logger,
            &source,
            &entry,
            false
        ));

        let snapshot = logger.snapshot();
        let line = snapshot
            .lines
            .iter()
            .find(|row| row.text.contains("wasm.boundary_leak"))
            .expect("recorded wasm log line");
        assert!(
            !line.text.contains("SECRET_WEBDAV_TO"),
            "registered secret prefix straddling 512-byte boundary leaked unredacted: {}",
            line.text
        );
        assert!(
            !line.text.contains("myse"),
            "URL password prefix straddling 512-byte boundary leaked unredacted: {}",
            line.text
        );
    }

    #[test]
    fn record_single_wasm_log_entry_sanitizes_padded_secret_keys_before_truncation() {
        let mut logger = LogStore::new();
        logger.configure_from_settings(true, LogLevel::Debug, true);

        let padded_key = format!("{}password", "!".repeat(60));
        let mut fields = JsonMap::new();
        fields.insert(padded_key, json!("hunter2_wasm_secret"));
        fields.insert("access_token".to_owned(), json!("wasm_tok_98765"));

        let entry = json!({
            "level": "warn",
            "event": "wasm.padded_secret_key",
            "fields": fields,
        });
        let source = LogSource::Plugin("demo".to_owned());
        assert!(record_single_wasm_log_entry(
            &mut logger,
            &source,
            &entry,
            false
        ));

        let snapshot = logger.snapshot();
        let line = snapshot
            .lines
            .iter()
            .find(|row| row.text.contains("wasm.padded_secret_key"))
            .expect("recorded wasm log line");
        assert!(
            !line.text.contains("hunter2_wasm_secret"),
            "padded WASM secret key leaked value: {}",
            line.text
        );
        assert!(
            !line.text.contains("wasm_tok_98765"),
            "composite WASM secret key leaked value: {}",
            line.text
        );
        assert_eq!(
            line.fields.get("password").map(String::as_str),
            Some("[REDACTED]")
        );
        assert_eq!(
            line.fields.get("access_token").map(String::as_str),
            Some("[REDACTED]")
        );
    }
}
