// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Native OS file/folder choosers, clipboard writes, and external application handoff.
//!
//! # Platform Support
//!
//! - **Windows, Linux, and Android:** Native clipboard reads and writes use `arboard` (UTF-8 text
//!   and native OS file lists: Windows `CF_HDROP` and Linux `text/uri-list` over Wayland/X11,
//!   without image codecs) on desktop and `tauri-plugin-clipboard-manager` (`ClipboardManager`,
//!   text-only with file-list write fallback) on Android;
//!   native dialogs use `tauri-plugin-dialog` (Win32 `IFileDialog`, Linux GTK, Android Storage
//!   Access Framework); external opening uses `open` plus `org.freedesktop.FileManager1` over
//!   `dbus` on Linux and `tauri-plugin-opener` (Windows `ShellExecute`/`SHOpenFolderAndSelectItems`,
//!   Android `Intent.ACTION_VIEW` via `FileProvider`) on non-Linux targets. Upstream
//!   `tauri-plugin-dialog` 2.x gates native folder selection (`blocking_pick_folder`) behind
//!   `#[cfg(desktop)]`; on Android, single-file, multi-file, and save choosers, clipboard writes,
//!   and external opening compile and run natively while [`pick_folder`] returns
//!   [`IpcError::FolderPickerUnavailable`].
//! - **iOS:** Architecturally considered through Tauri v2's cross-platform
//!   `tauri-plugin-dialog` and `tauri-plugin-opener` abstraction (`UIDocumentPickerViewController`
//!   and `UIDocumentInteractionController`, avoiding desktop-only `std::process::Command`
//!   shell-outs). Not directly supported or tested because no iOS device or toolchain is available
//!   for verification.

use std::borrow::Cow;
use std::collections::BTreeSet;
#[cfg(desktop)]
use std::env;
#[cfg(any(target_os = "linux", test))]
use std::fmt::Write as _;
#[cfg(not(target_os = "android"))]
use std::fs;
#[cfg(target_os = "linux")]
use std::os::unix::ffi::OsStrExt;
use std::path::{Component, Path, PathBuf};
#[cfg(not(target_os = "android"))]
use std::sync::Mutex;
#[cfg(target_os = "linux")]
use std::time::Duration;

use stratomicon_library::{
    encode_hex_lower, is_forbidden_control_or_bidi, is_valid_http_url, is_valid_inline_local_path,
    normalize_file_uri_to_local_path, Sha256,
};
use tauri::AppHandle;
#[cfg(not(target_os = "android"))]
use tauri::Manager;
#[cfg(target_os = "android")]
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_dialog::{DialogExt, FileDialogBuilder, FilePath};
#[cfg(not(target_os = "linux"))]
use tauri_plugin_opener::OpenerExt;

use crate::dto::{
    CAPABILITY_EXTERNAL_OPEN, CAPABILITY_FILE_CHOOSER, CAPABILITY_FOLDER_PICKER,
    CAPABILITY_IOS_ARCHITECTED_UNTESTED, CAPABILITY_REVEAL_IN_EXPLORER, CAPABILITY_VAULT_WATCHER,
};
use crate::error::IpcError;

pub use crate::dto::{
    FilePickerFilterDto, FilePickerOptionsDto, OsClipboardFingerprintDto, OsClipboardSnapshotDto,
    PlatformCapabilitiesDto,
};

/// Maximum number of local file paths read from or written to a single native OS clipboard file list.
pub const MAX_CLIPBOARD_PATHS: usize = 256;

/// Maximum UTF-8 byte length accepted for a single native OS clipboard text read or write (`1 MiB`).
pub const MAX_CLIPBOARD_TEXT_BYTES: usize = 1_048_576;

/// Maximum byte length accepted for a suggested default file name in native file dialogs.
pub const MAX_DEFAULT_FILE_NAME_BYTES: usize = 255;

/// Maximum byte length accepted for a native OS dialog window title.
pub const MAX_DIALOG_TITLE_BYTES: usize = 160;

/// Maximum number of file extensions accepted inside a single dialog filter group.
pub const MAX_EXTENSIONS_PER_FILTER: usize = 16;

/// Maximum byte length accepted for a single normalized file extension token.
pub const MAX_EXTENSION_BYTES: usize = 32;

/// Maximum number of file filter groups applied to a native file dialog.
pub const MAX_FILE_FILTERS: usize = 16;

/// Default Sentence-case title shown by the native folder picker when none is supplied.
#[cfg(desktop)]
const DEFAULT_FOLDER_PICKER_TITLE: &str = "Select folder";

/// Maximum byte length accepted for a file filter group display name.
const MAX_FILTER_NAME_BYTES: usize = 80;

/// Maximum byte length accepted for an initial directory path passed into native dialogs.
const MAX_INITIAL_DIRECTORY_BYTES: usize = 4096;

/// Maximum byte length accepted for a normalized picked path, URI, or external open target.
const MAX_PICKED_PATH_BYTES: usize = 4096;

/// Standard Win32 `MAX_PATH` limit below which `\\?\` drive prefixes are stripped for shell openers.
const WINDOWS_MAX_PATH_BYTES: usize = 260;

/// Timeout for Linux `org.freedesktop.FileManager1.ShowItems` D-Bus reveal calls.
#[cfg(target_os = "linux")]
const LINUX_FILE_MANAGER_DBUS_TIMEOUT: Duration = Duration::from_secs(5);

/// Lazily initialized desktop clipboard handle retaining X11/Wayland ownership until app exit.
#[cfg(not(target_os = "android"))]
pub(crate) struct DesktopClipboardState {
    clipboard: Mutex<Option<arboard::Clipboard>>,
}

#[cfg(not(target_os = "android"))]
impl DesktopClipboardState {
    /// Creates an empty desktop clipboard holder without opening an OS clipboard connection yet.
    #[must_use]
    pub(crate) const fn new() -> Self {
        Self {
            clipboard: Mutex::new(None),
        }
    }

    /// Drops any active OS clipboard handle before process exit.
    pub(crate) fn cleanup(&self) {
        if let Ok(mut guard) = self.clipboard.lock() {
            let _ = guard.take();
        }
    }

    /// Reads a bounded snapshot of the native desktop OS clipboard (preferring file lists when
    /// available, otherwise plain text), recreating a stale handle once on disconnect.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError::ClipboardReadFailed`], [`IpcError::ClipboardTextTooLarge`], or
    /// [`IpcError::InvalidClipboardText`] when the clipboard cannot be read or exceeds bounds.
    pub(crate) fn read_snapshot(&self) -> Result<OsClipboardSnapshotDto, IpcError> {
        let mut guard = self
            .clipboard
            .lock()
            .map_err(|_| IpcError::ClipboardReadFailed)?;
        let reused_existing = guard.is_some();
        if !reused_existing {
            let instance = arboard::Clipboard::new().map_err(|_| IpcError::ClipboardReadFailed)?;
            *guard = Some(instance);
        }
        if let Some(clipboard) = guard.as_mut() {
            match read_arboard_snapshot(clipboard) {
                Ok(snapshot) => return Ok(snapshot),
                Err(error @ (IpcError::ClipboardTextTooLarge | IpcError::InvalidClipboardText)) => {
                    return Err(error);
                }
                Err(_) => {}
            }
        }
        *guard = None;
        if !reused_existing {
            return Err(IpcError::ClipboardReadFailed);
        }
        let mut fresh = arboard::Clipboard::new().map_err(|_| IpcError::ClipboardReadFailed)?;
        let snapshot = read_arboard_snapshot(&mut fresh)?;
        *guard = Some(fresh);
        Ok(snapshot)
    }

