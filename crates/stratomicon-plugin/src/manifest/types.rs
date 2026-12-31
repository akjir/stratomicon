// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Declarative `STRAT-PLUGIN 0.5.0` data model and constants for `plugin.nom` manifests.

use serde::{Deserialize, Serialize};

use crate::sync_contract::{SyncHookKind, SyncRuleSpec};

/// Default file handler priority when omitted in `plugin.nom`.
pub const DEFAULT_HANDLER_PRIORITY: u32 = 100;

/// Default sort order applied to UI slot contributions when omitted in `plugin.nom`.
pub const DEFAULT_UI_SLOT_ORDER: u32 = 100;

/// Default minimum height in pixels for a Tile Window slot (`region window`).
pub const DEFAULT_WINDOW_MIN_HEIGHT: u32 = 180;

/// Default minimum width in pixels for a Tile Window slot (`region window`).
pub const DEFAULT_WINDOW_MIN_WIDTH: u32 = 280;

/// Maximum permitted `block_handler` blocks inside a single plugin manifest (`STRAT-PLUGIN-006`).
pub const MAX_MANIFEST_BLOCK_HANDLERS: usize = 64;

/// Maximum permitted raw UTF-8 byte length of a single `plugin.nom` manifest (`256 KiB`).
pub const MAX_MANIFEST_BYTES: usize = 262_144;

/// Maximum permitted `config_section` blocks inside a single plugin manifest (`STRAT-CONFIG-012`).
pub const MAX_MANIFEST_CONFIG_SECTIONS: usize = 8;

/// Maximum permitted plugin dependencies inside `plugin.requires` (`STRAT-PLUGIN-004`).
pub const MAX_MANIFEST_DEPENDENCIES: usize = 16;

/// Maximum permitted open-brace nesting depth inside `plugin.nom` (`STRAT-PLUGIN-006`).
pub const MAX_MANIFEST_DEPTH: usize = 2;

/// Maximum permitted Unicode scalar count for `description` fields in `plugin.nom`.
pub const MAX_MANIFEST_DESCRIPTION_SCALARS: usize = 512;

/// Maximum permitted `entity_handler` blocks inside a single plugin manifest (`STRAT-PLUGIN-006`).
pub const MAX_MANIFEST_ENTITY_HANDLERS: usize = 32;

/// Maximum permitted `file_handler` blocks inside a single plugin manifest.
pub const MAX_MANIFEST_FILE_HANDLERS: usize = 32;

/// Maximum permitted Core-only `global_read_domains` or `global_write_domains` entries inside a
/// single plugin manifest (`STRAT-PLUGIN-004`).
pub const MAX_MANIFEST_GLOBAL_DOMAINS: usize = 8;

/// Maximum permitted target entity directives in one `block_handler.applies_to` field.
pub const MAX_MANIFEST_HANDLER_TARGETS: usize = 64;

/// Maximum permitted `link_handler` blocks inside a single plugin manifest (`STRAT-PLUGIN-006`).
pub const MAX_MANIFEST_LINK_HANDLERS: usize = 16;

/// Maximum permitted Unicode scalar count for `plugin.name` and `ui_slot.title`.
pub const MAX_MANIFEST_NAME_SCALARS: usize = 128;

/// Maximum permitted capability tokens inside `plugin.permissions`.
pub const MAX_MANIFEST_PERMISSIONS: usize = 32;

/// Maximum permitted `ruleset_file` blocks inside a single plugin manifest.
pub const MAX_MANIFEST_RULESETS: usize = 16;

/// Maximum permitted capability tokens inside a single `ui_slot.capabilities` field.
pub const MAX_MANIFEST_SLOT_CAPABILITIES: usize = 8;

/// Maximum permitted `thumbnail_provider` blocks inside a single plugin manifest.
pub const MAX_MANIFEST_THUMBNAIL_PROVIDERS: usize = 16;

/// Maximum permitted `ui_slot` blocks inside a single plugin manifest.
pub const MAX_MANIFEST_UI_SLOTS: usize = 32;

/// Maximum permitted `vault_seed` blocks inside a single Core plugin manifest (`STRAT-PLUGIN-006`).
pub const MAX_MANIFEST_VAULT_SEEDS: usize = 32;

