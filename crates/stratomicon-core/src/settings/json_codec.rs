// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Bijective JSON codec for non-synced local settings buckets (`device` `settings.json` and
//! `vault_local` `vaults/<vault_id>/settings.json`) with strict prototype/secret/quota validation.

use std::collections::BTreeMap;

use serde_json::{Map as JsonMap, Value as JsonValue};
use stratomicon_library::{is_valid_entity_id, NomUtcTimestamp};

use crate::error::CoreError;

use super::registry::{is_bucket_allowed, validate_global_option};
use super::types::{
    is_forbidden_secret_key, is_valid_global_domain_name, is_valid_plugin_scope_name,
    is_valid_top_level_key, validate_scope_key, SettingsBucket, SettingsDocument, SettingsScope,
    SettingsValue, MAX_EXTERNAL_LOCAL_PLUGIN_BYTES, MAX_LOCAL_SETTINGS_FILE_BYTES,
    MAX_SETTINGS_KEYS_PER_SCOPE, MAX_SETTINGS_SCOPES, SETTINGS_JSON_SCHEMA_VERSION,
};

/// Validated in-memory representation of a local JSON settings file (`device` or `vault_local`).
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct StoredJsonSettings {
    /// Bucket represented by this file (`Device` or `VaultLocal`).
    pub(crate) bucket: SettingsBucket,
    /// Global Store domain maps stored in this bucket.
    pub(crate) global: BTreeMap<String, BTreeMap<String, SettingsValue>>,
    /// Isolated per-plugin maps stored in this bucket.
    pub(crate) plugins: BTreeMap<String, BTreeMap<String, SettingsValue>>,
    /// Latest UTC timestamp when this file was updated.
    pub(crate) updated_utc: String,
    /// Owning 10-character Base62 vault identifier (present iff `bucket == VaultLocal`).
    pub(crate) vault_id: Option<String>,
}

impl StoredJsonSettings {
    /// Creates an empty local JSON store for `Device`.
    #[must_use]
    pub(crate) fn new_device(now: NomUtcTimestamp) -> Self {
        Self {
            bucket: SettingsBucket::Device,
            global: BTreeMap::new(),
            plugins: BTreeMap::new(),
            updated_utc: now.to_string(),
            vault_id: None,
        }
    }

    /// Creates an empty local JSON store for `VaultLocal` bound to `vault_id`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::ConfigInvalidValue`] when `vault_id` is not a valid 10-char Base62 ID.
    pub(crate) fn new_vault_local(vault_id: &str, now: NomUtcTimestamp) -> Result<Self, CoreError> {
        if !is_valid_entity_id(vault_id) {
            return Err(CoreError::ConfigInvalidValue { line: 1 });
        }
        Ok(Self {
            bucket: SettingsBucket::VaultLocal,
            global: BTreeMap::new(),
            plugins: BTreeMap::new(),
            updated_utc: now.to_string(),
            vault_id: Some(vault_id.to_owned()),
        })
    }

    /// Applies permitted scopes and keys from this bucket onto `document`.
    pub(crate) fn apply_overlay(&self, document: &mut SettingsDocument) {
        for (domain, entries) in &self.global {
            let scope = SettingsScope::Global(domain.clone());
            let mut filtered = BTreeMap::new();
            for (key, value) in entries {
                if is_bucket_allowed(&scope, Some(key), self.bucket) {
                    filtered.insert(key.clone(), value.clone());
                }
            }
            document.overlay_scope(scope, &filtered);
        }
        for (plugin_id, entries) in &self.plugins {
            let scope = SettingsScope::Plugin(plugin_id.clone());
            document.overlay_scope(scope, entries);
        }
    }

    /// Enforces [`MAX_EXTERNAL_LOCAL_PLUGIN_BYTES`] on serialized JSON for one External plugin.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::ConfigValueTooLarge`] when the plugin's serialized slice exceeds the cap.
    pub(crate) fn enforce_external_plugin_quota(&self, plugin_id: &str) -> Result<(), CoreError> {
        let Some(entries) = self.plugins.get(plugin_id) else {
            return Ok(());
        };
        let encoded = serde_json::to_string(&scope_map_to_json(entries))
            .map_err(|_| CoreError::ConfigInvalidValue { line: 1 })?;
        if encoded.len() > MAX_EXTERNAL_LOCAL_PLUGIN_BYTES {
            return Err(CoreError::ConfigValueTooLarge {
                length: encoded.len(),
                max_length: MAX_EXTERNAL_LOCAL_PLUGIN_BYTES,
            });
        }
        Ok(())
    }

    /// Returns `true` when zero Global or Plugin entries remain in this bucket.
    #[must_use]
    pub(crate) fn is_empty(&self) -> bool {
        self.global.is_empty() && self.plugins.is_empty()
    }

