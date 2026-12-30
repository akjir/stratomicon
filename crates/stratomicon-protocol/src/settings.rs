// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Shared wire DTOs and JSON value converters for Stratomicon's unified three-tier Settings Store.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value as JsonValue;
pub use stratomicon_core::{json_to_settings_value, settings_value_to_json};
use stratomicon_core::{
    CoreApi, CoreError, SettingsBucket, SettingsDocument, SettingsReadResult, SettingsReadView,
    SettingsScope, SettingsScopeSnapshot, SettingsSnapshot, SettingsValue,
};

/// Wire request DTO for reading one key or a full scope on behalf of an active plugin (`settings:read`).
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginSettingsGetRequestDto {
    /// Optional specific option key; omit to read the entire scope.
    #[serde(default)]
    pub key: Option<String>,
    /// Verified canonical identifier of the calling plugin.
    pub plugin_id: String,
    /// Target Global domain or Plugin namespace.
    pub scope: SettingsScopeDto,
    /// Optional read view (`"effective"`, `"device"`, `"vault_local"`, or `"vault_shared"`).
    #[serde(default)]
    pub view: Option<String>,
}

/// Wire request DTO for removing one key inside a plugin's writable scope (`settings:write`).
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginSettingsRemoveRequestDto {
    /// Explicit physical storage bucket (`"device"`, `"vault_local"`, or `"vault_shared"`).
    pub bucket: String,
    /// Optional active vault lifecycle epoch rejecting stale in-flight writes after a vault switch.
    #[serde(default)]
    pub expected_vault_epoch: Option<u64>,
    /// Target option key to remove from `bucket`.
    pub key: String,
    /// Verified canonical identifier of the calling plugin.
    pub plugin_id: String,
    /// Target Global domain or Plugin namespace.
    pub scope: SettingsScopeDto,
}

/// Wire request DTO for atomically applying a batch of set and remove entries on behalf of a plugin (`settings:write`).
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginSettingsSetBatchRequestDto {
    /// Explicit physical storage bucket (`"device"`, `"vault_local"`, or `"vault_shared"`).
    pub bucket: String,
    /// Ordered batch of set and remove updates applied atomically.
    pub entries: Vec<SettingsBatchEntryDto>,
    /// Optional active vault lifecycle epoch rejecting stale in-flight writes after a vault switch.
    #[serde(default)]
    pub expected_vault_epoch: Option<u64>,
    /// Verified canonical identifier of the calling plugin.
    pub plugin_id: String,
    /// Target Global domain or Plugin namespace.
    pub scope: SettingsScopeDto,
}

/// Wire request DTO for setting one key inside a plugin's writable scope (`settings:write`).
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginSettingsSetRequestDto {
    /// Explicit physical storage bucket (`"device"`, `"vault_local"`, or `"vault_shared"`).
    pub bucket: String,
    /// Optional active vault lifecycle epoch rejecting stale in-flight writes after a vault switch.
    #[serde(default)]
    pub expected_vault_epoch: Option<u64>,
    /// Target option key inside `scope`.
    pub key: String,
    /// Verified canonical identifier of the calling plugin.
    pub plugin_id: String,
    /// Target Global domain or Plugin namespace.
    pub scope: SettingsScopeDto,
    /// JSON value converted to a validated `SettingsValue` for `bucket`.
    pub value: JsonValue,
}

/// Single entry inside a batch settings mutation request.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsBatchEntryDto {
    /// Target option key inside the batch's scope.
    pub key: String,
    /// When `Some(true)`, removes `key` from the target bucket.
    #[serde(default)]
    pub remove: Option<bool>,
    /// New JSON value when setting `key` (`None` or `Some(JsonValue::Null)` removes `key`).
    #[serde(default)]
    pub value: Option<JsonValue>,
}