/// Maximum permitted `view_file` blocks inside a single plugin manifest (`STRAT-PLUGIN 0.5.0`).
pub const MAX_MANIFEST_VIEWS: usize = 32;

/// Maximum permitted byte length of a relative plugin asset path (`STRAT-PLUGIN-007`).
pub const MAX_PLUGIN_ASSET_PATH_BYTES: usize = 256;

/// Maximum permitted UTF-8 byte length of one packaged `ruleset_file` `.nom` file (`256 KiB`).
pub const MAX_RULESET_FILE_BYTES: usize = 262_144;

/// Maximum permitted UTF-8 byte length of one packaged `vault_seed` `.nom` file (`256 KiB`).
pub const MAX_SEED_FILE_BYTES: usize = 262_144;

/// Maximum permitted `min_height` declaration for a Tile Window slot (`region window`).
pub const MAX_WINDOW_MIN_HEIGHT: u32 = 1_200;

/// Maximum permitted `min_width` declaration for a Tile Window slot (`region window`).
pub const MAX_WINDOW_MIN_WIDTH: u32 = 1_600;

/// Minimum permitted `min_height` declaration for a Tile Window slot (`region window`).
pub const MIN_WINDOW_MIN_HEIGHT: u32 = 140;

/// Minimum permitted `min_width` declaration for a Tile Window slot (`region window`).
pub const MIN_WINDOW_MIN_WIDTH: u32 = 180;

/// Canonical manifest filename at the root of every plugin directory or `.nomp` archive.
pub const PLUGIN_MANIFEST_FILE_NAME: &str = "plugin.nom";

/// Exact supported `STRAT-PLUGIN` manifest specification version (`STRAT-PLUGIN-004`).
pub const PLUGIN_SPEC_VERSION: &str = "0.5.0";

/// Maximum permitted extension entries inside one `file_handler.extensions` field (`STRAT-PLUGIN-005`).
pub(crate) const MAX_MANIFEST_FILE_HANDLER_EXTENSIONS: usize = 64;

/// Maximum permitted MIME type entries inside one `file_handler.mime_types` field (`STRAT-PLUGIN-005`).
pub(crate) const MAX_MANIFEST_FILE_HANDLER_MIME_TYPES: usize = 64;

/// Maximum permitted command names inside one `wasm.commands` field (`STRAT-PLUGIN-005`).
pub(crate) const MAX_MANIFEST_WASM_COMMANDS: usize = 64;

/// Maximum permitted sync hook kinds inside one `wasm.hooks` field (`STRAT-PLUGIN-005`).
pub(crate) const MAX_MANIFEST_WASM_HOOKS: usize = 3;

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

/// Declarative settings section declaration inside `plugin.nom` (`STRAT-PLUGIN-005`).
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigSectionSpec {
    /// When `true`, the Host Settings view natively renders a schema-driven `createConfigForm`
    /// section from `<plugin_id>::<section>` without loading plugin JS or spawning an iframe.
    #[serde(default)]
    pub auto_form: bool,
    /// Optional plain-text documentation for Settings UI and MCP schema inspection.
    pub description: Option<String>,
    /// Validated `<section>` suffix (`[a-z][a-z0-9-]{0,29}`, zero `_`) owning `<plugin_id>::<section>`.
    pub section: String,
    /// Optional sort order applied when `auto_form` registers a native Host Settings section.
    #[serde(default)]
    pub settings_order: Option<u32>,
    /// Optional display title applied when `auto_form` registers a native Host Settings section.
    #[serde(default)]
    pub settings_title: Option<String>,
    /// Storage bucket where this plugin settings section persists (`device`, `vault_local`, or `vault_shared`).
    #[serde(default)]
    pub storage_bucket: SettingsSectionBucket,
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
    /// Optional `ui_slot` (`region window`) identifier opening handled files directly in a Tile Window.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub window_slot: Option<String>,
}

/// Declarative external link or local-path handler registered by a plugin manifest (`STRAT-PLUGIN-005`).
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkHandlerSpec {
    /// Numeric precedence; higher values win during handler conflict resolution.
    pub priority: u32,
    /// Link target kinds handled by this entry (`url` and/or `local_path`).
    pub targets: Vec<LinkTargetKind>,
    /// `ui_slot` (`region window`) identifier opening handled links in this plugin's Tile Window.
    pub window_slot: String,
}