    /// Writes a pre-validated local file list to the desktop OS clipboard (`CF_HDROP` on Windows,
    /// `text/uri-list` on Linux X11/Wayland), verifying every path exists on disk first and
    /// recreating a stale handle once on error.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError::InvalidClipboardFiles`] when `paths` is empty, exceeds
    /// [`MAX_CLIPBOARD_PATHS`], or references a missing or non-file/non-directory path, or
    /// [`IpcError::ClipboardWriteFailed`] when the OS clipboard cannot be opened or written.
    pub(crate) fn write_files(&self, paths: &[PathBuf]) -> Result<(), IpcError> {
        if paths.is_empty() || paths.len() > MAX_CLIPBOARD_PATHS {
            return Err(IpcError::InvalidClipboardFiles);
        }
        for path in paths {
            let metadata = fs::metadata(path).map_err(|_| IpcError::InvalidClipboardFiles)?;
            if !metadata.is_file() && !metadata.is_dir() {
                return Err(IpcError::InvalidClipboardFiles);
            }
        }
        let mut guard = self
            .clipboard
            .lock()
            .map_err(|_| IpcError::ClipboardWriteFailed)?;
        let reused_existing = guard.is_some();
        if !reused_existing {
            let instance = arboard::Clipboard::new().map_err(|_| IpcError::ClipboardWriteFailed)?;
            *guard = Some(instance);
        }
        if let Some(clipboard) = guard.as_mut() {
            if clipboard.set().file_list(paths).is_ok() {
                return Ok(());
            }
        }
        // Drop broken or disconnected clipboard handle so subsequent writes do not get stuck.
        *guard = None;
        if !reused_existing {
            return Err(IpcError::ClipboardWriteFailed);
        }
        let mut fresh = arboard::Clipboard::new().map_err(|_| IpcError::ClipboardWriteFailed)?;
        if fresh.set().file_list(paths).is_err() {
            return Err(IpcError::ClipboardWriteFailed);
        }
        *guard = Some(fresh);
        Ok(())
    }

    /// Writes a validated straight RGBA8888 image to the desktop OS clipboard (`image/png` on Linux
    /// Wayland/X11, `CF_DIB` on Windows), recreating a stale handle once on error.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError::InvalidClipboardImage`] when dimensions or buffer length are invalid, or
    /// [`IpcError::ClipboardWriteFailed`] when the OS clipboard cannot be opened or written.
    pub(crate) fn write_image(
        &self,
        width: usize,
        height: usize,
        rgba: &[u8],
    ) -> Result<(), IpcError> {
        let expected_bytes = width
            .checked_mul(height)
            .and_then(|pixels| pixels.checked_mul(4))
            .ok_or(IpcError::InvalidClipboardImage)?;
        if width == 0 || height == 0 || rgba.len() != expected_bytes {
            return Err(IpcError::InvalidClipboardImage);
        }
        let mut guard = self
            .clipboard
            .lock()
            .map_err(|_| IpcError::ClipboardWriteFailed)?;
        let reused_existing = guard.is_some();
        if !reused_existing {
            let instance = arboard::Clipboard::new().map_err(|_| IpcError::ClipboardWriteFailed)?;
            *guard = Some(instance);
        }
        if let Some(clipboard) = guard.as_mut() {
            let image_data = arboard::ImageData {
                bytes: Cow::Borrowed(rgba),
                height,
                width,
            };
            if clipboard.set_image(image_data).is_ok() {
                return Ok(());
            }
        }
        // Drop broken or disconnected clipboard handle so subsequent writes do not get stuck.
        *guard = None;
        if !reused_existing {
            return Err(IpcError::ClipboardWriteFailed);
        }
        let mut fresh = arboard::Clipboard::new().map_err(|_| IpcError::ClipboardWriteFailed)?;
        let retry_data = arboard::ImageData {
            bytes: Cow::Borrowed(rgba),
            height,
            width,
        };
        if fresh.set_image(retry_data).is_err() {
            return Err(IpcError::ClipboardWriteFailed);
        }
        *guard = Some(fresh);
        Ok(())
    }

    /// Writes validated UTF-8 text to the desktop OS clipboard, recreating a stale handle once on error.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError::ClipboardWriteFailed`] when the clipboard cannot be opened or written.
    pub(crate) fn write_text<'a>(&self, text: impl Into<Cow<'a, str>>) -> Result<(), IpcError> {
        let text = text.into();
        let mut guard = self
            .clipboard
            .lock()
            .map_err(|_| IpcError::ClipboardWriteFailed)?;
        let reused_existing = guard.is_some();
        if !reused_existing {
            let instance = arboard::Clipboard::new().map_err(|_| IpcError::ClipboardWriteFailed)?;
            *guard = Some(instance);
        }
        if let Some(clipboard) = guard.as_mut() {
            if clipboard.set_text(text.as_ref()).is_ok() {
                return Ok(());
            }
        }
        // Drop broken or disconnected clipboard handle so subsequent writes do not get stuck.
        *guard = None;
        if !reused_existing {
            return Err(IpcError::ClipboardWriteFailed);
        }
        let mut fresh = arboard::Clipboard::new().map_err(|_| IpcError::ClipboardWriteFailed)?;
        if fresh.set_text(text.as_ref()).is_err() {
            return Err(IpcError::ClipboardWriteFailed);
        }
        *guard = Some(fresh);
        Ok(())
    }
}

/// Sanitized and bounded file-extension filter ready for `tauri-plugin-dialog`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ValidatedFileFilter {
    /// Sanitized lowercase ASCII extensions without leading dots.
    pub extensions: Vec<String>,
    /// Sanitized human-readable filter label.
    pub name: String,
}

/// Returns native OS dialog and opener capabilities for the current compilation target.
#[must_use]
pub const fn current_platform_capabilities() -> PlatformCapabilitiesDto {
    let platform = if cfg!(target_os = "windows") {
        "windows"
    } else if cfg!(target_os = "linux") {
        "linux"
    } else if cfg!(target_os = "android") {
        "android"
    } else if cfg!(target_os = "ios") {
        "ios"
    } else {
        "unknown"
    };
    capabilities_for_platform(platform)
}

