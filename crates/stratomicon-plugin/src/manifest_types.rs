// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Declarative `STRAT-PLUGIN 0.3.0` data model and validation helpers for `plugin.nom` manifests.

use std::collections::HashSet;

use serde::{Deserialize, Serialize};
use stratomicon_library::{
    has_unsafe_relative_path_pattern, is_forbidden_control_or_bidi, is_valid_config_section_suffix,
    is_valid_custom_element_tag as library_is_valid_custom_element_tag, is_valid_entity_id,
    is_valid_folder_name, is_valid_lowercase_identifier, is_valid_plugin_id, MAX_PLUGIN_ID_BYTES,
    PLUGIN_PACKAGE_EXCLUDED_TOP_DIRS,
};

use crate::error::PluginError;
use crate::sync_contract::{SyncHookKind, SyncRuleSpec};
use crate::version::PluginVersion;

/// Default file handler priority when omitted in `plugin.nom`.
pub const DEFAULT_HANDLER_PRIORITY: u32 = 100;

/// Default sort order applied to UI slot contributions when omitted in `plugin.nom`.
pub const DEFAULT_UI_SLOT_ORDER: u32 = 100;

/// Maximum permitted `block_handler` blocks inside a single plugin manifest (`STRAT-PLUGIN-006`).
pub const MAX_MANIFEST_BLOCK_HANDLERS: usize = 64;

/// Maximum permitted raw UTF-8 byte length of a single `plugin.nom` manifest (`256 KiB`).
pub const MAX_MANIFEST_BYTES: usize = 262_144;

/// Maximum permitted `config_section` blocks inside a single plugin manifest (`STRAT-CONFIG-012`).
pub const MAX_MANIFEST_CONFIG_SECTIONS: usize = 8;

/// Maximum permitted open-brace nesting depth inside `plugin.nom` (`STRAT-PLUGIN-006`).
pub const MAX_MANIFEST_DEPTH: usize = 2;

/// Maximum permitted Unicode scalar count for `description` fields in `plugin.nom`.
pub const MAX_MANIFEST_DESCRIPTION_SCALARS: usize = 512;

/// Maximum permitted `entity_handler` blocks inside a single plugin manifest (`STRAT-PLUGIN-006`).
pub const MAX_MANIFEST_ENTITY_HANDLERS: usize = 32;

/// Maximum permitted `file_handler` blocks inside a single plugin manifest.
pub const MAX_MANIFEST_FILE_HANDLERS: usize = 32;

/// Maximum permitted target entity directives in one `block_handler.applies_to` field.
pub const MAX_MANIFEST_HANDLER_TARGETS: usize = 64;

/// Maximum permitted Unicode scalar count for `plugin.name` and `ui_slot.title`.
pub const MAX_MANIFEST_NAME_SCALARS: usize = 128;

/// Maximum permitted capability tokens inside `plugin.permissions`.
pub const MAX_MANIFEST_PERMISSIONS: usize = 16;

/// Maximum permitted ASCII byte length of a canonical `<plugin_id>` (`STRAT-PLUGIN-004`).
pub const MAX_MANIFEST_PLUGIN_ID_BYTES: usize = MAX_PLUGIN_ID_BYTES;

/// Maximum permitted `ruleset_file` blocks inside a single plugin manifest.
pub const MAX_MANIFEST_RULESETS: usize = 16;

/// Maximum permitted `ui_slot` blocks inside a single plugin manifest.
pub const MAX_MANIFEST_UI_SLOTS: usize = 32;

/// Maximum permitted `vault_seed` blocks inside a single Core plugin manifest (`STRAT-PLUGIN-006`).
pub const MAX_MANIFEST_VAULT_SEEDS: usize = 32;

/// Maximum permitted byte length of a relative plugin asset path (`STRAT-PLUGIN-007`).
pub const MAX_PLUGIN_ASSET_PATH_BYTES: usize = 256;

/// Maximum permitted UTF-8 byte length of one packaged `ruleset_file` `.nom` file (`256 KiB`).
pub const MAX_RULESET_FILE_BYTES: usize = 262_144;

/// Maximum permitted UTF-8 byte length of one packaged `vault_seed` `.nom` file (`256 KiB`).
pub const MAX_SEED_FILE_BYTES: usize = 262_144;

/// Canonical manifest filename at the root of every plugin directory or `.nomp` archive.
pub const PLUGIN_MANIFEST_FILE_NAME: &str = "plugin.nom";

/// Exact supported `STRAT-PLUGIN` manifest specification version (`STRAT-PLUGIN-004`).
pub const PLUGIN_SPEC_VERSION: &str = "0.3.0";

/// Declarative `.nom` Top-Level Block Web Component handler inside `plugin.nom` (`STRAT-PLUGIN-005`).
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BlockHandlerSpec {
    /// Target entity directives where this handler applies (`["*"]` or explicit entity names).
    pub applies_to: Vec<String>,
    /// Target lowercase `.nom` Top-Level Block directive handled by this Web Component.
    pub directive: String,
    /// Numeric precedence; higher values win during block handler resolution.
    pub priority: u32,
    /// Valid lowercase custom HTML element tag name defined by the plugin UI module.
    pub tag_name: String,
}

/// Declarative `STRAT-CONFIG 0.8.0` section declaration inside `plugin.nom` (`STRAT-PLUGIN-005`).
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigSectionSpec {
    /// Optional plain-text documentation for Settings UI and MCP schema inspection.
    pub description: Option<String>,
    /// Validated `<section>` suffix (`[a-z][a-z0-9-]{0,30}`, zero `_`) owning `<plugin_id>_<section>`.
    pub section: String,
    /// Storage tier restriction enforced by `STRAT-CONFIG 0.8.0` (`portable`, `local_only`, or `device_only`).
    pub tier_policy: ConfigTierPolicy,
}