/// Supported link target category routed through configurable Link handling preferences.
#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum LinkTargetKind {
    /// Local OS filesystem path (`file:///...`, `/...`, `~/...`, or `C:/...`).
    LocalPath,
    /// Safe web URL (`http://` or `https://`).
    Url,
}

impl LinkTargetKind {
    /// Returns the canonical lowercase target identifier (`"url"` or `"local_path"`).
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::LocalPath => "local_path",
            Self::Url => "url",
        }
    }

    /// Parses a manifest or config link-target token into [`LinkTargetKind`].
    #[must_use]
    pub fn from_str_name(value: &str) -> Option<Self> {
        match value {
            "local_path" => Some(Self::LocalPath),
            "url" => Some(Self::Url),
            _ => None,
        }
    }
}

/// Validated parsed representation of a `STRAT-PLUGIN 0.5.0` `plugin.nom` manifest file.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginManifest {
    /// Declared `.nom` Top-Level Block Web Component handlers.
    pub block_handlers: Vec<BlockHandlerSpec>,
    /// Optional explicit settings section and storage bucket declarations.
    pub config_sections: Vec<ConfigSectionSpec>,
    /// Concise human-readable plugin description (empty when omitted).
    pub description: String,
    /// Declared `.nom` root Entity Web Component handlers.
    pub entity_handlers: Vec<EntityHandlerSpec>,
    /// Stable 10-character Base62 `NOM Base 1.0.0` Entity ID from `plugin <entity_id> <modified>`.
    pub entity_id: String,
    /// Declared file handlers for non-`.nom` vault file types.
    pub file_handlers: Vec<FileHandlerSpec>,
    /// Core-only Global Store domains readable by this plugin (for example `app`, `core`, `editor`, `global`, `history`, `logging`, `sync`, `thumbnails`).
    #[serde(default)]
    pub global_read_domains: Vec<String>,
    /// Core-only Global Store domains writable by this plugin (for example `editor`, `history`, `logging`, `sync`).
    #[serde(default)]
    pub global_write_domains: Vec<String>,
    /// Canonical lowercase plugin identifier (`[a-z][a-z0-9-]{0,31}`, zero `_`, `!= "core"`).
    pub id: String,
    /// Declared external URL and local-path handlers.
    #[serde(default)]
    pub link_handlers: Vec<LinkHandlerSpec>,
    /// Human-readable Sentence-case plugin display name.
    pub name: String,
    /// Declared provenance verified against loader scan tier (`core` or `external`).
    pub origin: PluginOrigin,
    /// Explicit capability permissions requested by the plugin.
    pub permissions: Vec<PluginPermission>,
    /// Declared `STRAT-PLUGIN` manifest specification version (`"0.5.0"`).
    pub plugin_spec: String,
    /// True when this bundled Core plugin is mandatory and must stay active.
    pub required: bool,
    /// Optional canonical IDs of plugins that must be active for this plugin to activate.
    #[serde(default)]
    pub requires: Vec<String>,
    /// Declared `STRAT-RULESET 0.5.0` schema files packaged inside the plugin.
    pub rulesets: Vec<RulesetDeclSpec>,
    /// Optional declarative sync and external-change rules.
    pub sync: Option<SyncRuleSpec>,
    /// Declared WASM thumbnail providers for non-`.nom` file extensions and MIME types.
    #[serde(default)]
    pub thumbnail_providers: Vec<ThumbnailProviderSpec>,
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
    /// (`ui`, `ui_slot` including per-slot `entry`, `entity_handler`, `block_handler`, or `link_handler`).
    #[must_use]
    pub fn has_ui_script(&self) -> bool {
        self.ui.is_some()
            || !self.ui_slots.is_empty()
            || !self.entity_handlers.is_empty()
            || !self.block_handlers.is_empty()
            || !self.link_handlers.is_empty()
    }

    /// Returns all host-privileged permissions declared by this manifest in sorted order.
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
            || !self.global_read_domains.is_empty()
            || !self.global_write_domains.is_empty()
            || !self.vault_seeds.is_empty()
            || self
                .ui_slots
                .iter()
                .any(|slot| slot.placement == Some(SlotPlacement::Bottom))
            || self
                .permissions
                .iter()
                .copied()
                .any(PluginPermission::is_core_only)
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
    /// Read, list, and inspect isolated cache entries within this plugin's sandboxed cache/temp partitions.
    #[serde(rename = "cache:read")]
    CacheRead,
    /// Write, delete, and clear isolated cache entries within this plugin's sandboxed cache/temp partitions.
    #[serde(rename = "cache:write")]
    CacheWrite,
    /// Read Stratomicon and synchronized OS clipboard items and register paste targets or actions.
    #[serde(rename = "clipboard:read")]
    ClipboardRead,
    /// Write or clear Stratomicon and synchronized OS clipboard items.
    #[serde(rename = "clipboard:write")]
    ClipboardWrite,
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
    /// Read and check existence of secrets stored exclusively within this plugin's isolated keyring namespace.
    #[serde(rename = "secrets:read")]
    SecretsRead,
    /// Store and delete secrets strictly within this plugin's isolated keyring namespace.
    #[serde(rename = "secrets:write")]
    SecretsWrite,
    /// Read allowed global domain and plugin settings through `CoreApi`.
    #[serde(rename = "settings:read")]
    SettingsRead,
    /// Write settings within the plugin's own scope or declared global write domains through `CoreApi`.
    #[serde(rename = "settings:write")]
    SettingsWrite,
    /// Configure, test, trigger, and resolve vault synchronization and conflicts through `CoreApi` (Core plugins only).
    #[serde(rename = "sync:manage")]
    SyncManage,
    /// Provide declarative sync rules and programmatic sync hook decisions.
    #[serde(rename = "sync:rules")]
    SyncRules,
    /// Mount, unmount, and eject removable desktop storage devices.
    #[serde(rename = "system_devices:manage")]
    SystemDevicesManage,
    /// List and watch desktop storage and removable devices for hotplug changes.
    #[serde(rename = "system_devices:read")]
    SystemDevicesRead,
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
            Self::CacheRead => "cache:read",
            Self::CacheWrite => "cache:write",
            Self::ClipboardRead => "clipboard:read",
            Self::ClipboardWrite => "clipboard:write",
            Self::FileRead => "file:read",
            Self::FileWrite => "file:write",
            Self::LogManage => "log:manage",
            Self::LogRead => "log:read",
            Self::OsLaunch => "os:launch",
            Self::SecretsRead => "secrets:read",
            Self::SecretsWrite => "secrets:write",
            Self::SettingsRead => "settings:read",
            Self::SettingsWrite => "settings:write",
            Self::SyncManage => "sync:manage",
            Self::SyncRules => "sync:rules",
            Self::SystemDevicesManage => "system_devices:manage",
            Self::SystemDevicesRead => "system_devices:read",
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
            "cache:read" => Some(Self::CacheRead),
            "cache:write" => Some(Self::CacheWrite),
            "clipboard:read" => Some(Self::ClipboardRead),
            "clipboard:write" => Some(Self::ClipboardWrite),
            "file:read" => Some(Self::FileRead),
            "file:write" => Some(Self::FileWrite),
            "log:manage" => Some(Self::LogManage),
            "log:read" => Some(Self::LogRead),
            "os:launch" => Some(Self::OsLaunch),
            "secrets:read" => Some(Self::SecretsRead),
            "secrets:write" => Some(Self::SecretsWrite),
            "settings:read" => Some(Self::SettingsRead),
            "settings:write" => Some(Self::SettingsWrite),
            "sync:manage" => Some(Self::SyncManage),
            "sync:rules" => Some(Self::SyncRules),
            "system_devices:manage" => Some(Self::SystemDevicesManage),
            "system_devices:read" => Some(Self::SystemDevicesRead),
            "system_fs:read" => Some(Self::SystemFsRead),
            "system_fs:trash" => Some(Self::SystemFsTrash),
            "system_fs:write" => Some(Self::SystemFsWrite),
            "wasm:execute" => Some(Self::WasmExecute),
            _ => None,
        }
    }

    /// Returns true when this permission is restricted exclusively to verified Core plugins.
    #[must_use]
    pub const fn is_core_only(self) -> bool {
        matches!(self, Self::LogManage | Self::LogRead | Self::SyncManage)
    }

    /// Returns true when this permission grants host-level OS or clipboard access outside the
    /// isolated vault sandbox and requires explicit hash-pinned user approval for external plugins.
    #[must_use]
    pub const fn is_host_privileged(self) -> bool {
        matches!(
            self,
            Self::ClipboardRead
                | Self::ClipboardWrite
                | Self::OsLaunch
                | Self::SecretsRead
                | Self::SecretsWrite
                | Self::SystemDevicesManage
                | Self::SystemDevicesRead
                | Self::SystemFsRead
                | Self::SystemFsTrash
                | Self::SystemFsWrite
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

/// Storage bucket determining where a plugin settings section persists (`device`, `vault_local`, or `vault_shared`).
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SettingsSectionBucket {
    /// Stored in device-local settings (`device`), never synced across machines.
    #[default]
    Device,
    /// Stored in vault-local settings (`vault_local`), scoped to one vault on this device.
    VaultLocal,
    /// Stored in vault-shared settings (`vault_shared`), synced with the vault.
    VaultShared,
}

impl SettingsSectionBucket {
    /// Returns the canonical lowercase `BareWord` storage bucket token.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Device => "device",
            Self::VaultLocal => "vault_local",
            Self::VaultShared => "vault_shared",
        }
    }

    /// Parses a manifest `storage_bucket` token into [`SettingsSectionBucket`].
    #[must_use]
    pub fn from_str_name(value: &str) -> Option<Self> {
        match value {
            "device" => Some(Self::Device),
            "vault_local" => Some(Self::VaultLocal),
            "vault_shared" => Some(Self::VaultShared),
            _ => None,
        }
    }
}

