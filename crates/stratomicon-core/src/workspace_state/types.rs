// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure, I/O-free data models, bounds, and fault-tolerant envelope validation for
//! device-local per-vault workspace and plugin session state (`workspace_state.json`).

use std::collections::BTreeMap;

use serde_json::{Map as JsonMap, Value as JsonValue};
use stratomicon_library::{is_valid_entity_id, is_valid_plugin_id, NomUtcTimestamp};

use crate::error::CoreError;

/// Maximum serialized UTF-8 byte length for one verified Core plugin state payload (`256 KiB`).
pub const MAX_CORE_PLUGIN_STATE_BYTES: usize = 262_144;

/// Maximum serialized UTF-8 byte length for one External plugin state payload (`64 KiB`).
pub const MAX_EXTERNAL_PLUGIN_STATE_BYTES: usize = 65_536;

/// Maximum serialized UTF-8 byte length for the Shell-owned state payload (`64 KiB`).
pub const MAX_SHELL_STATE_BYTES: usize = 65_536;

/// Maximum serialized UTF-8 byte length of a single vault `workspace_state.json` file (`1 MiB`).
pub const MAX_WORKSPACE_STATE_FILE_BYTES: usize = 1_048_576;

/// Maximum JSON container nesting depth permitted inside any workspace state payload.
pub const MAX_WORKSPACE_STATE_JSON_DEPTH: usize = 16;

/// Maximum number of distinct plugin state entries stored inside one vault state file.
pub const MAX_WORKSPACE_STATE_PLUGINS: usize = 128;

/// Canonical filename for per-vault disposable workspace state inside `state/`.
pub const WORKSPACE_STATE_FILE_NAME: &str = "workspace.json";

/// Canonical outer envelope schema version for `workspace_state.json`.
pub const WORKSPACE_STATE_SCHEMA_VERSION: u32 = 1;

/// Batch update payload committing Shell and/or multiple active plugin state slices atomically.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct WorkspaceStateBatchUpdate {
    /// Optional vault lifecycle epoch guard rejecting stale writes after a vault switch or close.
    pub expected_vault_epoch: Option<u64>,
    /// Per-plugin updates keyed by verified plugin ID (`Some` saves, `None` clears).
    pub plugins: BTreeMap<String, Option<WorkspaceStatePayload>>,
    /// Optional updated Shell-owned state payload.
    pub shell: Option<WorkspaceStatePayload>,
}

/// One persisted versioned JSON state entry owned by the App Shell or a single plugin.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct WorkspaceStateEntry {
    /// Opaque JSON-serializable state payload validated for bounds and depth.
    pub data: JsonValue,
    /// Optional UTC timestamp (`YYYY-MM-DDTHH:MM:SSZ`) recording the latest update.
    pub updated_utc: Option<String>,
    /// Owner-defined positive schema version (`>= 1`).
    pub version: u32,
}

impl WorkspaceStateEntry {
    /// Converts this entry into its canonical camelCase JSON object value.
    #[must_use]
    pub(crate) fn to_json_value(&self) -> JsonValue {
        let mut map = JsonMap::with_capacity(3);
        map.insert("data".to_owned(), self.data.clone());
        if let Some(ref timestamp) = self.updated_utc {
            map.insert(
                "updatedUtc".to_owned(),
                JsonValue::String(timestamp.clone()),
            );
        }
        map.insert("version".to_owned(), JsonValue::from(self.version));
        JsonValue::Object(map)
    }
}

/// Input payload supplied when saving a Shell or plugin workspace state entry.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct WorkspaceStatePayload {
    /// Opaque JSON-serializable state value validated for bounds and depth.
    pub data: JsonValue,
    /// Owner-defined positive schema version (`>= 1`).
    pub version: u32,
}

/// Complete resolved per-vault workspace state snapshot returned by [`crate::CoreApi`].
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct WorkspaceStateSnapshot {
    /// Effective per-vault `app.restore_workspace_state` flag (`true` by default).
    pub enabled: bool,
    /// Isolated per-plugin state entries keyed by canonical plugin ID.
    pub plugins: BTreeMap<String, WorkspaceStateEntry>,
    /// Shell-owned workspace state entry when persisted.
    pub shell: Option<WorkspaceStateEntry>,
    /// Active vault lifecycle epoch at the time this snapshot was read.
    pub vault_epoch: u64,
    /// Stable 10-character Base62 identifier of the active vault when open.
    pub vault_id: Option<String>,
}