/// Storage tier policy restricting where a plugin configuration section may persist (`STRAT-CONFIG-009`).
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ConfigTierPolicy {
    /// Permitted strictly in `tier device` (`vault_shared` and `vault_local` forbidden).
    DeviceOnly,
    /// Permitted in `tier device` and `tier vault_local` (`vault_shared` forbidden).
    LocalOnly,
    /// Permitted across all three tiers (`device`, `vault_shared`, and `vault_local`).
    #[default]
    Portable,
}

impl ConfigTierPolicy {
    /// Returns the canonical lowercase `BareWord` tier policy token.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::DeviceOnly => "device_only",
            Self::LocalOnly => "local_only",
            Self::Portable => "portable",
        }
    }

    /// Parses a manifest `tier_policy` token into [`ConfigTierPolicy`].
    #[must_use]
    pub fn from_str_name(value: &str) -> Option<Self> {
        match value {
            "device_only" => Some(Self::DeviceOnly),
            "local_only" => Some(Self::LocalOnly),
            "portable" => Some(Self::Portable),
            _ => None,
        }
    }
}

/// Declarative `.nom` root Entity Web Component handler inside `plugin.nom` (`STRAT-PLUGIN-005`).
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EntityHandlerSpec {
    /// Target lowercase `.nom` root Entity directive handled by this Web Component.
    pub directive: String,
    /// Numeric precedence; higher values win during entity handler resolution.
    pub priority: u32,
    /// Valid lowercase custom HTML element tag name defined by the plugin UI module.
    pub tag_name: String,
}

/// Interaction mode supported by a registered plugin file handler.
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum FileHandlerMode {
    /// Plugin supports editing and saving matching files.
    Edit,
    /// Plugin renders matching files in read-only display mode.
    #[default]
    View,
}

impl FileHandlerMode {
    /// Returns the canonical lowercase mode identifier.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Edit => "edit",
            Self::View => "view",
        }
    }

    /// Parses a manifest mode token into [`FileHandlerMode`].
    #[must_use]
    pub fn from_str_name(value: &str) -> Option<Self> {
        match value {
            "edit" => Some(Self::Edit),
            "view" => Some(Self::View),
            _ => None,
        }
    }
}

/// Declarative file handler entry registered by a plugin manifest.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileHandlerSpec {
    /// Lowercase dot-prefixed non-`.nom` file extensions handled by this entry (for example `.pdf`).
    pub extensions: Vec<String>,
    /// Optional lowercase MIME types handled by this entry (for example `application/pdf`).
    pub mime_types: Vec<String>,
    /// Interaction mode (`view` or `edit`).
    pub mode: FileHandlerMode,
    /// Numeric precedence; higher values win during handler conflict resolution.
    pub priority: u32,
}

/// Validated parsed representation of a `STRAT-PLUGIN 0.3.0` `plugin.nom` manifest file.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginManifest {
    /// Declared `.nom` Top-Level Block Web Component handlers.
    pub block_handlers: Vec<BlockHandlerSpec>,
    /// Optional explicit `STRAT-CONFIG 0.8.0` section and tier policy declarations.
    pub config_sections: Vec<ConfigSectionSpec>,
    /// Concise human-readable plugin description (empty when omitted).
    pub description: String,
    /// Declared `.nom` root Entity Web Component handlers.
    pub entity_handlers: Vec<EntityHandlerSpec>,
    /// Stable 10-character Base62 `NOM Base 1.0.0` Entity ID from `plugin <entity_id> <modified>`.
    pub entity_id: String,
    /// Declared file handlers for non-`.nom` vault file types.
    pub file_handlers: Vec<FileHandlerSpec>,
    /// Canonical lowercase plugin identifier (`[a-z][a-z0-9-]{0,31}`, zero `_`, `!= "core"`).
    pub id: String,
    /// Human-readable Sentence-case plugin display name.
    pub name: String,
    /// Declared provenance verified against loader scan tier (`core` or `external`).
    pub origin: PluginOrigin,
    /// Explicit capability permissions requested by the plugin.
    pub permissions: Vec<PluginPermission>,
    /// Declared `STRAT-PLUGIN` manifest specification version (`"0.3.0"`).
    pub plugin_spec: String,
    /// True when this bundled Core plugin is mandatory and must stay active.
    pub required: bool,
    /// Declared `STRAT-RULESET 0.5.0` schema files packaged inside the plugin.
    pub rulesets: Vec<RulesetDeclSpec>,
    /// Optional declarative sync and external-change rules.
    pub sync: Option<SyncRuleSpec>,
    /// Optional vanilla JavaScript Web Component UI entrypoint.
    pub ui: Option<UiSpec>,
    /// Declarative App Shell region contributions registered by this plugin.
    pub ui_slots: Vec<UiSlotSpec>,
    /// Core-only starter vault seed `.nom` files bundled with this plugin.
    pub vault_seeds: Vec<VaultSeedSpec>,
    /// Strict Semantic Versioning 2.0.0 version string.
    pub version: String,
    /// Optional compiled WebAssembly module specification.
    pub wasm: Option<WasmSpec>,
}

impl PluginManifest {
    /// Returns true when the manifest declares `permission`.
    #[must_use]
    pub fn has_permission(&self, permission: PluginPermission) -> bool {
        self.permissions.contains(&permission)
    }

