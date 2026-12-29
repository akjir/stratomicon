// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure, I/O-free data models, bounds, and strict JSON validation for device-local
//! `context_menus.json`.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Map as JsonMap, Value as JsonValue};
use stratomicon_library::NomUtcTimestamp;

use crate::error::CoreError;

/// Canonical filename for device-local custom radial context menus.
pub const CONTEXT_MENUS_FILE_NAME: &str = "context_menus.json";

/// Canonical schema version for `context_menus.json`.
pub const CONTEXT_MENUS_SCHEMA_VERSION: u32 = 1;

/// Maximum serialized UTF-8 byte length of `context_menus.json` (`128 KiB`).
pub const MAX_CONTEXT_MENUS_FILE_BYTES: usize = 131_072;

/// Maximum radial submenu nesting depth (matches `MAX_RADIAL_SUBMENU_DEPTH = 4`).
pub const MAX_CONTEXT_MENU_DEPTH: usize = 4;

/// Maximum UTF-8 byte length of an icon identifier.
pub const MAX_CONTEXT_MENU_ICON_BYTES: usize = 32;

/// Maximum UTF-8 byte length of a node, profile, or action identifier.
pub const MAX_CONTEXT_MENU_ID_BYTES: usize = 64;

/// Maximum UTF-8 byte length of a custom menu item label.
pub const MAX_CONTEXT_MENU_LABEL_BYTES: usize = 64;

/// Maximum total nodes permitted inside one context menu profile across all rings.
pub const MAX_CONTEXT_MENU_NODES_PER_PROFILE: usize = 128;

/// Maximum distinct named context menu profiles permitted in one file.
pub const MAX_CONTEXT_MENU_PROFILES: usize = 16;

/// Maximum direct slices permitted per radial ring (matches `MAX_RADIAL_ITEMS_PER_RING = 8`).
pub const MAX_CONTEXT_MENU_RING_ITEMS: usize = 8;

/// Maximum UTF-8 byte length of a compact radial short label.
pub const MAX_CONTEXT_MENU_SHORT_LABEL_BYTES: usize = 32;

/// Maximum pinned angle value in degrees (`0..=359`).
const MAX_PINNED_ANGLE_DEG: u16 = 359;

/// Discriminant identifying one slice kind inside a custom radial context menu ring.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ContextMenuNodeKind {
    /// Invokes a command or contextual action registered in the Shell Action Registry.
    Action,
    /// Dynamic placeholder expanding the clicked target's live contextual actions.
    ContextSlot,
    /// Opens a nested radial submenu ring containing child slices.
    Submenu,
}

impl ContextMenuNodeKind {
    /// Returns the canonical `snake_case` wire string for this node kind.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Action => "action",
            Self::ContextSlot => "context_slot",
            Self::Submenu => "submenu",
        }
    }

    /// Parses a canonical `snake_case` wire string into a [`ContextMenuNodeKind`].
    #[must_use]
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "action" => Some(Self::Action),
            "context_slot" => Some(Self::ContextSlot),
            "submenu" => Some(Self::Submenu),
            _ => None,
        }
    }
}

/// One slice node inside a custom radial context menu profile.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ContextMenuNode {
    /// Registered Shell Action Registry ID (required when `kind == Action`, forbidden otherwise).
    pub action_id: Option<String>,
    /// Optional fixed clockwise screen angle in degrees (`0..=359`, East = 0, North = 270).
    pub angle: Option<u16>,
    /// Nested child slices (only permitted when `kind == Submenu`).
    pub children: Vec<Self>,
    /// Optional Shell SVG icon name (`[a-z0-9_-]{1,32}`).
    pub icon: Option<String>,
    /// Stable node identifier unique within its profile.
    pub id: String,
    /// Slice behavior kind (`action`, `context_slot`, or `submenu`).
    pub kind: ContextMenuNodeKind,
    /// Optional display label override (required non-empty for `submenu`).
    pub label: Option<String>,
    /// Optional compact radial label override.
    pub short_label: Option<String>,
}

