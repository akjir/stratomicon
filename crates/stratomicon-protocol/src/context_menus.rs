// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Wire DTOs for device-local custom radial context menu profiles (`context_menus.json`).

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use stratomicon_core::{
    ContextMenuNode, ContextMenuNodeKind, ContextMenuProfile, ContextMenusConfig,
    ContextMenusSnapshot,
};

/// Wire representation of one radial slice kind (`action`, `context_slot`, or `submenu`).
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ContextMenuNodeKindDto {
    /// Invokes a command or contextual action from the Shell Action Registry.
    Action,
    /// Dynamic placeholder injecting the clicked target's contextual actions.
    ContextSlot,
    /// Opens a nested radial submenu ring.
    Submenu,
}

impl From<ContextMenuNodeKind> for ContextMenuNodeKindDto {
    fn from(kind: ContextMenuNodeKind) -> Self {
        match kind {
            ContextMenuNodeKind::Action => Self::Action,
            ContextMenuNodeKind::ContextSlot => Self::ContextSlot,
            ContextMenuNodeKind::Submenu => Self::Submenu,
        }
    }
}

impl From<ContextMenuNodeKindDto> for ContextMenuNodeKind {
    fn from(kind: ContextMenuNodeKindDto) -> Self {
        match kind {
            ContextMenuNodeKindDto::Action => Self::Action,
            ContextMenuNodeKindDto::ContextSlot => Self::ContextSlot,
            ContextMenuNodeKindDto::Submenu => Self::Submenu,
        }
    }
}

/// Wire representation of one slice node inside a custom radial context menu profile.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ContextMenuNodeDto {
    /// Registered Shell Action Registry ID (when `kind == "action"`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub action_id: Option<String>,
    /// Optional fixed clockwise screen angle in degrees (`0..=359`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub angle: Option<u16>,
    /// Nested child slices (when `kind == "submenu"`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub children: Vec<Self>,
    /// Optional Shell SVG icon identifier.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    /// Unique stable node identifier within its profile.
    pub id: String,
    /// Slice kind (`action`, `context_slot`, or `submenu`).
    pub kind: ContextMenuNodeKindDto,
    /// Optional display label override (required for `submenu`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    /// Optional compact radial label override.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub short_label: Option<String>,
}

impl From<ContextMenuNode> for ContextMenuNodeDto {
    fn from(node: ContextMenuNode) -> Self {
        Self {
            action_id: node.action_id,
            angle: node.angle,
            children: node.children.into_iter().map(Self::from).collect(),
            icon: node.icon,
            id: node.id,
            kind: ContextMenuNodeKindDto::from(node.kind),
            label: node.label,
            short_label: node.short_label,
        }
    }
}

impl From<ContextMenuNodeDto> for ContextMenuNode {
    fn from(node: ContextMenuNodeDto) -> Self {
        Self {
            action_id: node.action_id,
            angle: node.angle,
            children: node.children.into_iter().map(Self::from).collect(),
            icon: node.icon,
            id: node.id,
            kind: ContextMenuNodeKind::from(node.kind),
            label: node.label,
            short_label: node.short_label,
        }
    }
}

/// Wire representation of one named radial context menu profile.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ContextMenuProfileDto {
    /// Ordered top-level radial slices (`0..=8`).
    #[serde(default)]
    pub items: Vec<ContextMenuNodeDto>,
}

impl From<ContextMenuProfile> for ContextMenuProfileDto {
    fn from(profile: ContextMenuProfile) -> Self {
        Self {
            items: profile
                .items
                .into_iter()
                .map(ContextMenuNodeDto::from)
                .collect(),
        }
    }
}

impl From<ContextMenuProfileDto> for ContextMenuProfile {
    fn from(profile: ContextMenuProfileDto) -> Self {
        Self {
            items: profile
                .items
                .into_iter()
                .map(ContextMenuNode::from)
                .collect(),
        }
    }
}

/// Wire representation of the full user-defined `context_menus.json` configuration.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ContextMenusConfigDto {
    /// Named radial menu profiles keyed by `"custom"` or a target context kind.
    #[serde(default)]
    pub profiles: BTreeMap<String, ContextMenuProfileDto>,
    /// Schema version (must equal `1`).
    pub version: u32,
}

impl From<ContextMenusConfig> for ContextMenusConfigDto {
    fn from(config: ContextMenusConfig) -> Self {
        Self {
            profiles: config
                .profiles
                .into_iter()
                .map(|(key, profile)| (key, ContextMenuProfileDto::from(profile)))
                .collect(),
            version: config.version,
        }
    }
}

impl From<ContextMenusConfigDto> for ContextMenusConfig {
    fn from(config: ContextMenusConfigDto) -> Self {
        Self {
            profiles: config
                .profiles
                .into_iter()
                .map(|(key, profile)| (key, ContextMenuProfile::from(profile)))
                .collect(),
            version: config.version,
        }
    }
}

/// Wire snapshot returned by `get_context_menus`, `save_context_menus`, and `reset_context_menus`.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextMenusSnapshotDto {
    /// Active custom radial context menu configuration, or `None` when using built-in defaults.
    pub config: Option<ContextMenusConfigDto>,
    /// UTC timestamp (`YYYY-MM-DDTHH:MM:SSZ`) of the latest save, when saved.
    pub updated_utc: Option<String>,
}

impl From<ContextMenusSnapshot> for ContextMenusSnapshotDto {
    fn from(snapshot: ContextMenusSnapshot) -> Self {
        Self {
            config: snapshot.config.map(ContextMenusConfigDto::from),
            updated_utc: snapshot.updated_utc,
        }
    }
}