    /// Returns all desktop host-privileged permissions declared by this manifest in sorted order.
    #[must_use]
    pub fn host_privileged_permissions(&self) -> Vec<PluginPermission> {
        let mut permissions: Vec<PluginPermission> = self
            .permissions
            .iter()
            .copied()
            .filter(|permission| permission.is_host_privileged())
            .collect();
        permissions.sort_unstable();
        permissions.dedup();
        permissions
    }

    /// Returns true when the manifest requests any feature restricted strictly to verified Core plugins.
    #[must_use]
    pub fn uses_core_only_features(&self) -> bool {
        self.required
            || !self.vault_seeds.is_empty()
            || self
                .ui_slots
                .iter()
                .any(|slot| slot.region == UiRegion::RibbonBottom)
            || self.permissions.iter().any(|permission| {
                matches!(
                    permission,
                    PluginPermission::LogManage | PluginPermission::LogRead
                )
            })
    }

    /// Validates all manifest fields, identifiers, relative paths, cross-field rules, and bounds.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] if any identifier, version, origin rule, path, or bound fails.
    pub fn validate(&self) -> Result<(), PluginError> {
        if self.plugin_spec != PLUGIN_SPEC_VERSION {
            return Err(PluginError::UnsupportedPluginSpec { line: 1 });
        }
        if !is_valid_entity_id(&self.entity_id) {
            return Err(PluginError::ManifestInvalidValue { line: 1 });
        }
        if !is_valid_plugin_identifier(&self.id) {
            return Err(PluginError::InvalidIdentifier);
        }
        validate_display_text(&self.name, MAX_MANIFEST_NAME_SCALARS, "name")?;
        if self.description.chars().count() > MAX_MANIFEST_DESCRIPTION_SCALARS {
            return Err(PluginError::ManifestLimitExceeded {
                limit: MAX_MANIFEST_DESCRIPTION_SCALARS,
            });
        }
        if self.version.trim().is_empty() {
            return Err(PluginError::ManifestMissingField { field: "version" });
        }
        let _ = PluginVersion::parse(&self.version)?;
        validate_permissions_list(&self.permissions)?;
        if self.origin == PluginOrigin::External && self.uses_core_only_features() {
            return Err(PluginError::OriginMismatch);
        }
        validate_file_handlers(&self.file_handlers)?;
        validate_ui_slots(&self.ui_slots)?;
        validate_optional_ui(
            self.ui.as_ref(),
            !self.file_handlers.is_empty() && self.ui_slots.is_empty(),
        )?;
        validate_entity_handlers(
            &self.entity_handlers,
            &self.id,
            self.origin,
            self.ui.is_some(),
        )?;
        validate_block_handlers(
            &self.block_handlers,
            &self.id,
            self.origin,
            self.ui.is_some(),
        )?;
        validate_optional_wasm(self.wasm.as_ref())?;
        validate_rulesets(&self.rulesets)?;
        validate_config_sections(&self.config_sections)?;
        validate_vault_seeds(&self.vault_seeds)?;
        if self.required && self.wasm_mode() == WasmMode::Required {
            return Err(PluginError::ManifestInvalidValue { line: 1 });
        }
        Ok(())
    }

    /// Returns the effective [`WasmMode`] declared by this plugin manifest.
    #[must_use]
    pub fn wasm_mode(&self) -> WasmMode {
        match self.wasm.as_ref().map(|spec| spec.mode) {
            None => WasmMode::None,
            Some(WasmDependencyMode::Optional) => WasmMode::Optional,
            Some(WasmDependencyMode::Required) => WasmMode::Required,
        }
    }
}

/// Provenance classification distinguishing first-party bundled plugins from external plugins.
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PluginOrigin {
    /// Developed and bundled with Stratomicon itself.
    Core,
    /// Loaded from the local vault plugin directory (for example `.stratomicon/plugins/`).
    #[default]
    External,
}

impl PluginOrigin {
    /// Returns the canonical lowercase origin identifier.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Core => "core",
            Self::External => "external",
        }
    }

    /// Parses a manifest origin token into [`PluginOrigin`].
    #[must_use]
    pub fn from_str_name(value: &str) -> Option<Self> {
        match value {
            "core" => Some(Self::Core),
            "external" => Some(Self::External),
            _ => None,
        }
    }
}

/// Explicit capability permission declared in a plugin manifest.
#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, Ord, PartialEq, PartialOrd, Serialize)]
pub enum PluginPermission {
    /// Read allowed module and plugin configuration options through `CoreApi`.
    #[serde(rename = "config:read")]
    ConfigRead,
    /// Write configuration options within the plugin's own scope through `CoreApi`.
    #[serde(rename = "config:write")]
    ConfigWrite,
    /// Read matching files inside the active vault through host APIs.
    #[serde(rename = "file:read")]
    FileRead,
    /// Write matching files inside the active vault through host APIs.
    #[serde(rename = "file:write")]
    FileWrite,
    /// Clear or manage diagnostic log files through `CoreApi` (Core plugins only).
    #[serde(rename = "log:manage")]
    LogManage,
    /// Read diagnostic log snapshots and metadata through `CoreApi` (Core plugins only).
    #[serde(rename = "log:read")]
    LogRead,
    /// Query registered desktop OS applications, launch files with a chosen app, and open a terminal.
    #[serde(rename = "os:launch")]
    OsLaunch,
    /// Provide declarative sync rules and programmatic sync hook decisions.
    #[serde(rename = "sync:rules")]
    SyncRules,
    /// Read desktop OS directory listings, file metadata, places, recents, and directory watches outside the vault.
    #[serde(rename = "system_fs:read")]
    SystemFsRead,
    /// Move desktop OS entries to Trash/Recycle Bin, list Trash, restore entries, and empty Trash.
    #[serde(rename = "system_fs:trash")]
    SystemFsTrash,
    /// Mutate desktop OS files and folders (create, rename, move, copy, compress, delete, chmod).
    #[serde(rename = "system_fs:write")]
    SystemFsWrite,
    /// Execute a sandboxed WebAssembly module bundled with the plugin.
    #[serde(rename = "wasm:execute")]
    WasmExecute,
}