/// Normalizes a native dialog [`FilePath`] into a clean local path or Android SAF `content://` URI.
///
/// Converts `file://` URLs into local filesystem paths when valid, preserves Android `content://`
/// URIs with a non-empty authority, simplifies Windows verbatim UNC prefixes via
/// [`FilePath::simplified`], and rejects empty, oversized, disallowed-scheme, or control-injected
/// values.
#[must_use]
pub fn normalize_dialog_file_path(file_path: FilePath) -> Option<String> {
    match file_path.simplified() {
        FilePath::Path(path) => normalize_local_path(&path),
        FilePath::Url(url) => {
            if url.scheme().eq_ignore_ascii_case("file") {
                let path = url.to_file_path().ok()?;
                return normalize_local_path(&path);
            }
            if !url.scheme().eq_ignore_ascii_case("content") {
                return None;
            }
            let has_authority = url.host_str().is_some_and(|host| !host.is_empty());
            if !has_authority || !url.username().is_empty() || url.password().is_some() {
                return None;
            }
            let raw = url.as_str();
            if raw.is_empty()
                || raw.len() > MAX_PICKED_PATH_BYTES
                || raw.chars().any(is_forbidden_control_or_bidi)
            {
                return None;
            }
            Some(raw.to_owned())
        }
    }
}

/// Reveals a validated inline local path (`file:///...`, `/...`, `~/...`, `C:/...`) in the
/// desktop OS file manager without ever executing files.
///
/// Opens existing directories in the file manager and reveals existing files inside their parent
/// directory.
///
/// # Errors
///
/// Returns [`IpcError::ExternalOpenUnsupported`] on mobile platforms or
/// [`IpcError::ExternalOpenFailed`] when the path is invalid, missing, or OS handoff fails.
pub fn open_local_path_in_file_manager(
    app_handle: &AppHandle,
    raw_path: &str,
) -> Result<(), IpcError> {
    #[cfg(desktop)]
    {
        let resolved = resolve_inline_local_path_for_reveal(raw_path)?;
        let metadata = fs::metadata(&resolved).map_err(|_| IpcError::ExternalOpenFailed)?;
        if metadata.is_dir() {
            reveal_directory_in_explorer(app_handle, &resolved)
        } else if metadata.is_file() {
            reveal_file_in_explorer(app_handle, &resolved)
        } else {
            Err(IpcError::ExternalOpenFailed)
        }
    }

    #[cfg(not(desktop))]
    {
        let _ = (app_handle, raw_path);
        Err(IpcError::ExternalOpenUnsupported)
    }
}

/// Opens a verified local file path with the operating system's default external application.
///
/// # Errors
///
/// Returns [`IpcError::ExternalOpenUnsupported`] on unsupported targets or
/// [`IpcError::ExternalOpenFailed`] when the path is invalid or OS handoff fails.
pub fn open_path_externally(app_handle: &AppHandle, absolute_path: &Path) -> Result<(), IpcError> {
    if !current_platform_capabilities().external_open_supported() {
        return Err(IpcError::ExternalOpenUnsupported);
    }
    let path_text = validate_local_open_path(absolute_path)?;
    let open_target = simplify_windows_verbatim_path_str(path_text);
    open_path_via_os(app_handle, open_target.as_ref())
}

/// Opens a pre-validated desktop system file with the operating system's default application.
///
/// # Errors
///
/// Returns [`IpcError::OsLaunchFailed`] when the OS default handler rejects or fails to launch.
#[cfg(not(target_os = "android"))]
pub(crate) fn open_system_path_with_default_app(
    app_handle: &AppHandle,
    path: &Path,
) -> Result<(), IpcError> {
    #[cfg(target_os = "linux")]
    {
        let _ = app_handle;
        open::that_detached(path).map_err(|_| IpcError::OsLaunchFailed)
    }
    #[cfg(not(target_os = "linux"))]
    {
        let open_target = resolve_windows_default_open_target(path);
        app_handle
            .opener()
            .open_path(open_target, None::<&str>)
            .map_err(|_| IpcError::OsLaunchFailed)
    }
}

/// Opens a validated `http://` or `https://` web URL in the operating system's default browser.
///
/// # Errors
///
/// Returns [`IpcError::ExternalOpenUnsupported`] on unsupported targets or
/// [`IpcError::ExternalOpenFailed`] when the URL fails safety validation or OS handoff fails.
pub fn open_url_externally(app_handle: &AppHandle, raw_url: &str) -> Result<(), IpcError> {
    if !current_platform_capabilities().external_open_supported() {
        return Err(IpcError::ExternalOpenUnsupported);
    }
    let validated_url = validate_external_http_url(raw_url)?;
    open_url_via_os(app_handle, validated_url)
}

/// Opens a native OS single-file chooser dialog and returns the normalized path or URI, if selected.
///
/// Must run off the main UI thread (for example inside `tauri::async_runtime::spawn_blocking`).
///
/// # Errors
///
/// Returns [`IpcError::FilePickerUnavailable`] on platforms without native file chooser support.
pub fn pick_file(
    app_handle: &AppHandle,
    options: &FilePickerOptionsDto,
) -> Result<Option<String>, IpcError> {
    if !current_platform_capabilities().file_chooser_supported() {
        return Err(IpcError::FilePickerUnavailable);
    }
    let dialog = build_file_dialog(app_handle, options);
    Ok(dialog
        .blocking_pick_file()
        .and_then(normalize_dialog_file_path))
}

/// Opens a native OS multi-file chooser dialog and returns all normalized selected paths or URIs.
///
/// Must run off the main UI thread (for example inside `tauri::async_runtime::spawn_blocking`).
///
/// # Errors
///
/// Returns [`IpcError::FilePickerUnavailable`] on platforms without native file chooser support.
pub fn pick_files(
    app_handle: &AppHandle,
    options: &FilePickerOptionsDto,
) -> Result<Vec<String>, IpcError> {
    if !current_platform_capabilities().file_chooser_supported() {
        return Err(IpcError::FilePickerUnavailable);
    }
    let dialog = build_file_dialog(app_handle, options);
    let Some(selected) = dialog.blocking_pick_files() else {
        return Ok(Vec::new());
    };
    let mut normalized = Vec::with_capacity(selected.len());
    for entry in selected {
        if let Some(path) = normalize_dialog_file_path(entry) {
            normalized.push(path);
        }
    }
    Ok(normalized)
}

/// Opens a native OS directory chooser dialog and returns the normalized folder path, if selected.
///
/// Must run off the main UI thread (for example inside `tauri::async_runtime::spawn_blocking`).
///
/// # Errors
///
/// Returns [`IpcError::FolderPickerUnavailable`] on mobile targets where upstream
/// `tauri-plugin-dialog` 2.x gates folder selection to `#[cfg(desktop)]`.
pub fn pick_folder(
    app_handle: &AppHandle,
    initial_path: Option<&str>,
    title: Option<&str>,
) -> Result<Option<String>, IpcError> {
    if cfg!(not(desktop)) {
        return Err(IpcError::FolderPickerUnavailable);
    }

    #[cfg(desktop)]
    {
        let resolved_title =
            sanitize_dialog_title(title).unwrap_or_else(|| DEFAULT_FOLDER_PICKER_TITLE.to_owned());
        let options = FilePickerOptionsDto {
            default_file_name: None,
            filters: Vec::new(),
            initial_path: initial_path.map(str::to_owned),
            title: Some(resolved_title),
        };
        let dialog = build_file_dialog(app_handle, &options);
        Ok(dialog
            .blocking_pick_folder()
            .and_then(normalize_dialog_file_path))
    }

    #[cfg(not(desktop))]
    {
        let _ = (app_handle, initial_path, title);
        Err(IpcError::FolderPickerUnavailable)
    }
}