impl ContextMenuNode {
    /// Serializes this node into its canonical camelCase JSON object value.
    #[must_use]
    pub(crate) fn to_json_value(&self) -> JsonValue {
        let mut map = JsonMap::with_capacity(8);
        if let Some(ref action_id) = self.action_id {
            map.insert("actionId".to_owned(), JsonValue::String(action_id.clone()));
        }
        if let Some(angle) = self.angle {
            map.insert("angle".to_owned(), JsonValue::from(angle));
        }
        if !self.children.is_empty() {
            map.insert(
                "children".to_owned(),
                JsonValue::Array(self.children.iter().map(Self::to_json_value).collect()),
            );
        }
        if let Some(ref icon) = self.icon {
            map.insert("icon".to_owned(), JsonValue::String(icon.clone()));
        }
        map.insert("id".to_owned(), JsonValue::String(self.id.clone()));
        map.insert(
            "kind".to_owned(),
            JsonValue::String(self.kind.as_str().to_owned()),
        );
        if let Some(ref label) = self.label {
            map.insert("label".to_owned(), JsonValue::String(label.clone()));
        }
        if let Some(ref short_label) = self.short_label {
            map.insert(
                "shortLabel".to_owned(),
                JsonValue::String(short_label.clone()),
            );
        }
        JsonValue::Object(map)
    }
}

/// One named radial menu profile (for example `"custom"` or a target context like `"nom-entity"`).
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct ContextMenuProfile {
    /// Top-level radial slices (`0..=8`).
    pub items: Vec<ContextMenuNode>,
}

impl ContextMenuProfile {
    /// Serializes this profile into its canonical camelCase JSON object value.
    #[must_use]
    pub(crate) fn to_json_value(&self) -> JsonValue {
        let mut map = JsonMap::with_capacity(1);
        map.insert(
            "items".to_owned(),
            JsonValue::Array(
                self.items
                    .iter()
                    .map(ContextMenuNode::to_json_value)
                    .collect(),
            ),
        );
        JsonValue::Object(map)
    }
}

/// Complete user-defined custom radial context menu configuration (`context_menus.json`).
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ContextMenusConfig {
    /// Named radial menu profiles keyed by `"custom"` or a canonical context key.
    pub profiles: BTreeMap<String, ContextMenuProfile>,
    /// Schema version (must equal [`CONTEXT_MENUS_SCHEMA_VERSION`]).
    pub version: u32,
}

impl ContextMenusConfig {
    /// Serializes this configuration into its canonical camelCase JSON object value.
    #[must_use]
    pub(crate) fn to_json_value(&self) -> JsonValue {
        let mut profiles_map = JsonMap::with_capacity(self.profiles.len());
        for (key, profile) in &self.profiles {
            profiles_map.insert(key.clone(), profile.to_json_value());
        }
        let mut root = JsonMap::with_capacity(2);
        root.insert("profiles".to_owned(), JsonValue::Object(profiles_map));
        root.insert("version".to_owned(), JsonValue::from(self.version));
        JsonValue::Object(root)
    }
}

impl Default for ContextMenusConfig {
    fn default() -> Self {
        Self {
            profiles: BTreeMap::new(),
            version: CONTEXT_MENUS_SCHEMA_VERSION,
        }
    }
}

/// Resolved snapshot returned by [`crate::CoreApi::get_context_menus`].
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct ContextMenusSnapshot {
    /// Saved custom configuration, or `None` when using built-in default radial menus.
    pub config: Option<ContextMenusConfig>,
    /// UTC timestamp (`YYYY-MM-DDTHH:MM:SSZ`) of the latest save, when saved.
    pub updated_utc: Option<String>,
}