impl PluginPermission {
    /// Returns the canonical `domain:action` capability identifier.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::ConfigRead => "config:read",
            Self::ConfigWrite => "config:write",
            Self::FileRead => "file:read",
            Self::FileWrite => "file:write",
            Self::LogManage => "log:manage",
            Self::LogRead => "log:read",
            Self::OsLaunch => "os:launch",
            Self::SyncRules => "sync:rules",
            Self::SystemFsRead => "system_fs:read",
            Self::SystemFsTrash => "system_fs:trash",
            Self::SystemFsWrite => "system_fs:write",
            Self::WasmExecute => "wasm:execute",
        }
    }

    /// Parses a capability token into [`PluginPermission`].
    #[must_use]
    pub fn from_str_name(value: &str) -> Option<Self> {
        match value {
            "config:read" => Some(Self::ConfigRead),
            "config:write" => Some(Self::ConfigWrite),
            "file:read" => Some(Self::FileRead),
            "file:write" => Some(Self::FileWrite),
            "log:manage" => Some(Self::LogManage),
            "log:read" => Some(Self::LogRead),
            "os:launch" => Some(Self::OsLaunch),
            "sync:rules" => Some(Self::SyncRules),
            "system_fs:read" => Some(Self::SystemFsRead),
            "system_fs:trash" => Some(Self::SystemFsTrash),
            "system_fs:write" => Some(Self::SystemFsWrite),
            "wasm:execute" => Some(Self::WasmExecute),
            _ => None,
        }
    }

    /// Returns true when this permission grants desktop OS host access outside the active vault
    /// and requires explicit hash-pinned user approval in `PluginTrustPolicy`.
    #[must_use]
    pub const fn is_host_privileged(self) -> bool {
        matches!(
            self,
            Self::OsLaunch | Self::SystemFsRead | Self::SystemFsTrash | Self::SystemFsWrite
        )
    }
}

/// Declarative `STRAT-RULESET 0.5.0` schema file entry declared inside `plugin.nom`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RulesetDeclSpec {
    /// Normalized relative `.nom` path inside the plugin package (for example `rulesets/board.nom`).
    pub path: String,
}

/// Canonical App Shell region targeted by a plugin UI contribution (`UI Framework v1`).
#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum UiRegion {
    /// Collapsible lower panel between Left and Right panels below Viewport (region 7).
    BottomPanel,
    /// Left collapsible side panel view (region 2).
    LeftPanel,
    /// Optional bottom bar inside the left side panel (region 2 footer).
    LeftPanelFooter,
    /// Far-left vertical action ribbon (region 4).
    Ribbon,
    /// Core-only bottom area of the far-left ribbon directly above the vault switcher (region 4 bottom).
    RibbonBottom,
    /// Right collapsible side panel view (region 3).
    RightPanel,
    /// Optional bottom bar inside the right side panel (region 3 footer).
    RightPanelFooter,
    /// Settings modal options section contributed by a plugin.
    Settings,
    /// Full-width bottom status bar (region 1).
    StatusBar,
    /// Top chrome titlebar contribution (region 6).
    Titlebar,
    /// Central plugin-replaceable viewport surface (region 5).
    Viewport,
}

impl UiRegion {
    /// Returns the canonical lowercase `snake_case` slot region identifier.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::BottomPanel => "bottom_panel",
            Self::LeftPanel => "left_panel",
            Self::LeftPanelFooter => "left_panel_footer",
            Self::Ribbon => "ribbon",
            Self::RibbonBottom => "ribbon_bottom",
            Self::RightPanel => "right_panel",
            Self::RightPanelFooter => "right_panel_footer",
            Self::Settings => "settings",
            Self::StatusBar => "status_bar",
            Self::Titlebar => "titlebar",
            Self::Viewport => "viewport",
        }
    }

    /// Parses a manifest region token into [`UiRegion`].
    #[must_use]
    pub fn from_str_name(value: &str) -> Option<Self> {
        match value {
            "bottom_panel" => Some(Self::BottomPanel),
            "left_panel" => Some(Self::LeftPanel),
            "left_panel_footer" => Some(Self::LeftPanelFooter),
            "ribbon" => Some(Self::Ribbon),
            "ribbon_bottom" => Some(Self::RibbonBottom),
            "right_panel" => Some(Self::RightPanel),
            "right_panel_footer" => Some(Self::RightPanelFooter),
            "settings" => Some(Self::Settings),
            "status_bar" => Some(Self::StatusBar),
            "titlebar" => Some(Self::Titlebar),
            "viewport" => Some(Self::Viewport),
            _ => None,
        }
    }
}

/// Horizontal alignment inside bar-style shell slots (`status_bar`, panel footers).
#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum UiSlotAlignment {
    /// Align contribution toward the start (left) edge.
    Left,
    /// Align contribution toward the end (right) edge.
    Right,
}

impl UiSlotAlignment {
    /// Returns the canonical lowercase alignment identifier.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Left => "left",
            Self::Right => "right",
        }
    }

    /// Parses a manifest alignment token into [`UiSlotAlignment`].
    #[must_use]
    pub fn from_str_name(value: &str) -> Option<Self> {
        match value {
            "left" => Some(Self::Left),
            "right" => Some(Self::Right),
            _ => None,
        }
    }
}