/// Wire request DTO for reading one key or a full scope as Host or MCP.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsGetRequestDto {
    /// Optional specific option key; omit to read the entire scope.
    #[serde(default)]
    pub key: Option<String>,
    /// Target Global domain or Plugin namespace.
    pub scope: SettingsScopeDto,
    /// Optional read view (`"effective"`, `"device"`, `"vault_local"`, or `"vault_shared"`).
    #[serde(default)]
    pub view: Option<String>,
}

/// Wire response DTO returned by single-key or full-scope settings reads.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsReadResultDto {
    /// All key-value entries in the requested scope when reading a whole scope (`key == None`).
    pub entries: BTreeMap<String, JsonValue>,
    /// Single value when reading a specific key (`key == Some(...)`).
    pub value: Option<JsonValue>,
    /// Read view used to answer the query (`"effective"`, `"device"`, `"vault_local"`, or `"vault_shared"`).
    pub view: String,
}

impl SettingsReadResultDto {
    /// Projects a core [`SettingsReadResult`] into its camelCase wire representation.
    #[must_use]
    pub fn from_core(result: &SettingsReadResult) -> Self {
        Self {
            entries: settings_entries_to_json_map(&result.entries),
            value: result.value.as_ref().map(settings_value_to_json),
            view: settings_read_view_as_str(result.view).to_owned(),
        }
    }
}

impl From<SettingsReadResult> for SettingsReadResultDto {
    fn from(result: SettingsReadResult) -> Self {
        Self::from_core(&result)
    }
}

/// Wire request DTO for removing one key from a scope and bucket as Host.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsRemoveRequestDto {
    /// Explicit physical storage bucket (`"device"`, `"vault_local"`, or `"vault_shared"`).
    pub bucket: String,
    /// Optional active vault lifecycle epoch rejecting stale in-flight writes after a vault switch.
    #[serde(default)]
    pub expected_vault_epoch: Option<u64>,
    /// Target option key to remove from `bucket`.
    pub key: String,
    /// Target Global domain or Plugin namespace.
    pub scope: SettingsScopeDto,
}

/// Wire request DTO for clearing all keys inside a scope and bucket as Host.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsResetScopeRequestDto {
    /// Explicit physical storage bucket (`"device"`, `"vault_local"`, or `"vault_shared"`).
    pub bucket: String,
    /// Optional active vault lifecycle epoch rejecting stale in-flight writes after a vault switch.
    #[serde(default)]
    pub expected_vault_epoch: Option<u64>,
    /// Target Global domain or Plugin namespace to clear in `bucket`.
    pub scope: SettingsScopeDto,
}

/// Serializable settings scope selector targeting a Global domain (`"global"`) or Plugin namespace (`"plugin"`).
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsScopeDto {
    /// Scope kind (`"global"` or `"plugin"`).
    pub kind: String,
    /// Validated lowercase Global Store domain name or canonical plugin identifier.
    pub name: String,
}

impl SettingsScopeDto {
    /// Projects a core [`SettingsScope`] into its wire DTO form.
    #[must_use]
    pub fn from_core(scope: &SettingsScope) -> Self {
        Self {
            kind: scope.kind_str().to_owned(),
            name: scope.name().to_owned(),
        }
    }

    /// Validates and converts this wire DTO into a core [`SettingsScope`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::ConfigInvalidScope`] when `kind` is not `"global"` or `"plugin"` or
    /// when `name` fails domain/plugin identifier validation.
    pub fn into_core(self) -> Result<SettingsScope, CoreError> {
        match self.kind.trim() {
            "global" => SettingsScope::global(self.name),
            "plugin" => SettingsScope::plugin(self.name),
            _ => Err(CoreError::ConfigInvalidScope),
        }
    }
}

impl From<&SettingsScope> for SettingsScopeDto {
    fn from(scope: &SettingsScope) -> Self {
        Self::from_core(scope)
    }
}

impl From<SettingsScope> for SettingsScopeDto {
    fn from(scope: SettingsScope) -> Self {
        Self::from_core(&scope)
    }
}

impl TryFrom<SettingsScopeDto> for SettingsScope {
    type Error = CoreError;