/// Opens a verified local vault directory in the desktop operating system file explorer.
///
/// # Errors
///
/// Returns [`IpcError::ExternalOpenUnsupported`] on mobile platforms or
/// [`IpcError::ExternalOpenFailed`] when the path is not an existing directory or handoff fails.
pub fn reveal_directory_in_explorer(
    app_handle: &AppHandle,
    directory: &Path,
) -> Result<(), IpcError> {
    #[cfg(desktop)]
    {
        if !directory.is_dir() {
            return Err(IpcError::ExternalOpenFailed);
        }
        let path_text = validate_local_open_path(directory)?;
        let open_target = simplify_windows_verbatim_path_str(path_text);
        open_path_via_os(app_handle, open_target.as_ref())
    }

    #[cfg(not(desktop))]
    {
        let _ = (app_handle, directory);
        Err(IpcError::ExternalOpenUnsupported)
    }
}

/// Reveals a verified local vault file in the desktop operating system file explorer.
///
/// Uses `reveal_item_in_dir` to select the file when supported by the desktop file manager,
/// falling back to opening the parent directory when D-Bus file manager selection is unavailable.
///
/// # Errors
///
/// Returns [`IpcError::ExternalOpenUnsupported`] on mobile platforms or
/// [`IpcError::ExternalOpenFailed`] when the path is not an existing file or handoff fails.
pub fn reveal_file_in_explorer(
    app_handle: &AppHandle,
    absolute_path: &Path,
) -> Result<(), IpcError> {
    #[cfg(desktop)]
    {
        if !absolute_path.is_file() {
            return Err(IpcError::ExternalOpenFailed);
        }
        let path_text = validate_local_open_path(absolute_path)?;
        let reveal_target = simplify_windows_verbatim_path_str(path_text);
        let reveal_text: &str = reveal_target.as_ref();
        if reveal_file_via_os(app_handle, Path::new(reveal_text)).is_ok() {
            return Ok(());
        }
        let parent_directory = absolute_path.parent().ok_or(IpcError::ExternalOpenFailed)?;
        reveal_directory_in_explorer(app_handle, parent_directory)
    }

    #[cfg(not(desktop))]
    {
        let _ = (app_handle, absolute_path);
        Err(IpcError::ExternalOpenUnsupported)
    }
}

/// Validates and sanitizes an optional default file name suggestion for native save dialogs.
///
/// Rejects empty values, oversized names, path separators (`/`, `\`, `:`), percent-encoded
/// separators (`%2F`, `%5C`, `%00`), traversal segments (`.`, `..`), trailing dots, and C0/C1/DEL
/// or Unicode `BiDi` control characters.
#[must_use]
pub fn sanitize_default_file_name(raw: Option<&str>) -> Option<String> {
    let value = raw?;
    if value.chars().any(is_forbidden_control_or_bidi) {
        return None;
    }
    let trimmed = value.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_DEFAULT_FILE_NAME_BYTES
        || trimmed == "."
        || trimmed == ".."
        || trimmed.contains("..")
        || trimmed.ends_with('.')
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains(':')
        || contains_percent_separator(trimmed)
    {
        return None;
    }
    Some(trimmed.to_owned())
}

/// Sanitizes an optional native dialog title by stripping C0/C1/DEL/BiDi characters and clamping length.
#[must_use]
pub fn sanitize_dialog_title(raw: Option<&str>) -> Option<String> {
    sanitize_bounded_label(raw?, MAX_DIALOG_TITLE_BYTES)
}

/// Sanitizes and bounds file-extension filter groups passed to native OS file dialogs.
///
/// Limits filter count to [`MAX_FILE_FILTERS`] and extensions per filter to
/// [`MAX_EXTENSIONS_PER_FILTER`], strips one optional leading `.`, accepts only ASCII alphanumeric,
/// `-`, and `_` characters, lowercases extensions, deduplicates within each filter, and drops empty
/// labels or filter groups.
#[must_use]
pub fn sanitize_file_filters(filters: &[FilePickerFilterDto]) -> Vec<ValidatedFileFilter> {
    let mut validated = Vec::with_capacity(filters.len().min(MAX_FILE_FILTERS));
    for candidate in filters.iter().take(MAX_FILE_FILTERS) {
        if let Some(filter) = sanitize_single_filter(candidate) {
            validated.push(filter);
        }
    }
    validated
}

/// Validates an optional initial directory path, returning it only when clean and an existing directory.
#[must_use]
pub fn sanitize_initial_directory(raw: Option<&str>) -> Option<PathBuf> {
    let value = raw?;
    if value.chars().any(is_forbidden_control_or_bidi) {
        return None;
    }
    let trimmed = value.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_INITIAL_DIRECTORY_BYTES {
        return None;
    }
    let candidate = Path::new(trimmed);
    if candidate
        .components()
        .any(|component| matches!(component, Component::ParentDir))
    {
        return None;
    }
    candidate.is_dir().then(|| candidate.to_path_buf())
}

/// Opens a native OS save-file dialog and returns the normalized destination path or URI, if chosen.
///
/// Must run off the main UI thread (for example inside `tauri::async_runtime::spawn_blocking`).
///
/// # Errors
///
/// Returns [`IpcError::FilePickerUnavailable`] on platforms without native save dialog support.
pub fn save_file(
    app_handle: &AppHandle,
    options: &FilePickerOptionsDto,
) -> Result<Option<String>, IpcError> {
    if !current_platform_capabilities().file_chooser_supported() {
        return Err(IpcError::FilePickerUnavailable);
    }
    let dialog = build_file_dialog(app_handle, options);
    Ok(dialog
        .blocking_save_file()
        .and_then(normalize_dialog_file_path))
}

/// Validates a list of local filesystem paths for native OS file-list clipboard writes.
///
/// Enforces `1..=MAX_CLIPBOARD_PATHS` non-empty absolute local paths (`<= MAX_PICKED_PATH_BYTES`
/// UTF-8 bytes each) with zero NUL/C0/DEL/C1/`BiDi` control characters, zero `..` parent traversal
/// segments, and no network UNC or Windows NT device/pipe/malformed verbatim namespaces.
///
/// # Errors
///
/// Returns [`IpcError::InvalidClipboardFiles`] when the list or any path fails validation.
pub fn validate_clipboard_file_paths(paths: &[String]) -> Result<Vec<PathBuf>, IpcError> {
    if paths.is_empty() || paths.len() > MAX_CLIPBOARD_PATHS {
        return Err(IpcError::InvalidClipboardFiles);
    }
    let mut validated = Vec::with_capacity(paths.len());
    for raw in paths {
        validate_single_clipboard_file_path(raw)?;
        validated.push(PathBuf::from(raw));
    }
    Ok(validated)
}