/// Persisted on-disk JSON envelope stored in `<app_local_data_dir>/context_menus.json`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct StoredContextMenusFile {
    /// Validated custom context menus payload.
    pub(crate) config: ContextMenusConfig,
    /// UTC timestamp when this file was serialized.
    pub(crate) updated_utc: String,
}

impl StoredContextMenusFile {
    /// Creates a new validated envelope stamped with `now`.
    #[must_use]
    pub(crate) fn new(config: ContextMenusConfig, now: NomUtcTimestamp) -> Self {
        Self {
            config,
            updated_utc: now.to_string(),
        }
    }

    /// Serializes this envelope into bounded compact UTF-8 JSON.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::ContextMenusTooLarge`] or [`CoreError::ContextMenusInvalidPayload`].
    pub(crate) fn to_bounded_json(&self) -> Result<String, CoreError> {
        validate_context_menus_structure(&self.config)?;
        let mut root = JsonMap::with_capacity(2);
        root.insert("config".to_owned(), self.config.to_json_value());
        root.insert(
            "updatedUtc".to_owned(),
            JsonValue::String(self.updated_utc.clone()),
        );
        let serialized = serde_json::to_string(&JsonValue::Object(root))
            .map_err(|_| CoreError::ContextMenusInvalidPayload)?;
        if serialized.len() > MAX_CONTEXT_MENUS_FILE_BYTES {
            return Err(CoreError::ContextMenusTooLarge {
                length: serialized.len(),
                max_length: MAX_CONTEXT_MENUS_FILE_BYTES,
            });
        }
        Ok(serialized)
    }
}

/// Parses and strictly validates raw bytes read from `context_menus.json`.
///
/// # Errors
///
/// Returns [`CoreError::ContextMenusTooLarge`] or [`CoreError::ContextMenusInvalidPayload`].
pub(crate) fn parse_stored_context_menus(
    bytes: &[u8],
) -> Result<StoredContextMenusFile, CoreError> {
    if bytes.len() > MAX_CONTEXT_MENUS_FILE_BYTES {
        return Err(CoreError::ContextMenusTooLarge {
            length: bytes.len(),
            max_length: MAX_CONTEXT_MENUS_FILE_BYTES,
        });
    }
    let root: JsonValue =
        serde_json::from_slice(bytes).map_err(|_| CoreError::ContextMenusInvalidPayload)?;
    let Some(object) = root.as_object() else {
        return Err(CoreError::ContextMenusInvalidPayload);
    };
    if object
        .keys()
        .any(|key| key != "config" && key != "updatedUtc")
    {
        return Err(CoreError::ContextMenusInvalidPayload);
    }
    let updated_utc = object
        .get("updatedUtc")
        .and_then(JsonValue::as_str)
        .filter(|text| !text.is_empty() && text.len() <= 64 && !contains_unsafe_text_chars(text))
        .ok_or(CoreError::ContextMenusInvalidPayload)?
        .to_owned();
    let config_value = object
        .get("config")
        .ok_or(CoreError::ContextMenusInvalidPayload)?;
    let config = parse_config_json(config_value)?;
    validate_context_menus_structure(&config)?;
    Ok(StoredContextMenusFile {
        config,
        updated_utc,
    })
}

/// Strictly validates a [`ContextMenusConfig`] against schema version, depth, cardinality,
/// character safety, duplicate node IDs, and serialized byte bounds.
///
/// # Errors
///
/// Returns [`CoreError::ContextMenusInvalidPayload`] or [`CoreError::ContextMenusTooLarge`].
pub fn validate_context_menus_config(config: &ContextMenusConfig) -> Result<(), CoreError> {
    validate_context_menus_structure(config)?;
    let serialized_len = serde_json::to_string(&config.to_json_value())
        .map_err(|_| CoreError::ContextMenusInvalidPayload)?
        .len();
    if serialized_len > MAX_CONTEXT_MENUS_FILE_BYTES {
        return Err(CoreError::ContextMenusTooLarge {
            length: serialized_len,
            max_length: MAX_CONTEXT_MENUS_FILE_BYTES,
        });
    }
    Ok(())
}