    /// Parses and strictly validates raw UTF-8 JSON bytes for `expected_bucket` and optional `expected_vault_id`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on size, JSON syntax, schema version, tier, vault ID, or value violation.
    pub(crate) fn parse_bytes(
        bytes: &[u8],
        expected_bucket: SettingsBucket,
        expected_vault_id: Option<&str>,
    ) -> Result<Self, CoreError> {
        if expected_bucket == SettingsBucket::VaultShared {
            return Err(CoreError::ConfigScopeForbidden);
        }
        if bytes.len() > MAX_LOCAL_SETTINGS_FILE_BYTES {
            return Err(CoreError::ConfigFileTooLarge {
                length: bytes.len(),
                max_length: MAX_LOCAL_SETTINGS_FILE_BYTES,
            });
        }
        let root: JsonValue =
            serde_json::from_slice(bytes).map_err(|_| CoreError::ConfigInvalidValue { line: 1 })?;
        let Some(object) = root.as_object() else {
            return Err(CoreError::ConfigInvalidValue { line: 1 });
        };
        for key in object.keys() {
            if !matches!(
                key.as_str(),
                "global" | "plugins" | "schemaVersion" | "tier" | "updatedUtc" | "vaultId"
            ) {
                return Err(CoreError::ConfigInvalidKey);
            }
        }
        let schema_version = object
            .get("schemaVersion")
            .and_then(JsonValue::as_u64)
            .and_then(|value| u32::try_from(value).ok());
        if schema_version != Some(SETTINGS_JSON_SCHEMA_VERSION) {
            return Err(CoreError::ConfigInvalidValue { line: 1 });
        }
        let parsed_bucket = object
            .get("tier")
            .and_then(JsonValue::as_str)
            .and_then(SettingsBucket::from_token)
            .ok_or(CoreError::ConfigInvalidValue { line: 1 })?;
        if parsed_bucket != expected_bucket {
            return Err(CoreError::ConfigInvalidValue { line: 1 });
        }
        let vault_id = match (expected_bucket, object.get("vaultId")) {
            (SettingsBucket::Device, None) => None,
            (SettingsBucket::VaultLocal, Some(JsonValue::String(id)))
                if is_valid_entity_id(id)
                    && expected_vault_id.is_none_or(|expected| expected == id.as_str()) =>
            {
                Some(id.clone())
            }
            _ => return Err(CoreError::ConfigInvalidValue { line: 1 }),
        };
        let updated_utc = object
            .get("updatedUtc")
            .and_then(JsonValue::as_str)
            .filter(|text| !text.is_empty() && text.len() <= 64 && !text.as_bytes().contains(&0))
            .ok_or(CoreError::ConfigInvalidValue { line: 1 })?
            .to_owned();

        let global = parse_global_section(object.get("global"), expected_bucket)?;
        let plugins = parse_plugins_section(object.get("plugins"), expected_bucket)?;
        if global.len().saturating_add(plugins.len()) > MAX_SETTINGS_SCOPES {
            return Err(CoreError::ConfigMaxScopesExceeded {
                max_scopes: MAX_SETTINGS_SCOPES,
            });
        }
        Ok(Self {
            bucket: expected_bucket,
            global,
            plugins,
            updated_utc,
            vault_id,
        })
    }

    /// Reads all options stored directly inside this bucket for `scope`.
    #[must_use]
    pub(crate) fn read_scope(&self, scope: &SettingsScope) -> BTreeMap<String, SettingsValue> {
        match scope {
            SettingsScope::Global(domain) => self.global.get(domain).cloned().unwrap_or_default(),
            SettingsScope::Plugin(plugin_id) => {
                self.plugins.get(plugin_id).cloned().unwrap_or_default()
            }
        }
    }

    /// Removes one key from `scope`, pruning empty scope maps.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when `scope` or `key` fails validation.
    pub(crate) fn remove_key(
        &mut self,
        scope: &SettingsScope,
        key: &str,
        now: NomUtcTimestamp,
    ) -> Result<bool, CoreError> {
        validate_scope_key(scope, key)?;
        let removed = match scope {
            SettingsScope::Global(domain) => {
                let removed = self
                    .global
                    .get_mut(domain)
                    .and_then(|map| map.remove(key))
                    .is_some();
                if self.global.get(domain).is_some_and(BTreeMap::is_empty) {
                    self.global.remove(domain);
                }
                removed
            }
            SettingsScope::Plugin(plugin_id) => {
                let removed = self
                    .plugins
                    .get_mut(plugin_id)
                    .and_then(|map| map.remove(key))
                    .is_some();
                if self.plugins.get(plugin_id).is_some_and(BTreeMap::is_empty) {
                    self.plugins.remove(plugin_id);
                }
                removed
            }
        };
        if removed {
            self.updated_utc = now.to_string();
        }
        Ok(removed)
    }

