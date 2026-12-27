// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Shared wire DTOs and JSON value converters for `config.nom` snapshots and scopes.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::{Map as JsonMap, Value as JsonValue};
pub use stratomicon_core::{config_value_to_json, json_to_config_value};
use stratomicon_core::{ConfigScope, ConfigSnapshot, ConfigTier, ConfigValue, CoreError};

/// Serializable configuration scope selector targeting a module (`section`) or plugin (`plugin`),
/// with an optional storage tier (`"device"` or `"vault_local"`).
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigScopeDto {
    /// Scope kind (`"module"` or `"plugin"`).
    pub kind: String,
    /// Validated lowercase module or plugin identifier.
    pub name: String,
    /// Optional explicit storage tier (`"device"` or `"vault_local"`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tier: Option<String>,
}

impl ConfigScopeDto {
    /// Parses the optional `tier` selector into [`ConfigTier`], rejecting unknown or forbidden values.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::ConfigScopeForbidden`] for `"vault_shared"` or
    /// [`CoreError::ConfigInvalidScope`] for unrecognized tier strings.
    pub fn parse_tier(&self) -> Result<Option<ConfigTier>, CoreError> {
        let Some(raw) = self
            .tier
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
        else {
            return Ok(None);
        };
        match ConfigTier::from_token(raw) {
            Some(ConfigTier::VaultShared) => Err(CoreError::ConfigScopeForbidden),
            Some(tier) => Ok(Some(tier)),
            None => Err(CoreError::ConfigInvalidScope),
        }
    }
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

/// Converts a scoped option map into a sorted map of JSON values.
fn config_section_to_map(options: &BTreeMap<String, ConfigValue>) -> BTreeMap<String, JsonValue> {
    options
        .iter()
        .map(|(key, value)| (key.clone(), config_value_to_json(value)))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn config_scope_and_value_conversions_round_trip_and_reject_invalid_inputs() {
        assert_eq!(
            ConfigScope::try_from(ConfigScopeDto {
                kind: "module".to_owned(),
                name: "editor".to_owned(),
                tier: None,
            })
            .expect("module scope"),
            ConfigScope::Module("editor".to_owned())
        );
        assert_eq!(
            ConfigScope::try_from(ConfigScopeDto {
                kind: "section".to_owned(),
                name: "global".to_owned(),
                tier: None,
            })
            .expect("section alias"),
            ConfigScope::Module("global".to_owned())
        );
        let plugin_vault_local = ConfigScopeDto {
            kind: "plugin".to_owned(),
            name: "pdf".to_owned(),
            tier: Some("vault_local".to_owned()),
        };
        assert_eq!(
            plugin_vault_local.parse_tier().expect("vault_local tier"),
            Some(ConfigTier::VaultLocal)
        );
        assert_eq!(
            ConfigScope::try_from(plugin_vault_local).expect("plugin scope"),
            ConfigScope::Plugin("pdf".to_owned())
        );
        assert!(matches!(
            ConfigScopeDto {
                kind: "plugin".to_owned(),
                name: "pdf".to_owned(),
                tier: Some("vault_shared".to_owned()),
            }
            .parse_tier(),
            Err(CoreError::ConfigScopeForbidden)
        ));
        assert!(matches!(
            ConfigScopeDto {
                kind: "plugin".to_owned(),
                name: "pdf".to_owned(),
                tier: Some("bogus".to_owned()),
            }
            .parse_tier(),
            Err(CoreError::ConfigInvalidScope)
        ));
        assert!(matches!(
            ConfigScope::try_from(ConfigScopeDto {
                kind: "unknown".to_owned(),
                name: "editor".to_owned(),
                tier: None,
            }),
            Err(CoreError::ConfigInvalidScope)
        ));

        let mut section = BTreeMap::new();
        section.insert("flag".to_owned(), ConfigValue::Bool(true));
        section.insert("count".to_owned(), ConfigValue::Integer(4));
        section.insert("label".to_owned(), ConfigValue::String("auto".to_owned()));
        section.insert(
            "items".to_owned(),
            ConfigValue::StringList(vec!["a".to_owned(), "b".to_owned()]),
        );
        let json = config_section_to_json(&section);
        assert_eq!(json["flag"], JsonValue::Bool(true));
        assert_eq!(json["count"], JsonValue::from(4));
        assert_eq!(json["label"], JsonValue::String("auto".to_owned()));
        assert_eq!(
            json_to_config_value(&json["items"]).expect("string list"),
            ConfigValue::StringList(vec!["a".to_owned(), "b".to_owned()])
        );
        assert!(json_to_config_value(&JsonValue::Null).is_err());
    }
}