/// Declarative App Shell UI slot contribution declared inside `plugin.nom`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiSlotSpec {
    /// Optional horizontal alignment inside bar-style regions.
    pub align: Option<UiSlotAlignment>,
    /// True when this contribution is the preferred default view for its region.
    pub default: bool,
    /// Optional validated icon token identifier rendered in headers or the ribbon.
    pub icon: Option<String>,
    /// Stable lowercase slot identifier unique within the owning plugin.
    pub id: String,
    /// Deterministic display sort order (lower numbers render first).
    pub order: u32,
    /// Target App Shell region.
    pub region: UiRegion,
    /// True when a `viewport` contribution requests shell-managed tabs in the titlebar.
    pub tabs: bool,
    /// Optional custom HTML element tag name backing this slot.
    pub tag_name: Option<String>,
    /// Human-readable Sentence-case display label or tooltip.
    pub title: String,
}

/// Optional vanilla JavaScript Web Component UI specification.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiSpec {
    /// Normalized safe relative path to the ES module entry file (for example `ui/pdf-viewer.js`).
    pub entry: String,
    /// Optional normalized safe relative path to a CSS stylesheet.
    pub styles: Option<String>,
    /// Optional custom element tag name registered by the entry module (for example `stratomicon-pdf-viewer`).
    pub tag_name: Option<String>,
}

/// Core-only starter vault seed declaration inside `plugin.nom` (`STRAT-PLUGIN-005`).
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultSeedSpec {
    /// Normalized relative `.nom` path inside the Core plugin package.
    pub source: String,
    /// Normalized vault-relative destination `.nom` path seeded into empty vaults.
    pub target: String,
}

/// Declares whether a plugin's bundled WebAssembly module is optional or strictly required.
#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum WasmDependencyMode {
    /// Plugin degrades gracefully and stays active when WASM execution is disabled.
    Optional,
    /// Plugin cannot operate without WASM and is automatically disabled when WASM is off.
    Required,
}

impl WasmDependencyMode {
    /// Returns the canonical lowercase WASM dependency mode identifier.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Optional => "optional",
            Self::Required => "required",
        }
    }

    /// Parses a manifest `wasm.mode` token into [`WasmDependencyMode`].
    #[must_use]
    pub fn from_str_name(value: &str) -> Option<Self> {
        match value {
            "optional" => Some(Self::Optional),
            "required" => Some(Self::Required),
            _ => None,
        }
    }
}

/// Effective WebAssembly dependency classification exposed for a plugin manifest.
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum WasmMode {
    /// Plugin does not declare a WebAssembly module.
    #[default]
    None,
    /// Plugin declares an optional WebAssembly module and degrades gracefully when WASM is off.
    Optional,
    /// Plugin requires WebAssembly and is automatically disabled when WASM execution is off.
    Required,
}

impl WasmMode {
    /// Returns the canonical lowercase WASM mode identifier.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::Optional => "optional",
            Self::Required => "required",
        }
    }
}

/// Optional compiled WebAssembly module specification.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WasmSpec {
    /// Declared command names callable through `stratomicon_invoke`.
    pub commands: Vec<String>,
    /// Declared lifecycle sync hooks callable through `stratomicon_sync_hook`.
    pub hooks: Vec<SyncHookKind>,
    /// Declares whether the plugin degrades gracefully (`optional`) or disables (`required`) without WASM.
    pub mode: WasmDependencyMode,
    /// Normalized safe relative path to the `.wasm` module artifact.
    pub path: String,
}

/// Validates a custom HTML element tag name (`[a-z][a-z0-9-]*-[a-z0-9-]*[a-z0-9]`, `3..=64` bytes).
#[must_use]
pub fn is_valid_custom_element_tag(candidate: &str) -> bool {
    library_is_valid_custom_element_tag(candidate)
}

/// Validates a canonical `STRAT-PLUGIN 0.3.0` plugin ID (`[a-z][a-z0-9-]{0,31}`, zero `_`, `!= "core"`).
#[must_use]
pub fn is_valid_plugin_identifier(candidate: &str) -> bool {
    is_valid_plugin_id(candidate)
}

/// Validates a vault-relative `.nom` target path declared by a Core `vault_seed` block.
///
/// # Errors
///
/// Returns [`PluginError::InvalidRelativePath`] when length, containment, segment safety,
/// reserved Windows device names, or `.nom` extension checks fail.
pub fn validate_vault_seed_target_path(raw_path: &str) -> Result<String, PluginError> {
    if raw_path.is_empty()
        || raw_path.len() > MAX_PLUGIN_ASSET_PATH_BYTES
        || raw_path.trim() != raw_path
        || has_unsafe_relative_path_pattern(raw_path)
    {
        return Err(PluginError::InvalidRelativePath);
    }
    for segment in raw_path.split('/') {
        if !is_valid_folder_name(segment) {
            return Err(PluginError::InvalidRelativePath);
        }
    }
    if !has_non_empty_extension(raw_path, ".nom") {
        return Err(PluginError::InvalidRelativePath);
    }
    Ok(raw_path.to_owned())
}

