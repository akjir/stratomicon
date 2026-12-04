// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Declarative data model and validation helpers for `plugin.nom` plugin manifests.

use std::collections::HashSet;

use serde::{Deserialize, Serialize};
use stratomicon_library::MAX_IDENTIFIER_BYTES;

use crate::error::PluginError;
use crate::sync_contract::{SyncHookKind, SyncRuleSpec};
use crate::version::PluginVersion;

/// Default file handler priority when omitted in `plugin.nom`.
pub const DEFAULT_HANDLER_PRIORITY: u32 = 100;

/// Default sort order applied to UI slot contributions when omitted in `plugin.nom`.
pub const DEFAULT_UI_SLOT_ORDER: u32 = 100;

/// Maximum permitted `file_handler` blocks inside a single plugin manifest.
pub const MAX_MANIFEST_FILE_HANDLERS: usize = 32;

/// Maximum permitted identifier byte length matching `.nom` identifier rules.
pub const MAX_MANIFEST_IDENTIFIER_BYTES: usize = MAX_IDENTIFIER_BYTES;

/// Maximum permitted `ui_slot` blocks inside a single plugin manifest.
pub const MAX_MANIFEST_UI_SLOTS: usize = 32;

/// Maximum permitted byte length of a relative plugin asset path.
pub const MAX_PLUGIN_ASSET_PATH_BYTES: usize = 256;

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

    /// Parses a manifest mode string into [`FileHandlerMode`].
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
    /// Lowercase dot-prefixed file extensions handled by this entry (for example `.pdf`).
    pub extensions: Vec<String>,
    /// Optional lowercase MIME types handled by this entry (for example `application/pdf`).
    pub mime_types: Vec<String>,
    /// Interaction mode (`view` or `edit`).
    pub mode: FileHandlerMode,
    /// Numeric precedence; higher values win during handler conflict resolution.
    pub priority: u32,
}

/// Validated parsed representation of a `plugin.nom` manifest file.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginManifest {
    /// Concise human-readable plugin description.
    pub description: String,
    /// Declared file handlers for non-`.nom` vault file types.
    pub file_handlers: Vec<FileHandlerSpec>,
    /// Stable lowercase plugin identifier.
    pub id: String,
    /// Human-readable plugin display name.
    pub name: String,
    /// Optional declared origin validated against loader provenance.
    pub origin: Option<PluginOrigin>,
    /// Explicit capability permissions requested by the plugin.
    pub permissions: Vec<PluginPermission>,
    /// True when this bundled Core plugin is mandatory and must stay active.
    pub required: bool,
    /// Optional declarative sync and external-change rules.
    pub sync: Option<SyncRuleSpec>,
    /// Optional vanilla JavaScript Web Component UI entrypoint.
    pub ui: Option<UiSpec>,
    /// Declarative App Shell region contributions registered by this plugin.
    pub ui_slots: Vec<UiSlotSpec>,
    /// Semantic version string.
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

    /// Returns true when the manifest requests any feature restricted strictly to verified Core plugins.
    #[must_use]
    pub fn uses_core_only_features(&self) -> bool {
        self.required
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

    /// Validates all manifest fields, identifiers, relative paths, and bounds.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] if any identifier, tag name, path, or handler rule is invalid.
    pub fn validate(&self) -> Result<(), PluginError> {
        if !is_valid_plugin_identifier(&self.id) {
            return Err(PluginError::InvalidIdentifier);
        }
        if self.name.trim().is_empty() {
            return Err(PluginError::ManifestMissingField { field: "name" });
        }
        if self.version.trim().is_empty() {
            return Err(PluginError::ManifestMissingField { field: "version" });
        }
        let _ = PluginVersion::parse(&self.version)?;
        if self.file_handlers.len() > MAX_MANIFEST_FILE_HANDLERS {
            return Err(PluginError::ManifestMaxStatementsExceeded {
                max_statements: MAX_MANIFEST_FILE_HANDLERS,
            });
        }
        if self.ui_slots.len() > MAX_MANIFEST_UI_SLOTS {
            return Err(PluginError::ManifestMaxStatementsExceeded {
                max_statements: MAX_MANIFEST_UI_SLOTS,
            });
        }
        validate_optional_ui(
            self.ui.as_ref(),
            !self.file_handlers.is_empty() && self.ui_slots.is_empty(),
        )?;
        validate_ui_slots(&self.ui_slots)?;
        validate_optional_wasm(self.wasm.as_ref())?;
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

    /// Parses a manifest origin string into [`PluginOrigin`].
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
#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
pub enum PluginPermission {
    /// Read module and plugin configuration options through `CoreApi`.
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
    /// Provide declarative sync rules and programmatic sync hook decisions.
    #[serde(rename = "sync:rules")]
    SyncRules,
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
            Self::SyncRules => "sync:rules",
            Self::WasmExecute => "wasm:execute",
        }
    }

    /// Parses a capability string into [`PluginPermission`].
    #[must_use]
    pub fn from_str_name(value: &str) -> Option<Self> {
        match value {
            "config:read" => Some(Self::ConfigRead),
            "config:write" => Some(Self::ConfigWrite),
            "file:read" => Some(Self::FileRead),
            "file:write" => Some(Self::FileWrite),
            "log:manage" => Some(Self::LogManage),
            "log:read" => Some(Self::LogRead),
            "sync:rules" => Some(Self::SyncRules),
            "wasm:execute" => Some(Self::WasmExecute),
            _ => None,
        }
    }
}