/// Validates structural invariants of [`ContextMenusConfig`] without re-serializing JSON.
pub(crate) fn validate_context_menus_structure(
    config: &ContextMenusConfig,
) -> Result<(), CoreError> {
    if config.version != CONTEXT_MENUS_SCHEMA_VERSION {
        return Err(CoreError::ContextMenusInvalidPayload);
    }
    if config.profiles.len() > MAX_CONTEXT_MENU_PROFILES {
        return Err(CoreError::ContextMenusTooLarge {
            length: config.profiles.len(),
            max_length: MAX_CONTEXT_MENU_PROFILES,
        });
    }
    for (profile_key, profile) in &config.profiles {
        if !is_valid_profile_key(profile_key) {
            return Err(CoreError::ContextMenusInvalidPayload);
        }
        let mut seen_ids = BTreeSet::new();
        let mut total_nodes = 0usize;
        validate_ring_nodes(&profile.items, 1, &mut seen_ids, &mut total_nodes)?;
    }
    Ok(())
}

/// Returns true if `text` contains NUL, ASCII/C1 control characters, or Unicode bidi overrides.
#[must_use]
fn contains_unsafe_text_chars(text: &str) -> bool {
    text.chars().any(|ch| {
        ch.is_control()
            || matches!(
                ch,
                '\u{061C}'
                    | '\u{200E}'
                    | '\u{200F}'
                    | '\u{202A}'..='\u{202E}'
                    | '\u{2066}'..='\u{2069}'
            )
    })
}

/// Validates an optional Action Registry identifier (`[a-z0-9:_-]{1,64}`).
#[must_use]
fn is_valid_action_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= MAX_CONTEXT_MENU_ID_BYTES
        && value.bytes().all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b':' | b'_' | b'-')
        })
}

/// Validates an optional Shell SVG icon name (`[a-z0-9_-]{1,32}`).
#[must_use]
fn is_valid_icon_name(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= MAX_CONTEXT_MENU_ICON_BYTES
        && value.bytes().all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b'_' | b'-')
        })
}

/// Validates a node ID (`[A-Za-z0-9:_-]{1,64}`).
#[must_use]
fn is_valid_node_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= MAX_CONTEXT_MENU_ID_BYTES
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b':' | b'_' | b'-'))
}

/// Validates a profile key (`"custom"` or `[a-z][a-z0-9:_-]{0,63}`), rejecting prototype keys.
#[must_use]
fn is_valid_profile_key(value: &str) -> bool {
    if value.is_empty()
        || value.len() > MAX_CONTEXT_MENU_ID_BYTES
        || matches!(value, "__proto__" | "constructor" | "prototype")
    {
        return false;
    }
    let bytes = value.as_bytes();
    if !bytes[0].is_ascii_lowercase() {
        return false;
    }
    bytes.iter().all(|byte| {
        byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b':' | b'_' | b'-')
    })
}

/// Validates an optional display text string against trimming, max UTF-8 length, and control/BiDi chars.
#[must_use]
fn is_valid_optional_text(value: Option<&str>, max_bytes: usize, required: bool) -> bool {
    match value {
        None => !required,
        Some(text) => {
            let trimmed = text.trim();
            !trimmed.is_empty() && text.len() <= max_bytes && !contains_unsafe_text_chars(text)
        }
    }
}