    /// Clears every entry stored under `scope` in this bucket.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::ConfigInvalidScope`] when `scope` is invalid.
    pub(crate) fn reset_scope(
        &mut self,
        scope: &SettingsScope,
        now: NomUtcTimestamp,
    ) -> Result<Vec<String>, CoreError> {
        scope.validate()?;
        let removed = match scope {
            SettingsScope::Global(domain) => self.global.remove(domain),
            SettingsScope::Plugin(plugin_id) => self.plugins.remove(plugin_id),
        };
        let Some(entries) = removed else {
            return Ok(Vec::new());
        };
        self.updated_utc = now.to_string();
        Ok(entries.into_keys().collect())
    }

    /// Validates and sets `key = value` inside `scope`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when bounds, key grammar, domain validation, or tier rules fail.
    pub(crate) fn set_key(
        &mut self,
        scope: &SettingsScope,
        key: &str,
        value: SettingsValue,
        now: NomUtcTimestamp,
    ) -> Result<(), CoreError> {
        validate_scope_key(scope, key)?;
        if !is_bucket_allowed(scope, Some(key), self.bucket) {
            return Err(CoreError::ConfigScopeForbidden);
        }
        value.validate_for_bucket(self.bucket)?;
        if let SettingsScope::Global(domain) = scope {
            validate_global_option(domain, key, &value)?;
        }

        let current_scope_count = self.global.len().saturating_add(self.plugins.len());
        match scope {
            SettingsScope::Global(domain) => {
                if !self.global.contains_key(domain) && current_scope_count >= MAX_SETTINGS_SCOPES {
                    return Err(CoreError::ConfigMaxScopesExceeded {
                        max_scopes: MAX_SETTINGS_SCOPES,
                    });
                }
                let entries = self.global.entry(domain.clone()).or_default();
                if !entries.contains_key(key) && entries.len() >= MAX_SETTINGS_KEYS_PER_SCOPE {
                    return Err(CoreError::ConfigMaxOptionsExceeded {
                        max_options: MAX_SETTINGS_KEYS_PER_SCOPE,
                    });
                }
                entries.insert(key.to_owned(), value);
            }
            SettingsScope::Plugin(plugin_id) => {
                if !self.plugins.contains_key(plugin_id)
                    && current_scope_count >= MAX_SETTINGS_SCOPES
                {
                    return Err(CoreError::ConfigMaxScopesExceeded {
                        max_scopes: MAX_SETTINGS_SCOPES,
                    });
                }
                let entries = self.plugins.entry(plugin_id.clone()).or_default();
                if !entries.contains_key(key) && entries.len() >= MAX_SETTINGS_KEYS_PER_SCOPE {
                    return Err(CoreError::ConfigMaxOptionsExceeded {
                        max_options: MAX_SETTINGS_KEYS_PER_SCOPE,
                    });
                }
                entries.insert(key.to_owned(), value);
            }
        }
        self.updated_utc = now.to_string();
        Ok(())
    }

    /// Serializes this bucket into canonical pretty-printed UTF-8 JSON with trailing newline,
    /// enforcing [`MAX_LOCAL_SETTINGS_FILE_BYTES`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::ConfigFileTooLarge`] or [`CoreError::ConfigInvalidValue`].
    pub(crate) fn to_bounded_json(&self) -> Result<String, CoreError> {
        let mut root = JsonMap::with_capacity(6);
        let mut global_map = JsonMap::with_capacity(self.global.len());
        for (domain, entries) in &self.global {
            global_map.insert(domain.clone(), scope_map_to_json(entries));
        }
        let mut plugins_map = JsonMap::with_capacity(self.plugins.len());
        for (plugin_id, entries) in &self.plugins {
            plugins_map.insert(plugin_id.clone(), scope_map_to_json(entries));
        }
        root.insert("global".to_owned(), JsonValue::Object(global_map));
        root.insert("plugins".to_owned(), JsonValue::Object(plugins_map));
        root.insert(
            "schemaVersion".to_owned(),
            JsonValue::from(SETTINGS_JSON_SCHEMA_VERSION),
        );
        root.insert(
            "tier".to_owned(),
            JsonValue::String(self.bucket.as_str().to_owned()),
        );
        root.insert(
            "updatedUtc".to_owned(),
            JsonValue::String(self.updated_utc.clone()),
        );
        if let Some(ref vault_id) = self.vault_id {
            root.insert("vaultId".to_owned(), JsonValue::String(vault_id.clone()));
        }
        let mut serialized = serde_json::to_string_pretty(&JsonValue::Object(root))
            .map_err(|_| CoreError::ConfigInvalidValue { line: 1 })?;
        serialized.push('\n');
        if serialized.len() > MAX_LOCAL_SETTINGS_FILE_BYTES {
            return Err(CoreError::ConfigFileTooLarge {
                length: serialized.len(),
                max_length: MAX_LOCAL_SETTINGS_FILE_BYTES,
            });
        }
        Ok(serialized)
    }
}

