// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Declarative `STRAT-PLUGIN 0.3.0` data model and constants for `plugin.nom` manifests.

use serde::{Deserialize, Serialize};

use crate::sync_contract::{SyncHookKind, SyncRuleSpec};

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

/// Maximum permitted `ruleset_file` blocks inside a single plugin manifest.
pub const MAX_MANIFEST_RULESETS: usize = 16;

/// Maximum permitted `ui_slot` blocks inside a single plugin manifest.
pub const MAX_MANIFEST_UI_SLOTS: usize = 32;

/// Maximum permitted `vault_seed` blocks inside a single Core plugin manifest (`STRAT-PLUGIN-006`).
pub const MAX_MANIFEST_VAULT_SEEDS: usize = 32;

/// Maximum permitted `view_file` blocks inside a single plugin manifest (`STRAT-PLUGIN 0.4.0-draft`).
pub const MAX_MANIFEST_VIEWS: usize = 32;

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
    /// Declared zero-code `.nom` declarative view files bundled with this plugin.
    pub views: Vec<ViewDeclSpec>,
    /// Optional compiled WebAssembly module specification.
    pub wasm: Option<WasmSpec>,
}

impl PluginManifest {
    /// Returns true when the manifest declares `permission`.
    #[must_use]
    pub fn has_permission(&self, permission: PluginPermission) -> bool {
        self.permissions.contains(&permission)
    }

    /// Returns true when the manifest declares any frontend JavaScript UI surface
    /// (`ui`, `ui_slot`, `entity_handler`, or `block_handler`).
    #[must_use]
    pub fn has_ui_script(&self) -> bool {
        self.ui.is_some()
            || !self.ui_slots.is_empty()
            || !self.entity_handlers.is_empty()
            || !self.block_handlers.is_empty()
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

/// Declarative zero-code `.nom` view file entry declared inside `plugin.nom` (`STRAT-PLUGIN 0.4.0-draft`).
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ViewDeclSpec {
    /// Normalized relative `.nom` path inside the plugin package (for example `views/tasks-board.nom`).
    pub path: String,
}

/// Canonical App Shell region targeted by a plugin UI contribution (`UI Framework 0.1.0`).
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