    fn try_from(dto: SettingsScopeDto) -> Result<Self, Self::Error> {
        dto.into_core()
    }
}

/// Wire snapshot returned after mutating a scope inside one physical storage bucket.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsScopeSnapshotDto {
    /// Storage bucket modified (`"device"`, `"vault_local"`, or `"vault_shared"`).
    pub bucket: String,
    /// Raw key-value entries currently stored in `bucket` for `scope`.
    pub bucket_entries: BTreeMap<String, JsonValue>,
    /// Effective resolved key-value entries for `scope` across all active tiers.
    pub effective_entries: BTreeMap<String, JsonValue>,
    /// Target scope mutated.
    pub scope: SettingsScopeDto,
}

impl SettingsScopeSnapshotDto {
    /// Projects a core [`SettingsScopeSnapshot`] into its camelCase wire representation.
    #[must_use]
    pub fn from_core(snapshot: &SettingsScopeSnapshot) -> Self {
        Self {
            bucket: snapshot.bucket.as_str().to_owned(),
            bucket_entries: settings_entries_to_json_map(&snapshot.bucket_entries),
            effective_entries: settings_entries_to_json_map(&snapshot.effective_entries),
            scope: SettingsScopeDto::from_core(&snapshot.scope),
        }
    }
}

impl From<SettingsScopeSnapshot> for SettingsScopeSnapshotDto {
    fn from(snapshot: SettingsScopeSnapshot) -> Self {
        Self::from_core(&snapshot)
    }
}

/// Wire request DTO for atomically applying a batch of set and remove entries as Host.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsSetBatchRequestDto {
    /// Explicit physical storage bucket (`"device"`, `"vault_local"`, or `"vault_shared"`).
    pub bucket: String,
    /// Ordered batch of set and remove updates applied atomically.
    pub entries: Vec<SettingsBatchEntryDto>,
    /// Optional active vault lifecycle epoch rejecting stale in-flight writes after a vault switch.
    #[serde(default)]
    pub expected_vault_epoch: Option<u64>,
    /// Target Global domain or Plugin namespace.
    pub scope: SettingsScopeDto,
}

/// Wire request DTO for setting one key inside a scope and bucket as Host.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsSetRequestDto {
    /// Explicit physical storage bucket (`"device"`, `"vault_local"`, or `"vault_shared"`).
    pub bucket: String,
    /// Optional active vault lifecycle epoch rejecting stale in-flight writes after a vault switch.
    #[serde(default)]
    pub expected_vault_epoch: Option<u64>,
    /// Target option key inside `scope`.
    pub key: String,
    /// Target Global domain or Plugin namespace.
    pub scope: SettingsScopeDto,
    /// JSON value converted to a validated `SettingsValue` for `bucket`.
    pub value: JsonValue,
}

/// Complete multi-tier settings snapshot transferred across IPC, HTTP, and MCP boundaries.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsSnapshotDto {
    /// Raw `device` tier entries stored in `<app_local_data_dir>/settings.json`.
    pub device: SettingsTierSnapshotDto,
    /// Active local `device` `settings.json` path when persistence is attached.
    pub device_path: Option<String>,
    /// Resolved effective settings across defaults, `device`, `vault_shared`, and `vault_local`.
    pub effective: SettingsTierSnapshotDto,
    /// Raw `vault_local` tier entries when a vault is open.
    pub vault_local: Option<SettingsTierSnapshotDto>,
    /// Active `vault_local` `settings.json` path when a vault is open.
    pub vault_local_path: Option<String>,
    /// Raw `vault_shared` tier entries when a vault is open.
    pub vault_shared: Option<SettingsTierSnapshotDto>,
    /// Active `vault_shared` `<vault>/.stratomicon/config.nom` path when a vault is open.
    pub vault_shared_path: Option<String>,
    /// Optional non-fatal diagnostic code when `<vault>/.stratomicon/config.nom` failed to load.
    pub vault_shared_warning: Option<String>,
}