/// Validates a strict relative path inside a plugin package (`STRAT-PLUGIN-007`).
///
/// Rejects empty strings, leading/trailing whitespace, leading `/`, `./`, or `\`, trailing `/`,
/// backslashes, colons, `.` / `..` / hidden dot-segments, NUL/control/BiDi scalars, and paths
/// longer than [`MAX_PLUGIN_ASSET_PATH_BYTES`].
///
/// # Errors
///
/// Returns [`PluginError::InvalidRelativePath`] on any path syntax or containment violation.
pub fn normalize_plugin_relative_path(raw_path: &str) -> Result<String, PluginError> {
    if raw_path.is_empty()
        || raw_path.len() > MAX_PLUGIN_ASSET_PATH_BYTES
        || raw_path.trim() != raw_path
        || raw_path.as_bytes().contains(&0)
        || raw_path.starts_with('/')
        || raw_path.starts_with('\\')
        || raw_path.ends_with('/')
        || raw_path.ends_with('\\')
        || raw_path.contains(':')
        || raw_path.contains('\\')
    {
        return Err(PluginError::InvalidRelativePath);
    }

    let mut segment_count: usize = 0;
    for segment in raw_path.split('/') {
        validate_plugin_path_segment(segment)?;
        segment_count += 1;
    }
    if segment_count == 0 {
        return Err(PluginError::InvalidRelativePath);
    }
    Ok(raw_path.to_owned())
}

/// Validates a manifest-declared runtime path (`ui.entry`, `ui.styles`, `wasm.path`, `ruleset_file.path`),
/// rejecting excluded top-level development directories (`node_modules`, `target`, `tests`, `wasm`).
///
/// # Errors
///
/// Returns [`PluginError::InvalidRelativePath`] when path rules or dev-tree exclusions fail.
pub fn validate_manifest_runtime_path(raw_path: &str) -> Result<String, PluginError> {
    let normalized = normalize_plugin_relative_path(raw_path)?;
    let top_segment = normalized.split('/').next().unwrap_or("");
    if PLUGIN_PACKAGE_EXCLUDED_TOP_DIRS.contains(&top_segment) {
        return Err(PluginError::InvalidRelativePath);
    }
    Ok(normalized)
}

/// Returns true when `path` ends with `extension` (ASCII case-insensitive) and has a non-empty stem.
fn has_non_empty_extension(path: &str, extension: &str) -> bool {
    let file_name = path.rsplit('/').next().unwrap_or(path);
    file_name.len() > extension.len()
        && file_name[file_name.len() - extension.len()..].eq_ignore_ascii_case(extension)
}

/// Validates `config_section` bounds, suffix syntax, uniqueness, and optional descriptions.
fn validate_config_sections(sections: &[ConfigSectionSpec]) -> Result<(), PluginError> {
    if sections.len() > MAX_MANIFEST_CONFIG_SECTIONS {
        return Err(PluginError::ManifestLimitExceeded {
            limit: MAX_MANIFEST_CONFIG_SECTIONS,
        });
    }
    let mut seen_sections = HashSet::with_capacity(sections.len());
    for spec in sections {
        if !is_valid_config_section_suffix(&spec.section)
            || !seen_sections.insert(spec.section.as_str())
        {
            return Err(PluginError::ManifestInvalidValue { line: 1 });
        }
        if let Some(description) = &spec.description {
            let scalar_count = description.chars().count();
            if scalar_count == 0 {
                return Err(PluginError::ManifestInvalidValue { line: 1 });
            }
            if scalar_count > MAX_MANIFEST_DESCRIPTION_SCALARS {
                return Err(PluginError::ManifestLimitExceeded {
                    limit: MAX_MANIFEST_DESCRIPTION_SCALARS,
                });
            }
        }
    }
    Ok(())
}

/// Validates a required non-blank display label against a Unicode scalar length cap.
fn validate_display_text(
    text: &str,
    max_scalars: usize,
    field: &'static str,
) -> Result<(), PluginError> {
    if text.trim().is_empty() {
        return Err(PluginError::ManifestMissingField { field });
    }
    if text.chars().count() > max_scalars {
        return Err(PluginError::ManifestLimitExceeded { limit: max_scalars });
    }
    Ok(())
}

/// Validates declared `file_handler` entries against bounds and non-`.nom` rules.
fn validate_file_handlers(handlers: &[FileHandlerSpec]) -> Result<(), PluginError> {
    if handlers.len() > MAX_MANIFEST_FILE_HANDLERS {
        return Err(PluginError::ManifestLimitExceeded {
            limit: MAX_MANIFEST_FILE_HANDLERS,
        });
    }
    for handler in handlers {
        if handler.extensions.is_empty() && handler.mime_types.is_empty() {
            return Err(PluginError::ManifestMissingField {
                field: "extensions",
            });
        }
        validate_handler_extensions(&handler.extensions)?;
    }
    Ok(())
}

/// Validates normalized dot-prefixed non-`.nom` extensions inside one [`FileHandlerSpec`].
fn validate_handler_extensions(extensions: &[String]) -> Result<(), PluginError> {
    let mut seen = HashSet::with_capacity(extensions.len());
    for extension in extensions {
        let Some(stripped) = extension.strip_prefix('.') else {
            return Err(PluginError::ManifestInvalidValue { line: 1 });
        };
        if stripped.is_empty()
            || stripped.len() > 32
            || stripped.eq_ignore_ascii_case("nom")
            || !seen.insert(extension.as_str())
        {
            return Err(PluginError::ManifestInvalidValue { line: 1 });
        }
    }
    Ok(())
}

/// Validates optional UI specification paths, file extensions, and custom-element tag name.
fn validate_optional_ui(
    ui_spec: Option<&UiSpec>,
    require_tag_name: bool,
) -> Result<(), PluginError> {
    let Some(spec) = ui_spec else {
        return Ok(());
    };
    let entry = validate_manifest_runtime_path(&spec.entry)?;
    if !(has_non_empty_extension(&entry, ".js") || has_non_empty_extension(&entry, ".mjs")) {
        return Err(PluginError::InvalidRelativePath);
    }
    if let Some(styles) = &spec.styles {
        let normalized_styles = validate_manifest_runtime_path(styles)?;
        if !has_non_empty_extension(&normalized_styles, ".css") {
            return Err(PluginError::InvalidRelativePath);
        }
    }
    match &spec.tag_name {
        Some(tag) => {
            if !is_valid_custom_element_tag(tag) {
                return Err(PluginError::ManifestInvalidValue { line: 1 });
            }
        }
        None if require_tag_name => {
            return Err(PluginError::ManifestMissingField { field: "tag_name" });
        }
        None => {}
    }
    Ok(())
}