/// Validates plain text for native OS clipboard writes, enforcing UTF-8 size bounds and rejecting NUL bytes.
///
/// Preserves newlines, tabs, quotes, and source-code characters verbatim so code blocks copy cleanly.
///
/// # Errors
///
/// Returns [`IpcError::ClipboardTextTooLarge`] when `text` exceeds [`MAX_CLIPBOARD_TEXT_BYTES`] or
/// [`IpcError::InvalidClipboardText`] when `text` contains an embedded NUL byte.
pub fn validate_clipboard_text(text: &str) -> Result<&str, IpcError> {
    if text.len() > MAX_CLIPBOARD_TEXT_BYTES {
        return Err(IpcError::ClipboardTextTooLarge);
    }
    if text.as_bytes().contains(&b'\0') {
        return Err(IpcError::InvalidClipboardText);
    }
    Ok(text)
}

/// Validates an external `http://` or `https://` URL before handing it to the OS browser.
///
/// # Errors
///
/// Returns [`IpcError::ExternalOpenFailed`] when the URL uses a disallowed scheme, carries
/// `@` userinfo, exceeds byte bounds, or contains control/`BiDi` characters.
pub fn validate_external_http_url(raw_url: &str) -> Result<&str, IpcError> {
    if is_valid_http_url(raw_url) {
        Ok(raw_url)
    } else {
        Err(IpcError::ExternalOpenFailed)
    }
}

/// Builds an empty [`OsClipboardSnapshotDto`] with a deterministic domain-separated digest.
#[must_use]
pub fn build_empty_clipboard_snapshot() -> OsClipboardSnapshotDto {
    let mut hasher = Sha256::new();
    hasher.update(b"stratomicon-os-clipboard:empty:");
    OsClipboardSnapshotDto {
        byte_length: 0,
        fingerprint: encode_hex_lower(&hasher.finalize()),
        item_count: 0,
        kind: "empty",
        paths: None,
        text: None,
    }
}

/// Builds a bounded, sanitized [`OsClipboardSnapshotDto`] from native OS clipboard file paths.
///
/// Drops invalid, oversized, or control-injected paths and caps entries at [`MAX_CLIPBOARD_PATHS`].
/// Returns `None` when no valid local paths remain so callers can fall back to text.
#[must_use]
pub fn build_files_clipboard_snapshot(raw_paths: &[PathBuf]) -> Option<OsClipboardSnapshotDto> {
    let mut sanitized = Vec::with_capacity(raw_paths.len().min(MAX_CLIPBOARD_PATHS));
    let mut total_bytes: usize = 0;
    for path in raw_paths {
        if sanitized.len() >= MAX_CLIPBOARD_PATHS {
            break;
        }
        if let Some(normalized) = normalize_local_path(path) {
            total_bytes = total_bytes.saturating_add(normalized.len());
            sanitized.push(normalized);
        }
    }
    if sanitized.is_empty() {
        return None;
    }
    let mut hasher = Sha256::new();
    hasher.update(b"stratomicon-os-clipboard:files:");
    for (index, entry) in sanitized.iter().enumerate() {
        if index > 0 {
            hasher.update(b"\0");
        }
        hasher.update(entry.as_bytes());
    }
    let item_count = sanitized.len();
    Some(OsClipboardSnapshotDto {
        byte_length: total_bytes,
        fingerprint: encode_hex_lower(&hasher.finalize()),
        item_count,
        kind: "files",
        paths: Some(sanitized),
        text: None,
    })
}

/// Builds a bounded, validated [`OsClipboardSnapshotDto`] from native OS clipboard UTF-8 text.
///
/// # Errors
///
/// Returns [`IpcError::ClipboardTextTooLarge`] or [`IpcError::InvalidClipboardText`] on bound/NUL failure.
pub fn build_text_clipboard_snapshot(text: String) -> Result<OsClipboardSnapshotDto, IpcError> {
    if text.is_empty() {
        return Ok(build_empty_clipboard_snapshot());
    }
    let _ = validate_clipboard_text(&text)?;
    let byte_length = text.len();
    let mut hasher = Sha256::new();
    hasher.update(b"stratomicon-os-clipboard:text:");
    hasher.update(text.as_bytes());
    Ok(OsClipboardSnapshotDto {
        byte_length,
        fingerprint: encode_hex_lower(&hasher.finalize()),
        item_count: 1,
        kind: "text",
        paths: None,
        text: Some(text),
    })
}

/// Projects an [`OsClipboardSnapshotDto`] into a metadata-only [`OsClipboardFingerprintDto`].
#[must_use]
pub fn clipboard_snapshot_to_fingerprint(
    snapshot: &OsClipboardSnapshotDto,
) -> OsClipboardFingerprintDto {
    OsClipboardFingerprintDto {
        byte_length: snapshot.byte_length,
        fingerprint: snapshot.fingerprint.clone(),
        item_count: snapshot.item_count,
        kind: snapshot.kind,
    }
}

/// Reads a metadata-only freshness fingerprint from the native OS clipboard without returning content.
///
/// # Errors
///
/// Returns [`IpcError::ClipboardReadFailed`], [`IpcError::ClipboardTextTooLarge`], or
/// [`IpcError::InvalidClipboardText`] when reading fails.
pub(crate) fn read_os_clipboard_fingerprint(
    app_handle: &AppHandle,
) -> Result<OsClipboardFingerprintDto, IpcError> {
    let snapshot = read_os_clipboard_snapshot(app_handle)?;
    Ok(clipboard_snapshot_to_fingerprint(&snapshot))
}

/// Reads a bounded snapshot of native OS clipboard content (`arboard` on desktop,
/// `tauri-plugin-clipboard-manager` on Android).
///
/// # Errors
///
/// Returns [`IpcError::ClipboardReadFailed`], [`IpcError::ClipboardTextTooLarge`], or
/// [`IpcError::InvalidClipboardText`] when reading fails.
pub(crate) fn read_os_clipboard_snapshot(
    app_handle: &AppHandle,
) -> Result<OsClipboardSnapshotDto, IpcError> {
    #[cfg(target_os = "android")]
    {
        match app_handle.clipboard().read_text() {
            Ok(text) => build_text_clipboard_snapshot(text),
            Err(_) => Ok(build_empty_clipboard_snapshot()),
        }
    }
    #[cfg(not(target_os = "android"))]
    {
        app_handle.state::<DesktopClipboardState>().read_snapshot()
    }
}

/// Reads file paths first, then UTF-8 text from an open `arboard::Clipboard` instance.
#[cfg(not(target_os = "android"))]
fn read_arboard_snapshot(
    clipboard: &mut arboard::Clipboard,
) -> Result<OsClipboardSnapshotDto, IpcError> {
    match clipboard.get().file_list() {
        Ok(raw_paths) if !raw_paths.is_empty() => {
            if let Some(files_snapshot) = build_files_clipboard_snapshot(&raw_paths) {
                return Ok(files_snapshot);
            }
        }
        Ok(_)
        | Err(
            arboard::Error::ContentNotAvailable
            | arboard::Error::ConversionFailure
            | arboard::Error::Unknown { .. },
        ) => {}
        Err(_) => return Err(IpcError::ClipboardReadFailed),
    }
    match clipboard.get_text() {
        Ok(text) => build_text_clipboard_snapshot(text),
        Err(arboard::Error::ContentNotAvailable | arboard::Error::ConversionFailure) => {
            Ok(build_empty_clipboard_snapshot())
        }
        Err(_) => Err(IpcError::ClipboardReadFailed),
    }
}