impl SettingsSnapshotDto {
    /// Projects a core [`SettingsSnapshot`] into its camelCase wire representation.
    #[must_use]
    pub fn from_core(snapshot: &SettingsSnapshot) -> Self {
        Self {
            device: SettingsTierSnapshotDto::default(),
            device_path: snapshot.device_path.clone(),
            effective: SettingsTierSnapshotDto::from_document(&snapshot.effective),
            vault_local: None,
            vault_local_path: snapshot.vault_local_path.clone(),
            vault_shared: None,
            vault_shared_path: snapshot.vault_shared_path.clone(),
            vault_shared_warning: snapshot.vault_shared_warning.clone(),
        }
    }

    /// Projects a core [`SettingsSnapshot`] alongside per-bucket tier layers queried from [`CoreApi`].
    #[must_use]
    pub(crate) fn from_core_with_api(core: &CoreApi, snapshot: &SettingsSnapshot) -> Self {
        let mut device = SettingsTierSnapshotDto::default();
        let mut vault_local = SettingsTierSnapshotDto::default();
        let mut vault_shared = SettingsTierSnapshotDto::default();

        for scope in snapshot.effective.scopes().keys() {
            if let Ok(result) = core.settings_get(
                scope,
                None,
                SettingsReadView::Bucket(SettingsBucket::Device),
            ) {
                if !result.entries.is_empty() {
                    device.insert_scope(scope, settings_entries_to_json_map(&result.entries));
                }
            }
            if let Ok(result) = core.settings_get(
                scope,
                None,
                SettingsReadView::Bucket(SettingsBucket::VaultLocal),
            ) {
                if !result.entries.is_empty() {
                    vault_local.insert_scope(scope, settings_entries_to_json_map(&result.entries));
                }
            }
            if let Ok(result) = core.settings_get(
                scope,
                None,
                SettingsReadView::Bucket(SettingsBucket::VaultShared),
            ) {
                if !result.entries.is_empty() {
                    vault_shared.insert_scope(scope, settings_entries_to_json_map(&result.entries));
                }
            }
        }

        let vault_local_layer =
            (snapshot.vault_local_path.is_some() || !vault_local.is_empty()).then_some(vault_local);
        let vault_shared_layer = (snapshot.vault_shared_path.is_some() || !vault_shared.is_empty())
            .then_some(vault_shared);

        Self {
            device,
            device_path: snapshot.device_path.clone(),
            effective: SettingsTierSnapshotDto::from_document(&snapshot.effective),
            vault_local: vault_local_layer,
            vault_local_path: snapshot.vault_local_path.clone(),
            vault_shared: vault_shared_layer,
            vault_shared_path: snapshot.vault_shared_path.clone(),
            vault_shared_warning: snapshot.vault_shared_warning.clone(),
        }
    }
}

impl From<SettingsSnapshot> for SettingsSnapshotDto {
    fn from(snapshot: SettingsSnapshot) -> Self {
        Self::from_core(&snapshot)
    }
}

/// Global and plugin settings maps belonging to one tier or the resolved effective view.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsTierSnapshotDto {
    /// Global Store domain maps keyed by domain identifier (`app`, `core`, `editor`, ...).
    pub global: BTreeMap<String, BTreeMap<String, JsonValue>>,
    /// Isolated per-plugin settings maps keyed by canonical plugin identifier.
    pub plugins: BTreeMap<String, BTreeMap<String, JsonValue>>,
}

impl SettingsTierSnapshotDto {
    /// Converts a resolved [`SettingsDocument`] into sorted Global and Plugin JSON maps.
    #[must_use]
    pub fn from_document(document: &SettingsDocument) -> Self {
        let mut snapshot = Self::default();
        for (scope, entries) in document.scopes() {
            snapshot.insert_scope(scope, settings_entries_to_json_map(entries));
        }
        snapshot
    }

    /// Inserts one scope's converted JSON entries into either `global` or `plugins`.
    pub(crate) fn insert_scope(
        &mut self,
        scope: &SettingsScope,
        entries: BTreeMap<String, JsonValue>,
    ) {
        match scope {
            SettingsScope::Global(domain) => {
                self.global.insert(domain.clone(), entries);
            }
            SettingsScope::Plugin(plugin_id) => {
                self.plugins.insert(plugin_id.clone(), entries);
            }
        }
    }