/// Validated on-disk JSON envelope stored in `<state_root>/vaults/<vault_id>/workspace_state.json`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct StoredWorkspaceStateFile {
    /// Per-plugin isolated state map keyed by canonical plugin ID.
    pub(crate) plugins: BTreeMap<String, WorkspaceStateEntry>,
    /// Outer envelope schema version (must equal [`WORKSPACE_STATE_SCHEMA_VERSION`]).
    pub(crate) schema_version: u32,
    /// Optional Shell-owned state entry.
    pub(crate) shell: Option<WorkspaceStateEntry>,
    /// Latest UTC timestamp when this envelope was serialized.
    pub(crate) updated_utc: String,
    /// Stable 10-character Base62 vault identifier owning this state file.
    pub(crate) vault_id: String,
}

impl StoredWorkspaceStateFile {
    /// Creates an empty valid envelope bound to `vault_id`.
    #[must_use]
    pub(crate) fn new(vault_id: String, now: NomUtcTimestamp) -> Self {
        Self {
            plugins: BTreeMap::new(),
            schema_version: WORKSPACE_STATE_SCHEMA_VERSION,
            shell: None,
            updated_utc: now.to_string(),
            vault_id,
        }
    }

    /// Returns true when neither Shell state nor any plugin state entry is present.
    #[must_use]
    pub(crate) fn is_empty(&self) -> bool {
        self.shell.is_none() && self.plugins.is_empty()
    }

    /// Serializes this envelope into compact UTF-8 JSON while enforcing [`MAX_WORKSPACE_STATE_FILE_BYTES`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::WorkspaceStateTooLarge`] or [`CoreError::WorkspaceStateInvalidPayload`].
    pub(crate) fn to_bounded_json(&self) -> Result<String, CoreError> {
        let mut plugins_map = JsonMap::with_capacity(self.plugins.len());
        for (plugin_id, entry) in &self.plugins {
            plugins_map.insert(plugin_id.clone(), entry.to_json_value());
        }
        let mut root = JsonMap::with_capacity(5);
        root.insert("plugins".to_owned(), JsonValue::Object(plugins_map));
        root.insert(
            "schemaVersion".to_owned(),
            JsonValue::from(self.schema_version),
        );
        if let Some(ref shell_entry) = self.shell {
            root.insert("shell".to_owned(), shell_entry.to_json_value());
        }
        root.insert(
            "updatedUtc".to_owned(),
            JsonValue::String(self.updated_utc.clone()),
        );
        root.insert(
            "vaultId".to_owned(),
            JsonValue::String(self.vault_id.clone()),
        );
        let serialized = serde_json::to_string(&JsonValue::Object(root))
            .map_err(|_| CoreError::WorkspaceStateInvalidPayload)?;
        if serialized.len() > MAX_WORKSPACE_STATE_FILE_BYTES {
            return Err(CoreError::WorkspaceStateTooLarge {
                length: serialized.len(),
                max_length: MAX_WORKSPACE_STATE_FILE_BYTES,
            });
        }
        Ok(serialized)
    }
}

/// Parses raw bytes from `workspace_state.json`, dropping malformed individual entries gracefully
/// while rejecting corrupt outer envelopes, schema mismatches, or wrong vault IDs.
///
/// # Errors
///
/// Returns a static diagnostic reason code when the outer envelope is unusable.
pub(crate) fn parse_and_sanitize_envelope(
    bytes: &[u8],
    expected_vault_id: &str,
    plugin_quota: &dyn Fn(&str) -> usize,
) -> Result<(StoredWorkspaceStateFile, Vec<String>), &'static str> {
    if bytes.len() > MAX_WORKSPACE_STATE_FILE_BYTES {
        return Err("file_too_large");
    }
    let root: JsonValue = serde_json::from_slice(bytes).map_err(|_| "invalid_json")?;
    let Some(object) = root.as_object() else {
        return Err("root_not_object");
    };
    let schema_version = object
        .get("schemaVersion")
        .and_then(JsonValue::as_u64)
        .and_then(|value| u32::try_from(value).ok());
    if schema_version != Some(WORKSPACE_STATE_SCHEMA_VERSION) {
        return Err("unsupported_schema_version");
    }
    let vault_id = object
        .get("vaultId")
        .and_then(JsonValue::as_str)
        .filter(|value| is_valid_entity_id(value))
        .ok_or("invalid_vault_id")?;
    if vault_id != expected_vault_id {
        return Err("vault_id_mismatch");
    }

    let updated_utc = object
        .get("updatedUtc")
        .and_then(JsonValue::as_str)
        .filter(|text| !text.is_empty() && !text.as_bytes().contains(&0) && text.len() <= 64)
        .map_or_else(|| NomUtcTimestamp::now().to_string(), str::to_owned);

    let mut dropped = Vec::new();
    let shell = sanitize_shell_entry(object.get("shell"), &mut dropped);
    let plugins = sanitize_plugin_entries(object.get("plugins"), &mut dropped, plugin_quota);

    Ok((
        StoredWorkspaceStateFile {
            plugins,
            schema_version: WORKSPACE_STATE_SCHEMA_VERSION,
            shell,
            updated_utc,
            vault_id: vault_id.to_owned(),
        },
        dropped,
    ))
}