/// Declarative zero-code `.nom` view file entry declared inside `plugin.nom` (`STRAT-PLUGIN 0.5.0`).
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ViewDeclSpec {
    /// Normalized relative `.nom` path inside the plugin package (for example `views/tasks-board.nom`).
    pub path: String,
}

/// Ribbon launcher placement for `window` and `ribbon_action` slots (`STRAT-PLUGIN 0.5.0`).
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SlotPlacement {
    /// Core-only lower ribbon slot directly above the Shell Vault switcher and Settings controls.
    Bottom,
    /// Omit a Ribbon launcher button (window launched programmatically or via shortcuts).
    None,
    /// Standard top plugin rail in Region A (Ribbon).
    #[default]
    Top,
}

impl SlotPlacement {
    /// Returns the canonical lowercase placement token.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Bottom => "bottom",
            Self::None => "none",
            Self::Top => "top",
        }
    }

    /// Parses a manifest `placement` token into [`SlotPlacement`].
    #[must_use]
    pub fn from_str_name(value: &str) -> Option<Self> {
        match value {
            "bottom" => Some(Self::Bottom),
            "none" => Some(Self::None),
            "top" => Some(Self::Top),
            _ => None,
        }
    }
}

/// Canonical Tile App Shell region targeted by a plugin UI contribution (`STRAT-PLUGIN 0.5.0`).
#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum UiRegion {
    /// Standalone action launcher in Region A (Ribbon) without a dedicated window type.
    RibbonAction,
    /// Settings modal options section contributed by a plugin.
    Settings,
    /// Compact status, sync, or conflict pill mounted in the right cluster of Region B (Top Bar).
    TopBar,
    /// Spawnable Tile Window Type mounted inside its own `WindowShell` on Region C (Tiling Stage).
    Window,
}