    /// Returns `true` when neither Global nor Plugin maps contain any scope entries.
    #[must_use]
    pub(crate) fn is_empty(&self) -> bool {
        self.global.is_empty() && self.plugins.is_empty()
    }
}

/// Converts wire batch entries into typed core `(key, Option<SettingsValue>)` pairs for `bucket`.
///
/// Entries with `remove == Some(true)`, `value == None`, or `value == Some(JsonValue::Null)` map
/// to `None` (removal); all other entries are strictly validated via [`json_to_settings_value`].
///
/// # Errors
///
/// Returns [`CoreError`] when any set value fails type, bound, key-hygiene, or bucket validation.
pub fn convert_settings_batch_entries(
    entries: Vec<SettingsBatchEntryDto>,
    bucket: SettingsBucket,
) -> Result<Vec<(String, Option<SettingsValue>)>, CoreError> {
    let mut converted = Vec::with_capacity(entries.len());
    for entry in entries {
        if entry.remove == Some(true) {
            converted.push((entry.key, None));
            continue;
        }
        match entry.value {
            None | Some(JsonValue::Null) => converted.push((entry.key, None)),
            Some(raw_value) => {
                let typed = json_to_settings_value(&raw_value, bucket)?;
                converted.push((entry.key, Some(typed)));
            }
        }
    }
    Ok(converted)
}

/// Parses a canonical physical storage bucket wire token (`"device"`, `"vault_local"`, `"vault_shared"`).
///
/// # Errors
///
/// Returns [`CoreError::ConfigInvalidValue`] with `line: 1` for unrecognized bucket tokens.
pub fn parse_settings_bucket(raw: &str) -> Result<SettingsBucket, CoreError> {
    match raw {
        "device" => Ok(SettingsBucket::Device),
        "vault_local" => Ok(SettingsBucket::VaultLocal),
        "vault_shared" => Ok(SettingsBucket::VaultShared),
        _ => Err(CoreError::ConfigInvalidValue { line: 1 }),
    }
}

/// Parses an optional read view selector (`None` / `"effective"`, `"device"`, `"vault_local"`, `"vault_shared"`).
///
/// # Errors
///
/// Returns [`CoreError::ConfigInvalidValue`] with `line: 1` for unrecognized view tokens.
pub fn parse_settings_read_view(raw: Option<&str>) -> Result<SettingsReadView, CoreError> {
    match raw {
        None | Some("effective") => Ok(SettingsReadView::Effective),
        Some("device") => Ok(SettingsReadView::Bucket(SettingsBucket::Device)),
        Some("vault_local") => Ok(SettingsReadView::Bucket(SettingsBucket::VaultLocal)),
        Some("vault_shared") => Ok(SettingsReadView::Bucket(SettingsBucket::VaultShared)),
        Some(_) => Err(CoreError::ConfigInvalidValue { line: 1 }),
    }
}

/// Converts a scoped settings value map into a deterministic JSON value map.
#[must_use]
fn settings_entries_to_json_map(
    entries: &BTreeMap<String, SettingsValue>,
) -> BTreeMap<String, JsonValue> {
    entries
        .iter()
        .map(|(key, value)| (key.clone(), settings_value_to_json(value)))
        .collect()
}