/// Validates a Shell or plugin state entry against version, depth, NUL-byte, and byte-size caps.
///
/// # Errors
///
/// Returns [`CoreError::WorkspaceStateInvalidPayload`] or [`CoreError::WorkspaceStateTooLarge`].
pub(crate) fn validate_state_payload(
    version: u32,
    data: &JsonValue,
    max_bytes: usize,
) -> Result<(), CoreError> {
    if version == 0 {
        return Err(CoreError::WorkspaceStateInvalidPayload);
    }
    validate_json_depth_and_strings(data, MAX_WORKSPACE_STATE_JSON_DEPTH)?;
    let serialized_len = serde_json::to_string(data)
        .map_err(|_| CoreError::WorkspaceStateInvalidPayload)?
        .len();
    if serialized_len > max_bytes {
        return Err(CoreError::WorkspaceStateTooLarge {
            length: serialized_len,
            max_length: max_bytes,
        });
    }
    Ok(())
}

/// Parses one individual entry object (`{ version, data, updatedUtc? }`) under `max_bytes`.
fn parse_single_entry(raw: &JsonValue, max_bytes: usize) -> Option<WorkspaceStateEntry> {
    let object = raw.as_object()?;
    let version = object
        .get("version")
        .and_then(JsonValue::as_u64)
        .and_then(|value| u32::try_from(value).ok())?;
    let data = object.get("data")?.clone();
    validate_state_payload(version, &data, max_bytes).ok()?;
    let updated_utc = object
        .get("updatedUtc")
        .and_then(JsonValue::as_str)
        .filter(|text| !text.is_empty() && !text.as_bytes().contains(&0) && text.len() <= 64)
        .map(str::to_owned);
    Some(WorkspaceStateEntry {
        data,
        updated_utc,
        version,
    })
}

/// Sanitizes every plugin entry under `plugins`, dropping invalid or oversized slices individually.
fn sanitize_plugin_entries(
    raw_plugins: Option<&JsonValue>,
    dropped: &mut Vec<String>,
    plugin_quota: &dyn Fn(&str) -> usize,
) -> BTreeMap<String, WorkspaceStateEntry> {
    let mut sanitized = BTreeMap::new();
    let Some(value) = raw_plugins else {
        return sanitized;
    };
    if value.is_null() {
        return sanitized;
    }
    let Some(map) = value.as_object() else {
        dropped.push("plugins".to_owned());
        return sanitized;
    };
    collect_sanitized_plugin_map(map, &mut sanitized, dropped, plugin_quota);
    sanitized
}

/// Maps renamed legacy first-party plugin IDs to their canonical successor during state load.
const LEGACY_PLUGIN_ID_ALIASES: &[(&str, &str)] = &[("app-base", "app-docs"), ("pdf", "app-pdf")];

/// Resolves any renamed legacy plugin ID to its canonical key when no canonical entry already exists.
fn canonicalize_loaded_plugin_id<'a>(
    map: &JsonMap<String, JsonValue>,
    plugin_id: &'a str,
) -> Option<&'a str> {
    for (legacy_id, canonical_id) in LEGACY_PLUGIN_ID_ALIASES {
        if plugin_id == *legacy_id {
            return if map.contains_key(*canonical_id) {
                None
            } else {
                Some(*canonical_id)
            };
        }
    }
    Some(plugin_id)
}

/// Iterates `map` up to [`MAX_WORKSPACE_STATE_PLUGINS`] and validates each plugin slice individually.
fn collect_sanitized_plugin_map(
    map: &JsonMap<String, JsonValue>,
    sanitized: &mut BTreeMap<String, WorkspaceStateEntry>,
    dropped: &mut Vec<String>,
    plugin_quota: &dyn Fn(&str) -> usize,
) {
    for (raw_plugin_id, raw_entry) in map {
        if sanitized.len() >= MAX_WORKSPACE_STATE_PLUGINS {
            dropped.push("plugins_cap".to_owned());
            break;
        }
        if !is_valid_plugin_id(raw_plugin_id) {
            dropped.push("invalid_plugin_id".to_owned());
            continue;
        }
        let Some(canonical_id) = canonicalize_loaded_plugin_id(map, raw_plugin_id) else {
            continue;
        };
        let max_bytes = plugin_quota(canonical_id);
        if let Some(entry) = parse_single_entry(raw_entry, max_bytes) {
            sanitized.insert(canonical_id.to_owned(), entry);
        } else {
            dropped.push(format!("plugin:{canonical_id}"));
        }
    }
}