/// Parses a `ContextMenusConfig` JSON object strictly rejecting unknown keys.
fn parse_config_json(value: &JsonValue) -> Result<ContextMenusConfig, CoreError> {
    let Some(object) = value.as_object() else {
        return Err(CoreError::ContextMenusInvalidPayload);
    };
    if object
        .keys()
        .any(|key| key != "profiles" && key != "version")
    {
        return Err(CoreError::ContextMenusInvalidPayload);
    }
    let version = object
        .get("version")
        .and_then(JsonValue::as_u64)
        .and_then(|raw| u32::try_from(raw).ok())
        .ok_or(CoreError::ContextMenusInvalidPayload)?;
    let mut profiles = BTreeMap::new();
    if let Some(profiles_value) = object.get("profiles") {
        let Some(profiles_map) = profiles_value.as_object() else {
            return Err(CoreError::ContextMenusInvalidPayload);
        };
        if profiles_map.len() > MAX_CONTEXT_MENU_PROFILES {
            return Err(CoreError::ContextMenusTooLarge {
                length: profiles_map.len(),
                max_length: MAX_CONTEXT_MENU_PROFILES,
            });
        }
        for (profile_key, raw_profile) in profiles_map {
            let profile = parse_profile_json(raw_profile)?;
            profiles.insert(profile_key.clone(), profile);
        }
    }
    Ok(ContextMenusConfig { profiles, version })
}

/// Parses an optional JSON string field, rejecting non-string non-null values.
fn parse_optional_string_field(
    object: &JsonMap<String, JsonValue>,
    key: &str,
) -> Result<Option<String>, CoreError> {
    match object.get(key) {
        None | Some(JsonValue::Null) => Ok(None),
        Some(JsonValue::String(text)) => Ok(Some(text.clone())),
        Some(_) => Err(CoreError::ContextMenusInvalidPayload),
    }
}

/// Parses one `ContextMenuProfile` JSON object strictly rejecting unknown keys.
fn parse_profile_json(value: &JsonValue) -> Result<ContextMenuProfile, CoreError> {
    let Some(object) = value.as_object() else {
        return Err(CoreError::ContextMenusInvalidPayload);
    };
    if object.keys().any(|key| key != "items") {
        return Err(CoreError::ContextMenusInvalidPayload);
    }
    let items = match object.get("items") {
        None => Vec::new(),
        Some(raw_items) => parse_node_list_json(raw_items, 1)?,
    };
    Ok(ContextMenuProfile { items })
}

/// Parses a JSON array of [`ContextMenuNode`] values up to [`MAX_CONTEXT_MENU_DEPTH`].
fn parse_node_list_json(
    value: &JsonValue,
    depth: usize,
) -> Result<Vec<ContextMenuNode>, CoreError> {
    if depth > MAX_CONTEXT_MENU_DEPTH {
        return Err(CoreError::ContextMenusInvalidPayload);
    }
    let Some(array) = value.as_array() else {
        return Err(CoreError::ContextMenusInvalidPayload);
    };
    if array.len() > MAX_CONTEXT_MENU_RING_ITEMS {
        return Err(CoreError::ContextMenusTooLarge {
            length: array.len(),
            max_length: MAX_CONTEXT_MENU_RING_ITEMS,
        });
    }
    let mut nodes = Vec::with_capacity(array.len());
    for entry in array {
        nodes.push(parse_node_json(entry, depth)?);
    }
    Ok(nodes)
}

/// Parses one [`ContextMenuNode`] JSON object strictly rejecting unknown keys.
fn parse_node_json(value: &JsonValue, depth: usize) -> Result<ContextMenuNode, CoreError> {
    let Some(object) = value.as_object() else {
        return Err(CoreError::ContextMenusInvalidPayload);
    };
    for key in object.keys() {
        if !matches!(
            key.as_str(),
            "actionId" | "angle" | "children" | "icon" | "id" | "kind" | "label" | "shortLabel"
        ) {
            return Err(CoreError::ContextMenusInvalidPayload);
        }
    }
    let id = object
        .get("id")
        .and_then(JsonValue::as_str)
        .ok_or(CoreError::ContextMenusInvalidPayload)?
        .to_owned();
    let kind = object
        .get("kind")
        .and_then(JsonValue::as_str)
        .and_then(ContextMenuNodeKind::parse)
        .ok_or(CoreError::ContextMenusInvalidPayload)?;
    let angle = match object.get("angle") {
        None | Some(JsonValue::Null) => None,
        Some(raw_angle) => {
            let parsed = raw_angle
                .as_u64()
                .and_then(|num| u16::try_from(num).ok())
                .ok_or(CoreError::ContextMenusInvalidPayload)?;
            Some(parsed)
        }
    };
    let children = match object.get("children") {
        None | Some(JsonValue::Null) => Vec::new(),
        Some(raw_children) => parse_node_list_json(raw_children, depth + 1)?,
    };
    Ok(ContextMenuNode {
        action_id: parse_optional_string_field(object, "actionId")?,
        angle,
        children,
        icon: parse_optional_string_field(object, "icon")?,
        id,
        kind,
        label: parse_optional_string_field(object, "label")?,
        short_label: parse_optional_string_field(object, "shortLabel")?,
    })
}