/// Canonical App Shell region targeted by a plugin UI contribution.
#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum UiRegion {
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

    /// Parses a manifest region string into [`UiRegion`].
    #[must_use]
    pub fn from_str_name(value: &str) -> Option<Self> {
        match value {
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

    /// Parses a manifest alignment string into [`UiSlotAlignment`].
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

    /// Parses a manifest `wasm.mode` string into [`WasmDependencyMode`].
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

/// Validates a custom HTML element tag name (lowercase ASCII with at least one hyphen).
#[must_use]
pub fn is_valid_custom_element_tag(candidate: &str) -> bool {
    let bytes = candidate.as_bytes();
    if bytes.len() < 3 || bytes.len() > MAX_MANIFEST_IDENTIFIER_BYTES {
        return false;
    }
    if !bytes[0].is_ascii_lowercase() || !bytes.contains(&b'-') {
        return false;
    }
    if bytes[bytes.len() - 1] == b'-' {
        return false;
    }
    bytes
        .iter()
        .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || *byte == b'-')
}

/// Validates a stable lowercase plugin or command identifier matching `.nom` ID rules.
#[must_use]
pub fn is_valid_plugin_identifier(candidate: &str) -> bool {
    stratomicon_library::is_valid_identifier(candidate)
}

/// Validates and normalizes a relative path inside a plugin directory (allowing one leading `./`).
///
/// # Errors
///
/// Returns [`PluginError::InvalidRelativePath`] when the path is empty, absolute,
/// contains traversal segments, hidden segments, drive prefixes, null bytes, or control bytes.
pub fn normalize_plugin_relative_path(raw_path: &str) -> Result<String, PluginError> {
    if raw_path.len() > MAX_PLUGIN_ASSET_PATH_BYTES || raw_path.as_bytes().contains(&0) {
        return Err(PluginError::InvalidRelativePath);
    }

    let trimmed = raw_path.trim();
    let without_dot_prefix = trimmed.strip_prefix("./").unwrap_or(trimmed);
    if without_dot_prefix.is_empty()
        || without_dot_prefix.starts_with('/')
        || without_dot_prefix.starts_with('\\')
        || without_dot_prefix.ends_with('/')
        || without_dot_prefix.ends_with('\\')
        || without_dot_prefix.contains(':')
        || without_dot_prefix.contains('\\')
    {
        return Err(PluginError::InvalidRelativePath);
    }

    let mut normalized = String::with_capacity(without_dot_prefix.len());
    let mut segment_count: usize = 0;
    for segment in without_dot_prefix.split('/') {
        validate_plugin_path_segment(segment)?;
        if segment_count > 0 {
            normalized.push('/');
        }
        normalized.push_str(segment);
        segment_count += 1;
    }

    if segment_count == 0 {
        return Err(PluginError::InvalidRelativePath);
    }
    Ok(normalized)
}

/// Validates optional UI specification paths and tag name.
fn validate_optional_ui(
    ui_spec: Option<&UiSpec>,
    require_tag_name: bool,
) -> Result<(), PluginError> {
    let Some(spec) = ui_spec else {
        return Ok(());
    };
    let _ = normalize_plugin_relative_path(&spec.entry)?;
    if let Some(styles) = &spec.styles {
        let _ = normalize_plugin_relative_path(styles)?;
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

/// Validates optional WASM specification path and command identifiers.
fn validate_optional_wasm(wasm_spec: Option<&WasmSpec>) -> Result<(), PluginError> {
    let Some(spec) = wasm_spec else {
        return Ok(());
    };
    let normalized = normalize_plugin_relative_path(&spec.path)?;
    let has_wasm_ext =
        normalized.len() > 5 && normalized[normalized.len() - 5..].eq_ignore_ascii_case(".wasm");
    if !has_wasm_ext {
        return Err(PluginError::InvalidRelativePath);
    }
    for command in &spec.commands {
        if !is_valid_plugin_identifier(command) {
            return Err(PluginError::InvalidCommandName);
        }
    }
    Ok(())
}

/// Validates one slash-separated path segment inside a plugin root directory.
fn validate_plugin_path_segment(segment: &str) -> Result<(), PluginError> {
    if segment.is_empty() || segment == "." || segment == ".." || segment.starts_with('.') {
        return Err(PluginError::InvalidRelativePath);
    }
    if segment.bytes().any(|byte| byte < 0x20 || byte == 0x7F) {
        return Err(PluginError::InvalidRelativePath);
    }
    Ok(())
}

/// Validates declared UI slot identifiers, titles, optional icons/tag names, and uniqueness.
fn validate_ui_slots(ui_slots: &[UiSlotSpec]) -> Result<(), PluginError> {
    let mut seen_ids = HashSet::with_capacity(ui_slots.len());
    for slot in ui_slots {
        if !is_valid_plugin_identifier(&slot.id) || !seen_ids.insert(slot.id.as_str()) {
            return Err(PluginError::ManifestInvalidValue { line: 1 });
        }
        if slot.title.trim().is_empty() {
            return Err(PluginError::ManifestMissingField { field: "title" });
        }
        if let Some(icon) = &slot.icon {
            if !is_valid_plugin_identifier(icon) {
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