/// Sanitizes the optional `shell` entry, dropping only `shell` when malformed.
fn sanitize_shell_entry(
    raw_shell: Option<&JsonValue>,
    dropped: &mut Vec<String>,
) -> Option<WorkspaceStateEntry> {
    let value = raw_shell?;
    if value.is_null() {
        return None;
    }
    if let Some(entry) = parse_single_entry(value, MAX_SHELL_STATE_BYTES) {
        Some(entry)
    } else {
        dropped.push("shell".to_owned());
        None
    }
}

/// Checks JSON nesting depth and rejects embedded NUL bytes iteratively without recursion.
fn validate_json_depth_and_strings(root: &JsonValue, max_depth: usize) -> Result<(), CoreError> {
    let mut stack = vec![(root, 0_usize)];
    while let Some((current, depth)) = stack.pop() {
        if depth > max_depth {
            return Err(CoreError::WorkspaceStateInvalidPayload);
        }
        match current {
            JsonValue::String(text) => {
                if text.as_bytes().contains(&0) {
                    return Err(CoreError::WorkspaceStateInvalidPayload);
                }
            }
            JsonValue::Array(items) => {
                let next_depth = depth + 1;
                if next_depth > max_depth {
                    return Err(CoreError::WorkspaceStateInvalidPayload);
                }
                for item in items {
                    stack.push((item, next_depth));
                }
            }
            JsonValue::Object(entries) => {
                let next_depth = depth + 1;
                if next_depth > max_depth {
                    return Err(CoreError::WorkspaceStateInvalidPayload);
                }
                for (key, value) in entries {
                    if key.as_bytes().contains(&0) {
                        return Err(CoreError::WorkspaceStateInvalidPayload);
                    }
                    stack.push((value, next_depth));
                }
            }
            JsonValue::Null | JsonValue::Bool(_) | JsonValue::Number(_) => {}
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn parse_and_sanitize_envelope_drops_single_bad_plugin_while_preserving_healthy_entries() {
        let payload = json!({
            "schemaVersion": 1,
            "vaultId": "8pQr2mK4nV",
            "updatedUtc": "2026-12-21T20:00:00Z",
            "shell": {
                "version": 1,
                "updatedUtc": "2026-12-21T20:00:00Z",
                "data": { "activeViewportId": "nom-workspace" }
            },
            "plugins": {
                "app-docs": {
                    "version": 1,
                    "data": { "split": false }
                },
                "broken-plugin": {
                    "version": 0,
                    "data": { "bad": true }
                }
            }
        });
        let bytes = serde_json::to_vec(&payload).expect("serialize envelope");
        let (parsed, dropped) =
            parse_and_sanitize_envelope(&bytes, "8pQr2mK4nV", &|_| MAX_CORE_PLUGIN_STATE_BYTES)
                .expect("valid envelope");

        assert!(parsed.shell.is_some());
        assert!(parsed.plugins.contains_key("app-docs"));
        assert!(!parsed.plugins.contains_key("broken-plugin"));
        assert_eq!(dropped, vec!["plugin:broken-plugin".to_owned()]);
    }

    #[test]
    fn parse_and_sanitize_envelope_migrates_legacy_app_base_state_to_app_docs() {
        let legacy_payload = json!({
            "schemaVersion": 1,
            "vaultId": "8pQr2mK4nV",
            "updatedUtc": "2026-12-25T20:00:00Z",
            "plugins": {
                "app-base": {
                    "version": 3,
                    "data": { "active": "legacy" }
                },
                "pdf": {
                    "version": 1,
                    "data": { "windows": {} }
                }
            }
        });
        let legacy_bytes = serde_json::to_vec(&legacy_payload).expect("serialize legacy envelope");
        let (migrated, dropped) =
            parse_and_sanitize_envelope(&legacy_bytes, "8pQr2mK4nV", &|plugin_id| {
                if matches!(plugin_id, "app-docs" | "app-pdf") {
                    MAX_CORE_PLUGIN_STATE_BYTES
                } else {
                    MAX_EXTERNAL_PLUGIN_STATE_BYTES
                }
            })
            .expect("legacy envelope must migrate");
        assert_eq!(dropped, Vec::<String>::new());
        assert!(!migrated.plugins.contains_key("app-base"));
        assert!(!migrated.plugins.contains_key("pdf"));
        assert_eq!(
            migrated.plugins.get("app-docs").map(|entry| &entry.data),
            Some(&json!({ "active": "legacy" }))
        );
        assert_eq!(
            migrated.plugins.get("app-pdf").map(|entry| &entry.data),
            Some(&json!({ "windows": {} }))
        );

        let both_payload = json!({
            "schemaVersion": 1,
            "vaultId": "8pQr2mK4nV",
            "updatedUtc": "2026-12-25T20:00:00Z",
            "plugins": {
                "app-base": { "version": 3, "data": { "active": "old" } },
                "app-docs": { "version": 3, "data": { "active": "new" } }
            }
        });
        let both_bytes = serde_json::to_vec(&both_payload).expect("serialize both envelope");
        let (preserved, _) = parse_and_sanitize_envelope(&both_bytes, "8pQr2mK4nV", &|_| {
            MAX_CORE_PLUGIN_STATE_BYTES
        })
        .expect("canonical app-docs must win over legacy alias");
        assert_eq!(
            preserved.plugins.get("app-docs").map(|entry| &entry.data),
            Some(&json!({ "active": "new" }))
        );
    }

    #[test]
    fn parse_and_sanitize_envelope_enforces_per_plugin_quota_on_load() {
        let medium_blob = "a".repeat(MAX_EXTERNAL_PLUGIN_STATE_BYTES + 1024);
        let payload = json!({
            "schemaVersion": 1,
            "vaultId": "8pQr2mK4nV",
            "updatedUtc": "2026-12-21T20:00:00Z",
            "plugins": {
                "app-docs": {
                    "version": 1,
                    "data": { "blob": medium_blob }
                },
                "sample-ext": {
                    "version": 1,
                    "data": { "blob": medium_blob }
                }
            }
        });
        let bytes = serde_json::to_vec(&payload).expect("serialize envelope");
        let quota = |plugin_id: &str| {
            if plugin_id == "app-docs" {
                MAX_CORE_PLUGIN_STATE_BYTES
            } else {
                MAX_EXTERNAL_PLUGIN_STATE_BYTES
            }
        };
        let (parsed, dropped) =
            parse_and_sanitize_envelope(&bytes, "8pQr2mK4nV", &quota).expect("valid envelope");

        assert!(
            parsed.plugins.contains_key("app-docs"),
            "core plugin entry under 256 KiB must survive load"
        );
        assert!(
            !parsed.plugins.contains_key("sample-ext"),
            "external plugin entry over 64 KiB must be dropped on load"
        );
        assert_eq!(dropped, vec!["plugin:sample-ext".to_owned()]);
    }

    #[test]
    fn parse_and_sanitize_envelope_rejects_wrong_schema_and_mismatched_vault_id() {
        let wrong_schema = br#"{"schemaVersion":99,"vaultId":"8pQr2mK4nV"}"#;
        assert_eq!(
            parse_and_sanitize_envelope(wrong_schema, "8pQr2mK4nV", &|_| {
                MAX_CORE_PLUGIN_STATE_BYTES
            })
            .unwrap_err(),
            "unsupported_schema_version"
        );

        let wrong_vault = br#"{"schemaVersion":1,"vaultId":"1aBc2dEf3g"}"#;
        assert_eq!(
            parse_and_sanitize_envelope(wrong_vault, "8pQr2mK4nV", &|_| {
                MAX_CORE_PLUGIN_STATE_BYTES
            })
            .unwrap_err(),
            "vault_id_mismatch"
        );
    }

    #[test]
    fn validate_state_payload_rejects_excessive_depth_nul_bytes_and_oversized_values() {
        let mut nested = json!(true);
        for _ in 0..=MAX_WORKSPACE_STATE_JSON_DEPTH {
            nested = json!([nested]);
        }
        assert!(matches!(
            validate_state_payload(1, &nested, MAX_EXTERNAL_PLUGIN_STATE_BYTES),
            Err(CoreError::WorkspaceStateInvalidPayload)
        ));

        assert!(matches!(
            validate_state_payload(
                1,
                &json!({ "bad": "nul\0byte" }),
                MAX_EXTERNAL_PLUGIN_STATE_BYTES
            ),
            Err(CoreError::WorkspaceStateInvalidPayload)
        ));

        let big_string = "x".repeat(MAX_EXTERNAL_PLUGIN_STATE_BYTES + 1);
        assert!(matches!(
            validate_state_payload(
                1,
                &json!({ "blob": big_string }),
                MAX_EXTERNAL_PLUGIN_STATE_BYTES
            ),
            Err(CoreError::WorkspaceStateTooLarge { .. })
        ));
    }
}