/// Formats a [`SettingsReadView`] into its canonical lowercase wire token.
#[must_use]
const fn settings_read_view_as_str(view: SettingsReadView) -> &'static str {
    match view {
        SettingsReadView::Effective => "effective",
        SettingsReadView::Bucket(bucket) => bucket.as_str(),
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn settings_scope_bucket_and_view_parsers_round_trip_and_reject_invalid_inputs() {
        let global_scope = SettingsScopeDto {
            kind: "global".to_owned(),
            name: "editor".to_owned(),
        };
        let core_global = global_scope.clone().into_core().expect("global scope");
        assert_eq!(core_global, SettingsScope::Global("editor".to_owned()));
        assert_eq!(SettingsScopeDto::from_core(&core_global), global_scope);

        let plugin_scope = SettingsScopeDto {
            kind: "plugin".to_owned(),
            name: "app-pdf".to_owned(),
        };
        let core_plugin = plugin_scope.clone().into_core().expect("plugin scope");
        assert_eq!(core_plugin, SettingsScope::Plugin("app-pdf".to_owned()));
        assert_eq!(SettingsScopeDto::from_core(&core_plugin), plugin_scope);

        for rejected_kind in ["module", "section", "unknown", ""] {
            assert!(
                matches!(
                    SettingsScopeDto {
                        kind: rejected_kind.to_owned(),
                        name: "editor".to_owned(),
                    }
                    .into_core(),
                    Err(CoreError::ConfigInvalidScope)
                ),
                "kind `{rejected_kind}` must be rejected"
            );
        }

        assert_eq!(
            parse_settings_bucket("device").expect("device"),
            SettingsBucket::Device
        );
        assert_eq!(
            parse_settings_bucket("vault_local").expect("vault_local"),
            SettingsBucket::VaultLocal
        );
        assert_eq!(
            parse_settings_bucket("vault_shared").expect("vault_shared"),
            SettingsBucket::VaultShared
        );
        assert!(matches!(
            parse_settings_bucket("device_only"),
            Err(CoreError::ConfigInvalidValue { line: 1 })
        ));

        assert_eq!(
            parse_settings_read_view(None).expect("default effective"),
            SettingsReadView::Effective
        );
        assert_eq!(
            parse_settings_read_view(Some("effective")).expect("explicit effective"),
            SettingsReadView::Effective
        );
        assert_eq!(
            parse_settings_read_view(Some("device")).expect("device view"),
            SettingsReadView::Bucket(SettingsBucket::Device)
        );
        assert_eq!(
            parse_settings_read_view(Some("vault_local")).expect("vault_local view"),
            SettingsReadView::Bucket(SettingsBucket::VaultLocal)
        );
        assert_eq!(
            parse_settings_read_view(Some("vault_shared")).expect("vault_shared view"),
            SettingsReadView::Bucket(SettingsBucket::VaultShared)
        );
        assert!(matches!(
            parse_settings_read_view(Some("bogus")),
            Err(CoreError::ConfigInvalidValue { line: 1 })
        ));
    }

    #[test]
    fn convert_settings_batch_entries_maps_removals_and_validates_bucket_rules() {
        let converted = convert_settings_batch_entries(
            vec![
                SettingsBatchEntryDto {
                    key: "tab_width".to_owned(),
                    remove: None,
                    value: Some(json!(2)),
                },
                SettingsBatchEntryDto {
                    key: "explicit_remove".to_owned(),
                    remove: Some(true),
                    value: Some(json!("ignored")),
                },
                SettingsBatchEntryDto {
                    key: "null_remove".to_owned(),
                    remove: None,
                    value: Some(JsonValue::Null),
                },
                SettingsBatchEntryDto {
                    key: "missing_value_remove".to_owned(),
                    remove: None,
                    value: None,
                },
            ],
            SettingsBucket::Device,
        )
        .expect("convert batch entries");
        assert_eq!(
            converted,
            vec![
                ("tab_width".to_owned(), Some(SettingsValue::Int(2))),
                ("explicit_remove".to_owned(), None),
                ("null_remove".to_owned(), None),
                ("missing_value_remove".to_owned(), None),
            ]
        );

        let rejected = convert_settings_batch_entries(
            vec![SettingsBatchEntryDto {
                key: "mixed".to_owned(),
                remove: None,
                value: Some(json!([1, "two"])),
            }],
            SettingsBucket::VaultShared,
        );
        assert!(matches!(
            rejected,
            Err(CoreError::ConfigInvalidValue { line: 1 })
        ));
    }
}
