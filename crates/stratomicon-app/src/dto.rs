// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Serializable IPC transfer objects backed by shared `stratomicon-protocol` wire contracts.

use serde::ser::{SerializeStruct, Serializer};
use serde::{Deserialize, Serialize};

pub use stratomicon_protocol::{
    AppendBlockRequestDto, BeginChangeGroupRequestDto, ConfigureWebDavSyncRequestDto,
    CoreEventEnvelopeDto, CreateEntityRequestDto, DeleteBlockRequestDto, EntityFilterDto,
    InsertBlockAfterRequestDto, LinkGraphRequestDto, ListDocumentHistoryRequestDto,
    MoveBlockRequestDto, NomFileDto, PluginDescriptorDto, PluginLogBatchEntryDto,
    PluginSettingsGetRequestDto, PluginSettingsRemoveRequestDto, PluginSettingsSetBatchRequestDto,
    PluginSettingsSetRequestDto, PurgeDocumentHistoryRequestDto, RemoveEntityFieldRequestDto,
    ResolveSyncConflictRequestDto, RestoreDocumentVersionRequestDto, RuntimeStatusDto,
    ServerStatusDto, SetEntityFieldRequestDto, SettingsGetRequestDto, SettingsRemoveRequestDto,
    SettingsResetScopeRequestDto, SettingsScopeDto, SettingsSetBatchRequestDto,
    SettingsSetRequestDto, TestWebDavConnectionRequestDto, UpdateBlockRequestDto,
    VaultFileFilterDto, VaultFileTagFilterDto, VaultQueryDto, VaultSnapshotDto,
    WorkspaceStateBatchUpdateDto,
};

pub use crate::system_fs::dto::{
    ResolvedSystemFileOpenDto, SystemFileBinaryDto, SystemFsCapabilitiesDto,
    SystemFsCompressOptionsDto, SystemFsCreateSymlinkOptionsDto, SystemFsDeleteOptionsDto,
    SystemFsExtractOptionsDto, SystemFsJobOperation, SystemFsListOptionsDto,
    SystemFsMeasureOptionsDto, SystemFsPermissionsOptionsDto, SystemFsRecentsOptionsDto,
    SystemFsSearchOptionsDto, SystemFsTransferOptionsDto,
};

/// Capability bit indicating support for opening verified vault files in external system apps.
pub(crate) const CAPABILITY_EXTERNAL_OPEN: u8 = 1 << 0;

/// Capability bit indicating support for native file open, multi-file, and save choosers.
pub(crate) const CAPABILITY_FILE_CHOOSER: u8 = 1 << 1;

/// Capability bit indicating support for native OS folder picking.
pub(crate) const CAPABILITY_FOLDER_PICKER: u8 = 1 << 2;

/// Capability bit indicating iOS is architecturally considered via Tauri v2 plugins but untested.
pub(crate) const CAPABILITY_IOS_ARCHITECTED_UNTESTED: u8 = 1 << 3;

/// Capability bit indicating support for revealing vault files and directories in a desktop file explorer.
pub(crate) const CAPABILITY_REVEAL_IN_EXPLORER: u8 = 1 << 4;

/// Capability bit indicating support for desktop live vault filesystem watching (`Windows` / `Linux`).
pub(crate) const CAPABILITY_VAULT_WATCHER: u8 = 1 << 5;

/// Serializable file-extension filter group passed from the frontend to native file dialogs.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FilePickerFilterDto {
    /// Allowed file extensions with or without a leading dot (for example `["nom", "txt"]`).
    #[serde(default)]
    pub extensions: Vec<String>,
    /// Human-readable filter label shown in the native file dialog.
    #[serde(default)]
    pub name: String,
}

/// Serializable options configuring native OS file open and save dialogs.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FilePickerOptionsDto {
    /// Suggested default file name for save dialogs (path separators and traversal rejected).
    #[serde(default)]
    pub default_file_name: Option<String>,
    /// Optional file extension filter groups.
    #[serde(default)]
    pub filters: Vec<FilePickerFilterDto>,
    /// Optional existing starting directory path for desktop dialogs.
    #[serde(default)]
    pub initial_path: Option<String>,
    /// Optional dialog window title.
    #[serde(default)]
    pub title: Option<String>,
}

/// Metadata-only native OS clipboard freshness fingerprint without raw clipboard content.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OsClipboardFingerprintDto {
    /// UTF-8 byte length of text or cumulative path bytes on the native OS clipboard.
    pub byte_length: usize,
    /// Domain-separated SHA-256 hex digest identifying the current native OS clipboard state.
    pub fingerprint: String,
    /// Number of clipboard items (`0` for empty, `1` for text, or validated path count for files).
    pub item_count: usize,
    /// Native OS clipboard content category (`"empty"`, `"files"`, or `"text"`).
    pub kind: &'static str,
}

/// Bounded native OS clipboard snapshot returned on explicit user-initiated paste/read.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OsClipboardSnapshotDto {
    /// UTF-8 byte length of text or cumulative path bytes on the native OS clipboard.
    pub byte_length: usize,
    /// Domain-separated SHA-256 hex digest identifying this native OS clipboard snapshot.
    pub fingerprint: String,
    /// Number of clipboard items (`0` for empty, `1` for text, or validated path count for files).
    pub item_count: usize,
    /// Native OS clipboard content category (`"empty"`, `"files"`, or `"text"`).
    pub kind: &'static str,
    /// Sanitized local filesystem paths when `kind == "files"`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub paths: Option<Vec<String>>,
    /// Validated UTF-8 plain text when `kind == "text"`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
}