/// Validates optional WASM specification path, command identifiers, and hook uniqueness.
fn validate_optional_wasm(wasm_spec: Option<&WasmSpec>) -> Result<(), PluginError> {
    let Some(spec) = wasm_spec else {
        return Ok(());
    };
    let normalized = validate_manifest_runtime_path(&spec.path)?;
    if !has_non_empty_extension(&normalized, ".wasm") {
        return Err(PluginError::InvalidRelativePath);
    }
    let mut seen_commands = HashSet::with_capacity(spec.commands.len());
    for command in &spec.commands {
        if !is_valid_lowercase_identifier(command) {
            return Err(PluginError::InvalidCommandName);
        }
        if !seen_commands.insert(command.as_str()) {
            return Err(PluginError::ManifestInvalidValue { line: 1 });
        }
    }
    let mut seen_hooks = HashSet::with_capacity(spec.hooks.len());
    for hook in &spec.hooks {
        if !seen_hooks.insert(*hook) {
            return Err(PluginError::ManifestInvalidValue { line: 1 });
        }
    }
    Ok(())
}

/// Validates permission count bounds and uniqueness.
fn validate_permissions_list(permissions: &[PluginPermission]) -> Result<(), PluginError> {
    if permissions.len() > MAX_MANIFEST_PERMISSIONS {
        return Err(PluginError::ManifestLimitExceeded {
            limit: MAX_MANIFEST_PERMISSIONS,
        });
    }
    let mut seen = HashSet::with_capacity(permissions.len());
    for permission in permissions {
        if !seen.insert(*permission) {
            return Err(PluginError::ManifestInvalidValue { line: 1 });
        }
    }
    Ok(())
}

/// Validates one slash-separated path segment inside a plugin root directory.
fn validate_plugin_path_segment(segment: &str) -> Result<(), PluginError> {
    if segment.is_empty() || segment == "." || segment == ".." || segment.starts_with('.') {
        return Err(PluginError::InvalidRelativePath);
    }
    if segment.chars().any(is_forbidden_control_or_bidi) {
        return Err(PluginError::InvalidRelativePath);
    }
    Ok(())
}

/// Validates declared `ruleset_file` entries for bounds, `.nom` suffix, non-`plugin.nom`, and uniqueness.
fn validate_rulesets(rulesets: &[RulesetDeclSpec]) -> Result<(), PluginError> {
    if rulesets.len() > MAX_MANIFEST_RULESETS {
        return Err(PluginError::ManifestLimitExceeded {
            limit: MAX_MANIFEST_RULESETS,
        });
    }
    let mut seen_paths = HashSet::with_capacity(rulesets.len());
    for spec in rulesets {
        let normalized = validate_manifest_runtime_path(&spec.path)?;
        if !has_non_empty_extension(&normalized, ".nom")
            || normalized.eq_ignore_ascii_case(PLUGIN_MANIFEST_FILE_NAME)
        {
            return Err(PluginError::InvalidRelativePath);
        }
        if !seen_paths.insert(normalized) {
            return Err(PluginError::ManifestInvalidValue { line: 1 });
        }
    }
    Ok(())
}

/// Returns true when `directive` is a reserved Layer 1 or meta-schema directive name.
fn is_reserved_handler_directive(directive: &str) -> bool {
    matches!(directive, "NOM" | "deleted" | "ruleset")
}

/// Validates a handler directive name and External `<plugin_id>_` namespace ownership (`STRAT-PLUGIN-005`).
fn validate_handler_directive(
    directive: &str,
    plugin_id: &str,
    origin: PluginOrigin,
) -> Result<(), PluginError> {
    if is_reserved_handler_directive(directive) || !is_valid_lowercase_identifier(directive) {
        return Err(PluginError::ManifestInvalidValue { line: 1 });
    }
    if origin == PluginOrigin::External {
        let Some(rest) = directive
            .strip_prefix(plugin_id)
            .and_then(|after_id| after_id.strip_prefix('_'))
        else {
            return Err(PluginError::InvalidDirectiveNamespace);
        };
        if !rest.as_bytes().first().is_some_and(u8::is_ascii_lowercase) {
            return Err(PluginError::InvalidDirectiveNamespace);
        }
    }
    Ok(())
}

/// Validates declared `entity_handler` entries for bounds, `ui` prerequisite, namespace, and uniqueness.
fn validate_entity_handlers(
    handlers: &[EntityHandlerSpec],
    plugin_id: &str,
    origin: PluginOrigin,
    has_ui: bool,
) -> Result<(), PluginError> {
    if handlers.len() > MAX_MANIFEST_ENTITY_HANDLERS {
        return Err(PluginError::ManifestLimitExceeded {
            limit: MAX_MANIFEST_ENTITY_HANDLERS,
        });
    }
    if !handlers.is_empty() && !has_ui {
        return Err(PluginError::ManifestMissingField { field: "ui" });
    }
    let mut seen_directives = HashSet::with_capacity(handlers.len());
    for handler in handlers {
        validate_handler_directive(&handler.directive, plugin_id, origin)?;
        if !is_valid_custom_element_tag(&handler.tag_name)
            || !seen_directives.insert(handler.directive.as_str())
        {
            return Err(PluginError::ManifestInvalidValue { line: 1 });
        }
    }
    Ok(())
}

