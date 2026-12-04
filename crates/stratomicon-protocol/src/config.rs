// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Shared wire DTOs and JSON value converters for `config.nom` snapshots and scopes.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::{Map as JsonMap, Value as JsonValue};
use stratomicon_core::{ConfigScope, ConfigSnapshot, ConfigValue, CoreError};

/// Serializable configuration scope selector targeting a module (`section`) or plugin (`plugin`).
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigScopeDto {
    /// Scope kind (`"module"` or `"plugin"`).
    pub kind: String,
    /// Validated lowercase module or plugin identifier.
    pub name: String,
}

impl TryFrom<ConfigScopeDto> for ConfigScope {
    type Error = CoreError;

    fn try_from(dto: ConfigScopeDto) -> Result<Self, Self::Error> {
        match dto.kind.trim() {
            "module" | "section" => Self::module(dto.name),
            "plugin" => Self::plugin(dto.name),
            _ => Err(CoreError::ConfigInvalidScope),
        }
    }
}

/// Complete serialized `config.nom` snapshot transferred across IPC and HTTP boundaries.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigSnapshotDto {
    /// Active on-disk `config.nom` file path, when attached.
    pub config_path: Option<String>,
    /// Module-scoped options keyed by module name (`global`, `core`, `server`, ...).
    pub modules: BTreeMap<String, BTreeMap<String, JsonValue>>,
    /// Plugin-scoped options keyed by plugin identifier (`pdf`, ...).
    pub plugins: BTreeMap<String, BTreeMap<String, JsonValue>>,
    /// Canonical plain-text `config.nom` representation.
    pub raw_nom: String,
}

impl From<ConfigSnapshot> for ConfigSnapshotDto {
    fn from(snapshot: ConfigSnapshot) -> Self {
        let mut modules = BTreeMap::new();
        let mut plugins = BTreeMap::new();
        for (scope, options) in snapshot.document.sections() {
            let mapped = config_section_to_map(options);
            match scope {
                ConfigScope::Module(name) => {
                    modules.insert(name.clone(), mapped);
                }
                ConfigScope::Plugin(plugin_id) => {
                    plugins.insert(plugin_id.clone(), mapped);
                }
            }
        }
        Self {
            config_path: snapshot.config_path,
            modules,
            plugins,
            raw_nom: snapshot.raw_nom,
        }
    }
}

/// Converts a typed [`ConfigValue`] map into a JSON object value.
#[must_use]
pub fn config_section_to_json(options: &BTreeMap<String, ConfigValue>) -> JsonValue {
    let mut map = JsonMap::with_capacity(options.len());
    for (key, value) in options {
        map.insert(key.clone(), config_value_to_json(value));
    }
    JsonValue::Object(map)
}

/// Converts a typed [`ConfigValue`] into a JSON scalar or string array.
#[must_use]
pub fn config_value_to_json(value: &ConfigValue) -> JsonValue {
    match value {
        ConfigValue::Bool(flag) => JsonValue::Bool(*flag),
        ConfigValue::Integer(number) => JsonValue::from(*number),
        ConfigValue::String(text) => JsonValue::String(text.clone()),
        ConfigValue::StringList(items) => JsonValue::Array(
            items
                .iter()
                .map(|item| JsonValue::String(item.clone()))
                .collect(),
        ),
    }
}

/// Parses a JSON value into a validated [`ConfigValue`].
///
/// # Errors
///
/// Returns [`CoreError::ConfigInvalidValue`] for unsupported JSON shapes.
pub fn json_to_config_value(value: &JsonValue) -> Result<ConfigValue, CoreError> {
    match value {
        JsonValue::Bool(flag) => Ok(ConfigValue::Bool(*flag)),
        JsonValue::Number(number) => number
            .as_i64()
            .map(ConfigValue::Integer)
            .ok_or(CoreError::ConfigInvalidValue { line: 1 }),
        JsonValue::String(text) => Ok(ConfigValue::String(text.clone())),
        JsonValue::Array(items) => {
            let mut strings = Vec::with_capacity(items.len());
            for item in items {
                let text = item
                    .as_str()
                    .ok_or(CoreError::ConfigInvalidValue { line: 1 })?;
                strings.push(text.to_owned());
            }
            Ok(ConfigValue::StringList(strings))
        }
        JsonValue::Null | JsonValue::Object(_) => Err(CoreError::ConfigInvalidValue { line: 1 }),
    }
}

/// Converts a scoped option map into a sorted map of JSON values.
fn config_section_to_map(options: &BTreeMap<String, ConfigValue>) -> BTreeMap<String, JsonValue> {
    let mut mapped = BTreeMap::new();
    for (key, value) in options {
        mapped.insert(key.clone(), config_value_to_json(value));
    }
    mapped
}