/// Writes a pre-validated local file list to the native OS clipboard (`arboard` on desktop;
/// returns [`IpcError::ClipboardWriteFailed`] on Android so the frontend falls back to text).
///
/// Callers MUST validate `paths` with [`validate_clipboard_file_paths`] beforehand and invoke this
/// helper off the main UI thread (for example inside `tauri::async_runtime::spawn_blocking`).
///
/// # Errors
///
/// Returns [`IpcError::InvalidClipboardFiles`] when a path is missing or not a file/directory, or
/// [`IpcError::ClipboardWriteFailed`] when the OS clipboard rejects or does not support file lists.
pub(crate) fn write_validated_clipboard_files(
    app_handle: &AppHandle,
    paths: &[PathBuf],
) -> Result<(), IpcError> {
    #[cfg(target_os = "android")]
    {
        let _ = (app_handle, paths);
        Err(IpcError::ClipboardWriteFailed)
    }
    #[cfg(not(target_os = "android"))]
    {
        app_handle
            .state::<DesktopClipboardState>()
            .write_files(paths)
    }
}

/// Writes a pre-validated straight RGBA8888 image to the native OS clipboard (`arboard` on desktop;
/// returns [`IpcError::ClipboardWriteFailed`] on Android so the frontend falls back to Web APIs).
///
/// Callers MUST validate and decode the PNG payload beforehand and invoke this helper off the main
/// UI thread (for example inside `tauri::async_runtime::spawn_blocking`).
///
/// # Errors
///
/// Returns [`IpcError::InvalidClipboardImage`] on invalid dimensions/buffer length or
/// [`IpcError::ClipboardWriteFailed`] when the OS clipboard rejects or does not support images.
pub(crate) fn write_validated_clipboard_image(
    app_handle: &AppHandle,
    width: usize,
    height: usize,
    rgba: &[u8],
) -> Result<(), IpcError> {
    #[cfg(target_os = "android")]
    {
        let _ = (app_handle, width, height, rgba);
        Err(IpcError::ClipboardWriteFailed)
    }
    #[cfg(not(target_os = "android"))]
    {
        app_handle
            .state::<DesktopClipboardState>()
            .write_image(width, height, rgba)
    }
}

/// Writes pre-validated UTF-8 text to the native OS clipboard (`arboard` on desktop,
/// `tauri-plugin-clipboard-manager` on Android) without re-scanning for size or NUL bytes.
///
/// Callers MUST validate `text` with [`validate_clipboard_text`] beforehand and invoke this helper
/// off the main UI thread (for example inside `tauri::async_runtime::spawn_blocking`) because
/// Android's mobile plugin bridge blocks synchronously on the Android main thread and desktop OS
/// clipboard backends perform synchronous lock/IPC operations.
///
/// # Errors
///
/// Returns [`IpcError::ClipboardWriteFailed`] when the OS clipboard rejects the write.
pub(crate) fn write_validated_clipboard_text<'a>(
    app_handle: &AppHandle,
    text: impl Into<Cow<'a, str>>,
) -> Result<(), IpcError> {
    #[cfg(target_os = "android")]
    {
        app_handle
            .clipboard()
            .write_text(text)
            .map_err(|_| IpcError::ClipboardWriteFailed)
    }
    #[cfg(not(target_os = "android"))]
    {
        app_handle.state::<DesktopClipboardState>().write_text(text)
    }
}

/// Encodes an absolute POSIX path byte slice as an RFC 8089 `file://` URI for `FileManager1`.
#[cfg(any(target_os = "linux", test))]
fn encode_posix_file_uri_bytes(path_bytes: &[u8]) -> Option<String> {
    if !path_bytes.starts_with(b"/") || path_bytes.contains(&0) {
        return None;
    }
    let mut uri = String::with_capacity("file://".len() + path_bytes.len());
    uri.push_str("file://");
    for &byte in path_bytes {
        let is_unreserved_or_slash =
            byte.is_ascii_alphanumeric() || matches!(byte, b'/' | b'-' | b'.' | b'_' | b'~');
        if is_unreserved_or_slash {
            uri.push(char::from(byte));
        } else {
            let _ = write!(uri, "%{byte:02X}");
        }
    }
    Some(uri)
}

/// Dispatches an OS local-path open request via `open` on Linux or `tauri-plugin-opener` elsewhere.
fn open_path_via_os(app_handle: &AppHandle, target_path: &str) -> Result<(), IpcError> {
    #[cfg(target_os = "linux")]
    {
        let _ = app_handle;
        let path = Path::new(target_path);
        let _ = fs::metadata(path).map_err(|_| IpcError::ExternalOpenFailed)?;
        open::that_detached(path).map_err(|_| IpcError::ExternalOpenFailed)
    }
    #[cfg(not(target_os = "linux"))]
    {
        app_handle
            .opener()
            .open_path(target_path, None::<&str>)
            .map_err(|_| IpcError::ExternalOpenFailed)
    }
}

/// Dispatches an OS browser open request via `open` on Linux or `tauri-plugin-opener` elsewhere.
fn open_url_via_os(app_handle: &AppHandle, validated_url: &str) -> Result<(), IpcError> {
    #[cfg(target_os = "linux")]
    {
        let _ = app_handle;
        open::that_detached(validated_url).map_err(|_| IpcError::ExternalOpenFailed)
    }
    #[cfg(not(target_os = "linux"))]
    {
        app_handle
            .opener()
            .open_url(validated_url, None::<&str>)
            .map_err(|_| IpcError::ExternalOpenFailed)
    }
}

/// Selects a file inside its desktop file manager using `org.freedesktop.FileManager1` on Linux
/// or `tauri-plugin-opener` on other desktop targets.
#[cfg(desktop)]
fn reveal_file_via_os(app_handle: &AppHandle, reveal_path: &Path) -> Result<(), IpcError> {
    #[cfg(target_os = "linux")]
    {
        let _ = app_handle;
        let canonical = fs::canonicalize(reveal_path).map_err(|_| IpcError::ExternalOpenFailed)?;
        let file_uri = encode_posix_file_uri_bytes(canonical.as_os_str().as_bytes())
            .ok_or(IpcError::ExternalOpenFailed)?;
        let connection =
            dbus::blocking::Connection::new_session().map_err(|_| IpcError::ExternalOpenFailed)?;
        let proxy = connection.with_proxy(
            "org.freedesktop.FileManager1",
            "/org/freedesktop/FileManager1",
            LINUX_FILE_MANAGER_DBUS_TIMEOUT,
        );
        let uris = [file_uri.as_str()];
        let (): () = proxy
            .method_call(
                "org.freedesktop.FileManager1",
                "ShowItems",
                (uris.as_slice(), ""),
            )
            .map_err(|_| IpcError::ExternalOpenFailed)?;
        Ok(())
    }
    #[cfg(not(target_os = "linux"))]
    {
        app_handle
            .opener()
            .reveal_item_in_dir(reveal_path)
            .map_err(|_| IpcError::ExternalOpenFailed)
    }
}