/// Recursively validates one ring of nodes up to [`MAX_CONTEXT_MENU_DEPTH`].
fn validate_ring_nodes<'a>(
    nodes: &'a [ContextMenuNode],
    depth: usize,
    seen_ids: &mut BTreeSet<&'a str>,
    total_nodes: &mut usize,
) -> Result<(), CoreError> {
    if depth > MAX_CONTEXT_MENU_DEPTH {
        return Err(CoreError::ContextMenusInvalidPayload);
    }
    if nodes.len() > MAX_CONTEXT_MENU_RING_ITEMS {
        return Err(CoreError::ContextMenusTooLarge {
            length: nodes.len(),
            max_length: MAX_CONTEXT_MENU_RING_ITEMS,
        });
    }
    for node in nodes {
        *total_nodes += 1;
        if *total_nodes > MAX_CONTEXT_MENU_NODES_PER_PROFILE {
            return Err(CoreError::ContextMenusTooLarge {
                length: *total_nodes,
                max_length: MAX_CONTEXT_MENU_NODES_PER_PROFILE,
            });
        }
        if !is_valid_node_id(&node.id) || !seen_ids.insert(node.id.as_str()) {
            return Err(CoreError::ContextMenusInvalidPayload);
        }
        if let Some(angle) = node.angle {
            if angle > MAX_PINNED_ANGLE_DEG {
                return Err(CoreError::ContextMenusInvalidPayload);
            }
        }
        if let Some(icon) = node.icon.as_deref() {
            if !is_valid_icon_name(icon) {
                return Err(CoreError::ContextMenusInvalidPayload);
            }
        }
        if !is_valid_optional_text(
            node.short_label.as_deref(),
            MAX_CONTEXT_MENU_SHORT_LABEL_BYTES,
            false,
        ) {
            return Err(CoreError::ContextMenusInvalidPayload);
        }

        match node.kind {
            ContextMenuNodeKind::Action => {
                if !node.children.is_empty() {
                    return Err(CoreError::ContextMenusInvalidPayload);
                }
                if !node.action_id.as_deref().is_some_and(is_valid_action_id) {
                    return Err(CoreError::ContextMenusInvalidPayload);
                }
                if !is_valid_optional_text(
                    node.label.as_deref(),
                    MAX_CONTEXT_MENU_LABEL_BYTES,
                    false,
                ) {
                    return Err(CoreError::ContextMenusInvalidPayload);
                }
            }
            ContextMenuNodeKind::ContextSlot => {
                if !node.children.is_empty() || node.action_id.is_some() {
                    return Err(CoreError::ContextMenusInvalidPayload);
                }
                if !is_valid_optional_text(
                    node.label.as_deref(),
                    MAX_CONTEXT_MENU_LABEL_BYTES,
                    false,
                ) {
                    return Err(CoreError::ContextMenusInvalidPayload);
                }
            }
            ContextMenuNodeKind::Submenu => {
                if node.action_id.is_some() {
                    return Err(CoreError::ContextMenusInvalidPayload);
                }
                if !is_valid_optional_text(
                    node.label.as_deref(),
                    MAX_CONTEXT_MENU_LABEL_BYTES,
                    true,
                ) {
                    return Err(CoreError::ContextMenusInvalidPayload);
                }
                if depth >= MAX_CONTEXT_MENU_DEPTH && !node.children.is_empty() {
                    return Err(CoreError::ContextMenusInvalidPayload);
                }
                if !node.children.is_empty() {
                    validate_ring_nodes(&node.children, depth + 1, seen_ids, total_nodes)?;
                }
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_action_node(id: &str, action_id: &str) -> ContextMenuNode {
        ContextMenuNode {
            action_id: Some(action_id.to_owned()),
            angle: None,
            children: Vec::new(),
            icon: Some("settings".to_owned()),
            id: id.to_owned(),
            kind: ContextMenuNodeKind::Action,
            label: Some("Open settings".to_owned()),
            short_label: Some("Settings".to_owned()),
        }
    }

    #[test]
    fn valid_nested_custom_profile_passes_validation_and_roundtrips() {
        let mut profiles = BTreeMap::new();
        profiles.insert(
            "custom".to_owned(),
            ContextMenuProfile {
                items: vec![
                    ContextMenuNode {
                        action_id: None,
                        angle: Some(270),
                        children: Vec::new(),
                        icon: Some("edit".to_owned()),
                        id: "ctx-slot".to_owned(),
                        kind: ContextMenuNodeKind::ContextSlot,
                        label: Some("Context".to_owned()),
                        short_label: Some("Context".to_owned()),
                    },
                    ContextMenuNode {
                        action_id: None,
                        angle: Some(90),
                        children: vec![sample_action_node("sub-1", "shell:open-settings")],
                        icon: Some("grid".to_owned()),
                        id: "sub-layout".to_owned(),
                        kind: ContextMenuNodeKind::Submenu,
                        label: Some("Layout".to_owned()),
                        short_label: Some("Layout".to_owned()),
                    },
                ],
            },
        );
        let config = ContextMenusConfig {
            profiles,
            version: CONTEXT_MENUS_SCHEMA_VERSION,
        };
        assert!(validate_context_menus_config(&config).is_ok());
        let file = StoredContextMenusFile::new(config.clone(), NomUtcTimestamp::now());
        let json = file.to_bounded_json().expect("serialize bounded json");
        let parsed = parse_stored_context_menus(json.as_bytes()).expect("parse back");
        assert_eq!(parsed.config, config);
    }

    #[test]
    fn rejects_invalid_version_unknown_fields_and_bounds() {
        let bad_version = ContextMenusConfig {
            profiles: BTreeMap::new(),
            version: 2,
        };
        assert!(matches!(
            validate_context_menus_config(&bad_version),
            Err(CoreError::ContextMenusInvalidPayload)
        ));

        // > 8 items on one ring fails with ContextMenusTooLarge.
        let mut too_wide = ContextMenusConfig::default();
        too_wide.profiles.insert(
            "custom".to_owned(),
            ContextMenuProfile {
                items: (0..9)
                    .map(|index| sample_action_node(&format!("n-{index}"), "shell:open-settings"))
                    .collect(),
            },
        );
        assert!(matches!(
            validate_context_menus_config(&too_wide),
            Err(CoreError::ContextMenusTooLarge { .. })
        ));

        // > 16 profiles fails with ContextMenusTooLarge.
        let mut too_many_profiles = ContextMenusConfig::default();
        for index in 0..=MAX_CONTEXT_MENU_PROFILES {
            too_many_profiles
                .profiles
                .insert(format!("ctx-{index}"), ContextMenuProfile::default());
        }
        assert!(matches!(
            validate_context_menus_config(&too_many_profiles),
            Err(CoreError::ContextMenusTooLarge { .. })
        ));

        // Depth > 4 fails with ContextMenusInvalidPayload.
        let depth5 = ContextMenuNode {
            action_id: None,
            angle: None,
            children: vec![ContextMenuNode {
                action_id: None,
                angle: None,
                children: vec![ContextMenuNode {
                    action_id: None,
                    angle: None,
                    children: vec![ContextMenuNode {
                        action_id: None,
                        angle: None,
                        children: vec![sample_action_node("leaf-5", "shell:open-settings")],
                        icon: None,
                        id: "sub-4".to_owned(),
                        kind: ContextMenuNodeKind::Submenu,
                        label: Some("D4".to_owned()),
                        short_label: None,
                    }],
                    icon: None,
                    id: "sub-3".to_owned(),
                    kind: ContextMenuNodeKind::Submenu,
                    label: Some("D3".to_owned()),
                    short_label: None,
                }],
                icon: None,
                id: "sub-2".to_owned(),
                kind: ContextMenuNodeKind::Submenu,
                label: Some("D2".to_owned()),
                short_label: None,
            }],
            icon: None,
            id: "sub-1".to_owned(),
            kind: ContextMenuNodeKind::Submenu,
            label: Some("D1".to_owned()),
            short_label: None,
        };
        let mut deep_config = ContextMenusConfig::default();
        deep_config.profiles.insert(
            "custom".to_owned(),
            ContextMenuProfile {
                items: vec![depth5],
            },
        );
        assert!(matches!(
            validate_context_menus_config(&deep_config),
            Err(CoreError::ContextMenusInvalidPayload)
        ));

        // Unknown JSON field rejected strictly.
        let raw_unknown = br#"{"config":{"profiles":{},"version":1,"extra":true},"updatedUtc":"2026-12-29T00:00:00Z"}"#;
        assert!(matches!(
            parse_stored_context_menus(raw_unknown),
            Err(CoreError::ContextMenusInvalidPayload)
        ));
    }

    #[test]
    fn rejects_duplicate_ids_bad_angles_and_control_or_bidi_text() {
        let mut dup = ContextMenusConfig::default();
        dup.profiles.insert(
            "custom".to_owned(),
            ContextMenuProfile {
                items: vec![
                    sample_action_node("same-id", "shell:open-settings"),
                    sample_action_node("same-id", "shell:toggle-theme"),
                ],
            },
        );
        assert!(matches!(
            validate_context_menus_config(&dup),
            Err(CoreError::ContextMenusInvalidPayload)
        ));

        let mut bad_angle = sample_action_node("a-1", "shell:open-settings");
        bad_angle.angle = Some(360);
        let mut angle_cfg = ContextMenusConfig::default();
        angle_cfg.profiles.insert(
            "custom".to_owned(),
            ContextMenuProfile {
                items: vec![bad_angle],
            },
        );
        assert!(matches!(
            validate_context_menus_config(&angle_cfg),
            Err(CoreError::ContextMenusInvalidPayload)
        ));

        let mut bidi_node = sample_action_node("a-2", "shell:open-settings");
        bidi_node.label = Some("Copy \u{202E}evil".to_owned());
        let mut bidi_cfg = ContextMenusConfig::default();
        bidi_cfg.profiles.insert(
            "custom".to_owned(),
            ContextMenuProfile {
                items: vec![bidi_node],
            },
        );
        assert!(matches!(
            validate_context_menus_config(&bidi_cfg),
            Err(CoreError::ContextMenusInvalidPayload)
        ));

        for forbidden_key in ["__proto__", "constructor", "prototype"] {
            let mut proto_cfg = ContextMenusConfig::default();
            proto_cfg
                .profiles
                .insert(forbidden_key.to_owned(), ContextMenuProfile::default());
            assert!(
                matches!(
                    validate_context_menus_config(&proto_cfg),
                    Err(CoreError::ContextMenusInvalidPayload)
                ),
                "forbidden prototype key {forbidden_key} must be rejected"
            );
        }
    }
}