/// External OS media control action emitted to the frontend over `stratomicon://media-session-command`.
#[cfg(target_os = "linux")]
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OsMediaSessionCommandDto {
    /// Canonical media command (`"play"`, `"pause"`, `"play_pause"`, `"stop"`, `"next"`, `"previous"`, `"seek_by"`, `"seek_to"`, or `"raise"`).
    pub action: &'static str,
    /// Optional seek offset or target timestamp in seconds.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub seconds: Option<f64>,
}

/// Sanitized playback metadata and status pushed from the Shell Media Link to native OS controls.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OsMediaSessionUpdateDto {
    /// Whether the active player supports skipping to a next item.
    #[serde(default)]
    pub can_next: bool,
    /// Whether the active player supports skipping to a previous item.
    #[serde(default)]
    pub can_previous: bool,
    /// Whether the active player supports timeline seeking.
    #[serde(default)]
    pub can_seek: bool,
    /// Current playback position in seconds.
    #[serde(default)]
    pub current_time_seconds: f64,
    /// Total media duration in seconds (`0` when unknown/streaming).
    #[serde(default)]
    pub duration_seconds: f64,
    /// Media category (`"audio"` or `"video"`).
    #[serde(default)]
    pub kind: String,
    /// Current playback speed multiplier (`1.0` normal speed).
    #[serde(default)]
    pub playback_rate: f64,
    /// True when playback is actively running; false when paused.
    #[serde(default)]
    pub playing: bool,
    /// Optional secondary descriptor (artist/folder/path context).
    #[serde(default)]
    pub subtitle: String,
    /// Primary display title for the active media item.
    #[serde(default)]
    pub title: String,
}

/// Serializable summary of native OS dialog and opener capabilities on the active target.
///
/// Stores capability flags in a compact bitmask (`P-MASK-SAFE`) and serializes flat camelCase JSON
/// fields (`externalOpenSupported`, `fileChooserSupported`, `folderPickerSupported`,
/// `iosArchitectedUntested`, `platform`, `revealInExplorerSupported`, `vaultWatcherSupported`).
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct PlatformCapabilitiesDto {
    flags: u8,
    platform: &'static str,
}

impl PlatformCapabilitiesDto {
    /// Creates a [`PlatformCapabilitiesDto`] from its internal capability bitmask and platform ID.
    #[must_use]
    pub(crate) const fn from_flags(flags: u8, platform: &'static str) -> Self {
        Self { flags, platform }
    }

    /// Returns true when opening verified vault files in the default system application is supported.
    #[must_use]
    pub const fn external_open_supported(self) -> bool {
        (self.flags & CAPABILITY_EXTERNAL_OPEN) != 0
    }

    /// Returns true when native single-file, multi-file, and save file choosers are supported.
    #[must_use]
    pub const fn file_chooser_supported(self) -> bool {
        (self.flags & CAPABILITY_FILE_CHOOSER) != 0
    }

    /// Returns true when the native OS directory picker is supported on this target.
    #[must_use]
    pub const fn folder_picker_supported(self) -> bool {
        (self.flags & CAPABILITY_FOLDER_PICKER) != 0
    }

    /// Returns true to indicate iOS is architecturally considered via Tauri v2 plugins but untested.
    #[must_use]
    pub const fn ios_architected_untested(self) -> bool {
        (self.flags & CAPABILITY_IOS_ARCHITECTED_UNTESTED) != 0
    }

    /// Returns the canonical lowercase target platform identifier.
    #[must_use]
    pub const fn platform(self) -> &'static str {
        self.platform
    }

    /// Returns true when revealing a vault directory in the native OS file explorer is supported.
    #[must_use]
    pub const fn reveal_in_explorer_supported(self) -> bool {
        (self.flags & CAPABILITY_REVEAL_IN_EXPLORER) != 0
    }

    /// Returns true when desktop live vault filesystem watching is supported on this target.
    #[must_use]
    pub const fn vault_watcher_supported(self) -> bool {
        (self.flags & CAPABILITY_VAULT_WATCHER) != 0
    }
}

impl Serialize for PlatformCapabilitiesDto {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        let mut state = serializer.serialize_struct("PlatformCapabilitiesDto", 7)?;
        state.serialize_field("externalOpenSupported", &self.external_open_supported())?;
        state.serialize_field("fileChooserSupported", &self.file_chooser_supported())?;
        state.serialize_field("folderPickerSupported", &self.folder_picker_supported())?;
        state.serialize_field("iosArchitectedUntested", &self.ios_architected_untested())?;
        state.serialize_field("platform", self.platform())?;
        state.serialize_field(
            "revealInExplorerSupported",
            &self.reveal_in_explorer_supported(),
        )?;
        state.serialize_field("vaultWatcherSupported", &self.vault_watcher_supported())?;
        state.end()
    }
}

/// Captured native Stratomicon main window screenshot returned by `capture_window_screenshot`.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowScreenshotDto {
    /// Pixel height of the captured PNG image.
    pub height: u32,
    /// RFC 4648 Base64-encoded lossless PNG bytes.
    pub png_base64: String,
    /// Display scale factor (`devicePixelRatio`) at capture time.
    pub scale_factor: f64,
    /// Pixel width of the captured PNG image.
    pub width: u32,
}

/// Serializable desktop and mobile window frame state returned by window IPC commands.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowStateDto {
    /// True on desktop platforms (Linux and Windows) where custom window controls are supported.
    pub available: bool,
    /// True when operating-system native window decorations are active.
    pub decorated: bool,
    /// Configured window frame mode (`"custom"` or `"native"`).
    pub frame_mode: String,
    /// True when the main desktop window is currently in native OS fullscreen mode.
    pub fullscreen: bool,
    /// True when the main desktop window is currently maximized.
    pub maximized: bool,
    /// Runtime target platform identifier (`"linux"`, `"windows"`, or `"android"`).
    pub platform: &'static str,
}