/// Constructs a sanitized [`FileDialogBuilder`] from frontend options for open and save dialogs.
fn build_file_dialog(
    app_handle: &AppHandle,
    options: &FilePickerOptionsDto,
) -> FileDialogBuilder<tauri::Wry> {
    let mut builder = app_handle.dialog().file();

    #[cfg(desktop)]
    if let Some(window) = app_handle.get_webview_window("main") {
        builder = builder.set_parent(&window);
    }

    if let Some(title) = sanitize_dialog_title(options.title.as_deref()) {
        builder = builder.set_title(title);
    }
    if let Some(directory) = sanitize_initial_directory(options.initial_path.as_deref()) {
        builder = builder.set_directory(directory);
    }
    if let Some(file_name) = sanitize_default_file_name(options.default_file_name.as_deref()) {
        builder = builder.set_file_name(file_name);
    }

    let validated_filters = sanitize_file_filters(&options.filters);
    let mut extension_refs: Vec<&str> = Vec::with_capacity(MAX_EXTENSIONS_PER_FILTER);
    for filter in &validated_filters {
        extension_refs.clear();
        extension_refs.extend(filter.extensions.iter().map(String::as_str));
        builder = builder.add_filter(&filter.name, &extension_refs);
    }

    builder
}

/// Maps a canonical lowercase platform identifier to its deterministic [`PlatformCapabilitiesDto`].
#[must_use]
const fn capabilities_for_platform(platform: &'static str) -> PlatformCapabilitiesDto {
    let flags = match platform.as_bytes() {
        b"windows" | b"linux" => {
            CAPABILITY_EXTERNAL_OPEN
                | CAPABILITY_FILE_CHOOSER
                | CAPABILITY_FOLDER_PICKER
                | CAPABILITY_IOS_ARCHITECTED_UNTESTED
                | CAPABILITY_REVEAL_IN_EXPLORER
                | CAPABILITY_VAULT_WATCHER
        }
        b"android" | b"ios" => {
            CAPABILITY_EXTERNAL_OPEN | CAPABILITY_FILE_CHOOSER | CAPABILITY_IOS_ARCHITECTED_UNTESTED
        }
        _ => CAPABILITY_IOS_ARCHITECTED_UNTESTED,
    };
    PlatformCapabilitiesDto::from_flags(flags, platform)
}

/// Returns true when `raw` contains percent-encoded path separators (`%2F`, `%5C`) or `%00`.
fn contains_percent_separator(raw: &str) -> bool {
    raw.as_bytes().windows(3).any(|window| {
        let [b'%', high, low] = *window else {
            return false;
        };
        let pair = [high, low];
        pair.eq_ignore_ascii_case(b"2f") || pair.eq_ignore_ascii_case(b"5c") || pair == *b"00"
    })
}

/// Returns true when `raw` begins with a supported absolute local filesystem prefix (POSIX `/...`
/// excluding `//` and `/\`, Windows drive `X:/...` / `X:\...`, or clean Windows verbatim drive
/// `\\?\X:\...` without forward slashes).
fn is_supported_clipboard_local_path_prefix(raw: &str) -> bool {
    if raw.starts_with('/') {
        return !raw.starts_with("//") && !raw.starts_with("/\\");
    }
    if let Some(verbatim_tail) = raw.strip_prefix(r"\\?\") {
        let tail_bytes = verbatim_tail.as_bytes();
        return !verbatim_tail.contains('/')
            && tail_bytes.len() >= 3
            && tail_bytes[0].is_ascii_alphabetic()
            && tail_bytes[1] == b':'
            && tail_bytes[2] == b'\\';
    }
    let bytes = raw.as_bytes();
    bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && matches!(bytes[2], b'/' | b'\\')
}

/// Normalizes a local filesystem [`Path`] returned by a native file dialog.
fn normalize_local_path(path: &Path) -> Option<String> {
    let raw = path.to_str()?;
    if raw.trim().is_empty()
        || raw.len() > MAX_PICKED_PATH_BYTES
        || raw.chars().any(is_forbidden_control_or_bidi)
    {
        return None;
    }
    Some(raw.to_owned())
}

/// Resolves the current user's home directory from `HOME` / `USERPROFILE` for `~/` expansion.
#[cfg(desktop)]
fn current_user_home_dir() -> Option<PathBuf> {
    #[cfg(windows)]
    let raw = env::var_os("USERPROFILE").or_else(|| env::var_os("HOME"))?;
    #[cfg(not(windows))]
    let raw = env::var_os("HOME")?;
    (!raw.is_empty()).then(|| PathBuf::from(raw))
}

/// Resolves and validates an inline local path (`file:///...`, `/...`, `~/...`, or `C:/...`)
/// against the active user's home directory before desktop file-manager reveal.
#[cfg(desktop)]
fn resolve_inline_local_path_for_reveal(raw_path: &str) -> Result<PathBuf, IpcError> {
    let home_dir = current_user_home_dir();
    resolve_inline_local_path_with_home(raw_path, home_dir.as_deref())
}

/// Resolves and validates an inline local path using an explicit optional `home_dir`.
#[cfg(any(desktop, test))]
fn resolve_inline_local_path_with_home(
    raw_path: &str,
    home_dir: Option<&Path>,
) -> Result<PathBuf, IpcError> {
    if !is_valid_inline_local_path(raw_path) {
        return Err(IpcError::ExternalOpenFailed);
    }
    let candidate = if raw_path.starts_with("file:///") {
        let decoded =
            normalize_file_uri_to_local_path(raw_path).ok_or(IpcError::ExternalOpenFailed)?;
        PathBuf::from(decoded)
    } else if raw_path == "~" || raw_path.starts_with("~/") || raw_path.starts_with("~\\") {
        let home = home_dir.ok_or(IpcError::ExternalOpenFailed)?;
        let _ = validate_local_open_path(home)?;
        if raw_path == "~" {
            home.to_path_buf()
        } else {
            let relative_suffix = &raw_path[2..];
            if relative_suffix.is_empty() {
                home.to_path_buf()
            } else {
                let suffix_path = Path::new(relative_suffix);
                if suffix_path.components().any(|component| {
                    matches!(
                        component,
                        Component::Prefix(_) | Component::RootDir | Component::ParentDir
                    )
                }) {
                    return Err(IpcError::ExternalOpenFailed);
                }
                home.join(suffix_path)
            }
        }
    } else {
        PathBuf::from(raw_path)
    };
    let _ = validate_local_open_path(&candidate)?;
    Ok(candidate)
}

/// Strips C0/C1/DEL controls and Unicode `BiDi` overrides, trims edge spaces, and clamps to `max_bytes`.
fn sanitize_bounded_label(raw: &str, max_bytes: usize) -> Option<String> {
    let mut cleaned = String::with_capacity(raw.len().min(max_bytes));
    for character in raw.chars() {
        if is_forbidden_control_or_bidi(character) {
            continue;
        }
        if cleaned.is_empty() && character.is_whitespace() {
            continue;
        }
        let Some(next_len) = cleaned.len().checked_add(character.len_utf8()) else {
            break;
        };
        if next_len > max_bytes {
            break;
        }
        cleaned.push(character);
    }
    let trimmed_len = cleaned.trim_end().len();
    cleaned.truncate(trimmed_len);
    (!cleaned.is_empty()).then_some(cleaned)
}