/// Validates declared `block_handler` entries for bounds, `ui` prerequisite, namespace, and non-overlapping targets.
fn validate_block_handlers(
    handlers: &[BlockHandlerSpec],
    plugin_id: &str,
    origin: PluginOrigin,
    has_ui: bool,
) -> Result<(), PluginError> {
    if handlers.len() > MAX_MANIFEST_BLOCK_HANDLERS {
        return Err(PluginError::ManifestLimitExceeded {
            limit: MAX_MANIFEST_BLOCK_HANDLERS,
        });
    }
    if !handlers.is_empty() && !has_ui {
        return Err(PluginError::ManifestMissingField { field: "ui" });
    }
    let mut seen_pairs: HashSet<(&str, &str)> = HashSet::with_capacity(handlers.len());
    let mut seen_wildcards: HashSet<&str> = HashSet::new();
    let mut seen_explicit: HashSet<&str> = HashSet::new();
    for handler in handlers {
        validate_handler_directive(&handler.directive, plugin_id, origin)?;
        if !is_valid_custom_element_tag(&handler.tag_name) {
            return Err(PluginError::ManifestInvalidValue { line: 1 });
        }
        validate_block_handler_targets(
            &handler.directive,
            &handler.applies_to,
            &mut seen_pairs,
            &mut seen_wildcards,
            &mut seen_explicit,
        )?;
    }
    Ok(())
}

/// Validates `applies_to` targets for one `block_handler` without nested manifest loops.
fn validate_block_handler_targets<'a>(
    directive: &'a str,
    applies_to: &'a [String],
    seen_pairs: &mut HashSet<(&'a str, &'a str)>,
    seen_wildcards: &mut HashSet<&'a str>,
    seen_explicit: &mut HashSet<&'a str>,
) -> Result<(), PluginError> {
    if applies_to.is_empty() {
        return Err(PluginError::ManifestInvalidValue { line: 1 });
    }
    if applies_to.len() > MAX_MANIFEST_HANDLER_TARGETS {
        return Err(PluginError::ManifestLimitExceeded {
            limit: MAX_MANIFEST_HANDLER_TARGETS,
        });
    }
    let mut has_wildcard = false;
    let mut has_explicit = false;
    for target in applies_to {
        if target == "*" {
            has_wildcard = true;
            if has_explicit
                || seen_explicit.contains(directive)
                || !seen_wildcards.insert(directive)
            {
                return Err(PluginError::ManifestInvalidValue { line: 1 });
            }
        } else {
            has_explicit = true;
            if has_wildcard
                || is_reserved_handler_directive(target)
                || !is_valid_lowercase_identifier(target)
                || seen_wildcards.contains(directive)
            {
                return Err(PluginError::ManifestInvalidValue { line: 1 });
            }
            seen_explicit.insert(directive);
        }
        if !seen_pairs.insert((directive, target.as_str())) {
            return Err(PluginError::ManifestInvalidValue { line: 1 });
        }
    }
    Ok(())
}

/// Validates Core `vault_seed` entries for bounds, runtime `.nom` source, vault-relative `.nom` target, and uniqueness.
fn validate_vault_seeds(seeds: &[VaultSeedSpec]) -> Result<(), PluginError> {
    if seeds.len() > MAX_MANIFEST_VAULT_SEEDS {
        return Err(PluginError::ManifestLimitExceeded {
            limit: MAX_MANIFEST_VAULT_SEEDS,
        });
    }
    let mut seen_sources = HashSet::with_capacity(seeds.len());
    let mut seen_targets = HashSet::with_capacity(seeds.len());
    for spec in seeds {
        let normalized_source = validate_manifest_runtime_path(&spec.source)?;
        if !has_non_empty_extension(&normalized_source, ".nom")
            || normalized_source.eq_ignore_ascii_case(PLUGIN_MANIFEST_FILE_NAME)
        {
            return Err(PluginError::InvalidRelativePath);
        }
        if !seen_sources.insert(normalized_source) {
            return Err(PluginError::ManifestInvalidValue { line: 1 });
        }
        let normalized_target = validate_vault_seed_target_path(&spec.target)?;
        if !seen_targets.insert(normalized_target.to_ascii_lowercase()) {
            return Err(PluginError::ManifestInvalidValue { line: 1 });
        }
    }
    Ok(())
}

/// Validates declared UI slot identifiers, titles, optional icons/tag names, bounds, and uniqueness.
fn validate_ui_slots(ui_slots: &[UiSlotSpec]) -> Result<(), PluginError> {
    if ui_slots.len() > MAX_MANIFEST_UI_SLOTS {
        return Err(PluginError::ManifestLimitExceeded {
            limit: MAX_MANIFEST_UI_SLOTS,
        });
    }
    let mut seen_ids = HashSet::with_capacity(ui_slots.len());
    for slot in ui_slots {
        if !is_valid_lowercase_identifier(&slot.id) || !seen_ids.insert(slot.id.as_str()) {
            return Err(PluginError::ManifestInvalidValue { line: 1 });
        }
        validate_display_text(&slot.title, MAX_MANIFEST_NAME_SCALARS, "title")?;
        if let Some(icon) = &slot.icon {
            if !is_valid_lowercase_identifier(icon) {
                return Err(PluginError::ManifestInvalidValue { line: 1 });
            }
        }
        if let Some(tag_name) = &slot.tag_name {
            if !is_valid_custom_element_tag(tag_name) {
                return Err(PluginError::ManifestInvalidValue { line: 1 });
            }
        }
    }
    Ok(())
}