impl UiRegion {
    /// Returns the canonical lowercase `snake_case` slot region identifier.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::RibbonAction => "ribbon_action",
            Self::Settings => "settings",
            Self::TopBar => "top_bar",
            Self::Window => "window",
        }
    }

    /// Parses a manifest region token into [`UiRegion`].
    #[must_use]
    pub fn from_str_name(value: &str) -> Option<Self> {
        match value {
            "ribbon_action" => Some(Self::RibbonAction),
            "settings" => Some(Self::Settings),
            "top_bar" => Some(Self::TopBar),
            "window" => Some(Self::Window),
            _ => None,
        }
    }
}

/// Declarative Tile App Shell UI slot contribution declared inside `plugin.nom`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiSlotSpec {
    /// Declared entity-blind Shell routing capabilities (permitted only when `region == Window`).
    #[serde(default)]
    pub capabilities: Vec<WindowCapability>,
    /// True when this contribution is the preferred initial window type or default entity host.
    pub default: bool,
    /// Optional normalized safe relative path to a per-slot ES module entry file (overrides `ui.entry`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entry: Option<String>,
    /// Optional validated icon token identifier rendered in the Ribbon, Window Header, and Fast Switcher.
    pub icon: Option<String>,
    /// Stable lowercase slot identifier unique within the owning plugin.
    pub id: String,
    /// Minimum preferred tile height in pixels (present only when `region == Window`).
    pub min_height: Option<u32>,
    /// Minimum preferred tile width in pixels (present only when `region == Window`).
    pub min_width: Option<u32>,
    /// Deterministic display sort order (lower numbers render first).
    pub order: u32,
    /// Ribbon launcher placement (present only for `Window` and `RibbonAction`).
    pub placement: Option<SlotPlacement>,
    /// Target Tile App Shell region.
    pub region: UiRegion,
    /// Optional normalized safe relative path to a per-slot CSS stylesheet (overrides `ui.styles`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub styles: Option<String>,
    /// Optional custom HTML element tag name backing this slot.
    pub tag_name: Option<String>,
    /// Human-readable Sentence-case display label or tooltip.
    pub title: String,
    /// Single-window vs multi-window cardinality (present only when `region == Window`).
    pub window_mode: Option<WindowMode>,
}