/// Normalizes one raw file extension token, stripping one optional leading `.` and enforcing ASCII safety.
fn sanitize_extension_token(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    let stripped = trimmed.strip_prefix('.').unwrap_or(trimmed);
    if stripped.is_empty() || stripped.len() > MAX_EXTENSION_BYTES {
        return None;
    }
    let all_allowed = stripped
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_');
    if !all_allowed {
        return None;
    }
    Some(stripped.to_ascii_lowercase())
}

/// Sanitizes a single [`FilePickerFilterDto`] into a [`ValidatedFileFilter`], returning `None` if empty.
fn sanitize_single_filter(filter: &FilePickerFilterDto) -> Option<ValidatedFileFilter> {
    let name = sanitize_bounded_label(&filter.name, MAX_FILTER_NAME_BYTES)?;
    let capacity = filter.extensions.len().min(MAX_EXTENSIONS_PER_FILTER);
    let mut extensions = Vec::with_capacity(capacity);
    let mut seen = BTreeSet::new();

    for raw_extension in filter.extensions.iter().take(MAX_EXTENSIONS_PER_FILTER) {
        if let Some(extension) = sanitize_extension_token(raw_extension) {
            if seen.insert(extension.clone()) {
                extensions.push(extension);
            }
        }
    }

    (!extensions.is_empty()).then_some(ValidatedFileFilter { extensions, name })
}

/// Normalizes a pre-validated desktop path for Windows default-app launch by simplifying short
/// `\\?\C:\...` and `\\?\UNC\...` verbatim prefixes for `ShellExecuteW` compatibility.
#[cfg(any(all(not(target_os = "android"), not(target_os = "linux")), test))]
#[must_use]
fn resolve_windows_default_open_target(path: &Path) -> String {
    let raw = path.to_string_lossy();
    simplify_windows_verbatim_path_str(raw.as_ref()).into_owned()
}

/// Simplifies short Windows verbatim drive (`\\?\C:\...`) and UNC (`\\?\UNC\...`) prefixes before
/// passing paths to OS shell openers (`ShellExecuteW` and File Explorer).
///
/// Refuses to strip `\\?\` when the path contains forward slashes, parent traversal (`..`),
/// leading-dash segments, or malformed/oversized UNC tails.
#[must_use]
fn simplify_windows_verbatim_path_str(raw: &str) -> Cow<'_, str> {
    let Some(rest) = raw.strip_prefix(r"\\?\") else {
        return Cow::Borrowed(raw);
    };
    if rest.is_empty() || validate_windows_verbatim_open_path_str(raw).is_err() {
        return Cow::Borrowed(raw);
    }
    if let Some(unc_prefix) = rest.get(..4) {
        if unc_prefix.eq_ignore_ascii_case(r"UNC\") {
            if let Some(unc_tail) = rest.get(4..).filter(|tail| {
                !tail.is_empty()
                    && !tail.starts_with('\\')
                    && tail.contains('\\')
                    && tail.len().saturating_add(2) < WINDOWS_MAX_PATH_BYTES
            }) {
                let mut simplified = String::with_capacity(2 + unc_tail.len());
                simplified.push_str(r"\\");
                simplified.push_str(unc_tail);
                return Cow::Owned(simplified);
            }
            return Cow::Borrowed(raw);
        }
    }
    let bytes = rest.as_bytes();
    let is_drive_path =
        bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && bytes[2] == b'\\';
    if is_drive_path && rest.len() < WINDOWS_MAX_PATH_BYTES {
        return Cow::Borrowed(rest);
    }
    Cow::Borrowed(raw)
}

/// Validates that a local path intended for external opening is absolute, safe UTF-8, within
/// length bounds, and free of traversal or leading-dash segments both before and after Windows
/// verbatim-prefix simplification.
fn validate_local_open_path(path: &Path) -> Result<&str, IpcError> {
    if !path.is_absolute() {
        return Err(IpcError::ExternalOpenFailed);
    }
    let raw = path.to_str().ok_or(IpcError::ExternalOpenFailed)?;
    if raw.trim().is_empty()
        || raw.starts_with('-')
        || raw.len() > MAX_PICKED_PATH_BYTES
        || raw.chars().any(is_forbidden_control_or_bidi)
    {
        return Err(IpcError::ExternalOpenFailed);
    }
    validate_windows_verbatim_open_path_str(raw)?;
    validate_open_path_components(path)?;

    let simplified = simplify_windows_verbatim_path_str(raw);
    if simplified.as_ref() != raw {
        let simplified_path = Path::new(simplified.as_ref());
        if !simplified_path.is_absolute() {
            return Err(IpcError::ExternalOpenFailed);
        }
        validate_open_path_components(simplified_path)?;
    }
    Ok(raw)
}

/// Validates path components against parent traversal and leading-dash segments.
fn validate_open_path_components(path: &Path) -> Result<(), IpcError> {
    for component in path.components() {
        match component {
            Component::ParentDir => return Err(IpcError::ExternalOpenFailed),
            Component::Normal(segment)
                if segment
                    .to_str()
                    .is_none_or(|text| text == ".." || text.starts_with('-')) =>
            {
                return Err(IpcError::ExternalOpenFailed);
            }
            _ => {}
        }
    }
    Ok(())
}

/// Validates one raw path string for native OS file-list clipboard writing.
fn validate_single_clipboard_file_path(raw: &str) -> Result<(), IpcError> {
    if raw.trim().is_empty()
        || raw.len() > MAX_PICKED_PATH_BYTES
        || raw.chars().any(is_forbidden_control_or_bidi)
        || !is_supported_clipboard_local_path_prefix(raw)
        || raw.split(['/', '\\']).any(|segment| segment == "..")
    {
        return Err(IpcError::InvalidClipboardFiles);
    }
    let path = Path::new(raw);
    if !path.is_absolute()
        || path
            .components()
            .any(|component| matches!(component, Component::ParentDir))
    {
        return Err(IpcError::InvalidClipboardFiles);
    }
    Ok(())
}

/// Rejects forward slashes, `..` traversal segments, and leading-dash segments inside Windows
/// `\\?\` verbatim paths where `std::path::Path` does not treat `/` as a separator.
fn validate_windows_verbatim_open_path_str(raw: &str) -> Result<(), IpcError> {
    let Some(rest) = raw.strip_prefix(r"\\?\") else {
        return Ok(());
    };
    if rest.is_empty() || rest.contains('/') {
        return Err(IpcError::ExternalOpenFailed);
    }
    for segment in rest.split('\\') {
        if segment == ".." || segment.starts_with('-') {
            return Err(IpcError::ExternalOpenFailed);
        }
    }
    Ok(())
}

#[cfg(test)]
#[path = "platform_os_tests.rs"]
mod tests;