/// Parses the optional `"global"` map from a local JSON settings file.
fn parse_global_section(
    raw: Option<&JsonValue>,
    bucket: SettingsBucket,
) -> Result<BTreeMap<String, BTreeMap<String, SettingsValue>>, CoreError> {
    let Some(section_val) = raw else {
        return Ok(BTreeMap::new());
    };
    let Some(domains_map) = section_val.as_object() else {
        return Err(CoreError::ConfigInvalidValue { line: 1 });
    };
    if domains_map.len() > MAX_SETTINGS_SCOPES {
        return Err(CoreError::ConfigMaxScopesExceeded {
            max_scopes: MAX_SETTINGS_SCOPES,
        });
    }
    let mut parsed = BTreeMap::new();
    for (domain, raw_entries) in domains_map {
        if !is_valid_global_domain_name(domain) {
            return Err(CoreError::ConfigInvalidScope);
        }
        let scope = SettingsScope::Global(domain.clone());
        let Some(entries_map) = raw_entries.as_object() else {
            return Err(CoreError::ConfigInvalidValue { line: 1 });
        };
        if entries_map.len() > MAX_SETTINGS_KEYS_PER_SCOPE {
            return Err(CoreError::ConfigMaxOptionsExceeded {
                max_options: MAX_SETTINGS_KEYS_PER_SCOPE,
            });
        }
        let mut domain_entries = BTreeMap::new();
        for (key, raw_value) in entries_map {
            validate_scope_key(&scope, key)?;
            if !is_bucket_allowed(&scope, Some(key), bucket) {
                continue;
            }
            let value = SettingsValue::from_json_value(raw_value, bucket)?;
            validate_global_option(domain, key, &value)?;
            domain_entries.insert(key.clone(), value);
        }
        if !domain_entries.is_empty() {
            parsed.insert(domain.clone(), domain_entries);
        }
    }
    Ok(parsed)
}

/// Parses the optional `"plugins"` map from a local JSON settings file.
fn parse_plugins_section(
    raw: Option<&JsonValue>,
    bucket: SettingsBucket,
) -> Result<BTreeMap<String, BTreeMap<String, SettingsValue>>, CoreError> {
    let Some(section_val) = raw else {
        return Ok(BTreeMap::new());
    };
    let Some(plugins_map) = section_val.as_object() else {
        return Err(CoreError::ConfigInvalidValue { line: 1 });
    };
    if plugins_map.len() > MAX_SETTINGS_SCOPES {
        return Err(CoreError::ConfigMaxScopesExceeded {
            max_scopes: MAX_SETTINGS_SCOPES,
        });
    }
    let mut parsed = BTreeMap::new();
    for (plugin_id, raw_entries) in plugins_map {
        if !is_valid_plugin_scope_name(plugin_id) {
            return Err(CoreError::ConfigInvalidScope);
        }
        let Some(entries_map) = raw_entries.as_object() else {
            return Err(CoreError::ConfigInvalidValue { line: 1 });
        };
        if entries_map.len() > MAX_SETTINGS_KEYS_PER_SCOPE {
            return Err(CoreError::ConfigMaxOptionsExceeded {
                max_options: MAX_SETTINGS_KEYS_PER_SCOPE,
            });
        }
        let mut plugin_entries = BTreeMap::new();
        for (key, raw_value) in entries_map {
            if !is_valid_top_level_key(key) || is_forbidden_secret_key(key) {
                return Err(CoreError::ConfigInvalidKey);
            }
            let value = SettingsValue::from_json_value(raw_value, bucket)?;
            plugin_entries.insert(key.clone(), value);
        }
        if !plugin_entries.is_empty() {
            parsed.insert(plugin_id.clone(), plugin_entries);
        }
    }
    Ok(parsed)
}

/// Serializes one scope map into a deterministic [`JsonValue::Object`].
#[must_use]
fn scope_map_to_json(entries: &BTreeMap<String, SettingsValue>) -> JsonValue {
    let mut object = JsonMap::with_capacity(entries.len());
    for (key, value) in entries {
        object.insert(key.clone(), value.to_json_value());
    }
    JsonValue::Object(object)
}