/// Entity-blind Shell routing capability declared on a `region window` slot (`STRAT-PLUGIN 0.5.0`).
#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum WindowCapability {
    /// Capable of hosting and opening `.nom` entities via `shell.openEntity(entityId, blockId)`.
    NomEntityHost,
    /// Capable of hosting and opening vault files (non-`.nom` and invalid `.nom`) via `shell.openVaultFile(relativePath)`.
    VaultFileHost,
}

impl WindowCapability {
    /// Returns the canonical lowercase capability token.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::NomEntityHost => "nom_entity_host",
            Self::VaultFileHost => "vault_file_host",
        }
    }

    /// Parses a manifest capability token into [`WindowCapability`].
    #[must_use]
    pub fn from_str_name(value: &str) -> Option<Self> {
        match value {
            "nom_entity_host" => Some(Self::NomEntityHost),
            "vault_file_host" => Some(Self::VaultFileHost),
            _ => None,
        }
    }
}

/// Instance cardinality policy for a Tile Window Type (`STRAT-PLUGIN 0.5.0`).
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum WindowMode {
    /// Allows unlimited independent tiled window instances across all workspaces.
    #[default]
    Multi,
    /// Enforces a hard cap of at most one live window instance across all workspaces (`1..9`).
    Single,
}

impl WindowMode {
    /// Returns the canonical lowercase window mode token.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Multi => "multi",
            Self::Single => "single",
        }
    }

    /// Parses a manifest `window_mode` token into [`WindowMode`].
    #[must_use]
    pub fn from_str_name(value: &str) -> Option<Self> {
        match value {
            "multi" => Some(Self::Multi),
            "single" => Some(Self::Single),
            _ => None,
        }
    }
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

/// Declarative WASM thumbnail provider registered inside `plugin.nom`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThumbnailProviderSpec {
    /// Lowercase dot-prefixed non-`.nom` file extensions handled by this provider.
    pub extensions: Vec<String>,
    /// Optional lowercase MIME types handled by this provider.
    pub mime_types: Vec<String>,
    /// Numeric precedence; higher values win during thumbnail provider resolution.
    pub priority: u32,
    /// True when the host may invoke this provider for out-of-vault desktop `system_fs` files.
    #[serde(default)]
    pub supports_system_files: bool,
    /// Declared `wasm.commands` identifier invoked via WASM ABI `v2` to render a thumbnail.
    pub wasm_command: String,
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
