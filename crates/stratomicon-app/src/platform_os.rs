// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Native OS file/folder choosers, clipboard writes, and external application handoff backed by Tauri v2 plugins.
//!
//! # Platform Support
//!
//! - **Windows, Linux, and Android:** Directly supported via `tauri-plugin-clipboard-manager`
//!   (Windows Win32 clipboard, Linux X11/Wayland clipboard, Android `ClipboardManager`),
//!   `tauri-plugin-dialog` (Win32 `IFileDialog`, Linux XDG Desktop Portal / GTK, Android Storage
//!   Access Framework), and `tauri-plugin-opener` (Windows `ShellExecute`, Linux XDG Desktop
//!   Portal / `xdg-open`, Android `Intent.ACTION_VIEW` via `FileProvider`). Upstream
//!   `tauri-plugin-dialog` 2.x gates native folder selection (`blocking_pick_folder`) behind
//!   `#[cfg(desktop)]`; on Android, single-file, multi-file, and save choosers, clipboard writes,
//!   and external opening compile and run natively while [`pick_folder`] returns
//!   [`IpcError::FolderPickerUnavailable`].
//! - **iOS:** Architecturally considered through Tauri v2's cross-platform
//!   `tauri-plugin-clipboard-manager`, `tauri-plugin-dialog`, and `tauri-plugin-opener`
//!   abstraction (`UIPasteboard`, `UIDocumentPickerViewController`, and
//!   `UIDocumentInteractionController`, avoiding desktop-only `std::process::Command` shell-outs).
//!   Not directly supported or tested because no iOS device or toolchain is available for
//!   verification.

use std::borrow::Cow;
use std::collections::BTreeSet;
use std::path::{Component, Path, PathBuf};

use stratomicon_library::is_forbidden_control_or_bidi;
use tauri::AppHandle;
#[cfg(desktop)]
use tauri::Manager;
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_dialog::{DialogExt, FileDialogBuilder, FilePath};
use tauri_plugin_opener::OpenerExt;

use crate::dto::{
    CAPABILITY_EXTERNAL_OPEN, CAPABILITY_FILE_CHOOSER, CAPABILITY_FOLDER_PICKER,
    CAPABILITY_IOS_ARCHITECTED_UNTESTED, CAPABILITY_REVEAL_IN_EXPLORER,
};
use crate::error::IpcError;

pub use crate::dto::{FilePickerFilterDto, FilePickerOptionsDto, PlatformCapabilitiesDto};

/// Maximum UTF-8 byte length accepted for a single native OS clipboard text write (`1 MiB`).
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
    app_handle
        .opener()
        .open_path(path_text, None::<&str>)
        .map_err(|_| IpcError::ExternalOpenFailed)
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
        app_handle
            .opener()
            .open_path(path_text, None::<&str>)
            .map_err(|_| IpcError::ExternalOpenFailed)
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
        let _ = validate_local_open_path(absolute_path)?;
        if app_handle
            .opener()
            .reveal_item_in_dir(absolute_path)
            .is_ok()
        {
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

/// Writes validated UTF-8 text to the native operating system clipboard via `tauri-plugin-clipboard-manager`.
///
/// MUST be invoked off the main UI thread (for example inside `tauri::async_runtime::spawn_blocking`)
/// because Android's mobile plugin bridge blocks synchronously on the Android main thread and desktop
/// OS clipboard backends perform synchronous lock/IPC operations.
///
/// # Errors
///
/// Returns [`IpcError::ClipboardTextTooLarge`] when `text` exceeds [`MAX_CLIPBOARD_TEXT_BYTES`],
/// [`IpcError::InvalidClipboardText`] when `text` contains NUL bytes, or
/// [`IpcError::ClipboardWriteFailed`] when the OS clipboard rejects the write.
pub fn write_clipboard_text<'a>(
    app_handle: &AppHandle,
    text: impl Into<Cow<'a, str>>,
) -> Result<(), IpcError> {
    let text = text.into();
    let _ = validate_clipboard_text(text.as_ref())?;
    app_handle
        .clipboard()
        .write_text(text)
        .map_err(|_| IpcError::ClipboardWriteFailed)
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

/// Normalizes a local filesystem [`Path`] returned by a native file dialog.
fn normalize_local_path(path: &Path) -> Option<String> {
    let raw = path.to_string_lossy();
    if raw.trim().is_empty()
        || raw.len() > MAX_PICKED_PATH_BYTES
        || raw.chars().any(is_forbidden_control_or_bidi)
    {
        return None;
    }
    Some(raw.into_owned())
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

/// Validates that a local path intended for external opening is absolute, safe UTF-8, within
/// length bounds, and free of traversal or leading-dash segments.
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
    for component in path.components() {
        match component {
            Component::ParentDir => return Err(IpcError::ExternalOpenFailed),
            Component::Normal(segment)
                if segment.to_str().is_some_and(|text| text.starts_with('-')) =>
            {
                return Err(IpcError::ExternalOpenFailed);
            }
            _ => {}
        }
    }
    Ok(raw)
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::str::FromStr;
    use std::time::{SystemTime, UNIX_EPOCH};

    use serde_json::Value;

    use super::*;

    fn unique_temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock after epoch")
            .as_nanos();
        std::env::temp_dir().join(format!("stratomicon-platform-os-{label}-{nanos}"))
    }

    #[test]
    fn platform_capabilities_cover_windows_linux_android_ios_and_unknown_fallback() {
        for desktop_platform in ["windows", "linux"] {
            let capabilities = capabilities_for_platform(desktop_platform);
            assert_eq!(capabilities.platform(), desktop_platform);
            assert!(capabilities.external_open_supported());
            assert!(capabilities.file_chooser_supported());
            assert!(capabilities.folder_picker_supported());
            assert!(capabilities.reveal_in_explorer_supported());
            assert!(capabilities.ios_architected_untested());
        }

        for mobile_platform in ["android", "ios"] {
            let capabilities = capabilities_for_platform(mobile_platform);
            assert_eq!(capabilities.platform(), mobile_platform);
            assert!(capabilities.external_open_supported());
            assert!(capabilities.file_chooser_supported());
            assert!(!capabilities.folder_picker_supported());
            assert!(!capabilities.reveal_in_explorer_supported());
            assert!(capabilities.ios_architected_untested());
        }

        let fallback = capabilities_for_platform("unknown");
        assert_eq!(fallback.platform(), "unknown");
        assert!(!fallback.external_open_supported());
        assert!(!fallback.file_chooser_supported());
        assert!(!fallback.folder_picker_supported());
        assert!(!fallback.reveal_in_explorer_supported());
        assert!(fallback.ios_architected_untested());

        let current = current_platform_capabilities();
        let serialized = serde_json::to_value(current).expect("capabilities must serialize");
        assert_eq!(
            serialized["platform"],
            Value::String(current.platform().into())
        );
        assert_eq!(
            serialized["externalOpenSupported"],
            Value::Bool(current.external_open_supported())
        );
        assert_eq!(
            serialized["fileChooserSupported"],
            Value::Bool(current.file_chooser_supported())
        );
        assert_eq!(
            serialized["folderPickerSupported"],
            Value::Bool(current.folder_picker_supported())
        );
        assert_eq!(
            serialized["iosArchitectedUntested"],
            Value::Bool(current.ios_architected_untested())
        );
        assert_eq!(
            serialized["revealInExplorerSupported"],
            Value::Bool(current.reveal_in_explorer_supported())
        );
    }

    #[test]
    fn sanitize_dialog_title_strips_controls_bidi_and_clamps_utf8_boundaries() {
        assert_eq!(sanitize_dialog_title(None), None);
        assert_eq!(sanitize_dialog_title(Some("")), None);
        assert_eq!(sanitize_dialog_title(Some("   \t\r\n\0  ")), None);
        assert_eq!(
            sanitize_dialog_title(Some("  Select vault\x1b\u{009B}\u{202E}\u{2066}\u{061C}  ")),
            Some("Select vault".to_owned())
        );

        let exact_limit = "a".repeat(MAX_DIALOG_TITLE_BYTES);
        assert_eq!(
            sanitize_dialog_title(Some(&exact_limit)).as_deref(),
            Some(exact_limit.as_str())
        );

        let over_limit = "a".repeat(MAX_DIALOG_TITLE_BYTES + 25);
        let clamped_ascii = sanitize_dialog_title(Some(&over_limit)).expect("clamped title");
        assert_eq!(clamped_ascii.len(), MAX_DIALOG_TITLE_BYTES);

        // Two-byte UTF-8 character (`é`) repeated past the byte cap must clamp cleanly on char boundary.
        let multibyte = "é".repeat(MAX_DIALOG_TITLE_BYTES);
        let clamped_utf8 = sanitize_dialog_title(Some(&multibyte)).expect("clamped utf8 title");
        assert!(clamped_utf8.len() <= MAX_DIALOG_TITLE_BYTES);
        assert!(clamped_utf8.len() >= MAX_DIALOG_TITLE_BYTES - 1);
    }

    #[test]
    fn sanitize_initial_directory_validates_existence_type_controls_and_traversal() {
        let workspace = unique_temp_dir("init-dir");
        let existing_dir = workspace.join("vault");
        let regular_file = workspace.join("note.nom");
        fs::create_dir_all(&existing_dir).expect("create test directory");
        fs::write(&regular_file, "document \"doc-1\" {}").expect("create test file");

        assert_eq!(sanitize_initial_directory(None), None);
        assert_eq!(sanitize_initial_directory(Some("")), None);
        assert_eq!(sanitize_initial_directory(Some("   ")), None);

        let valid_str = existing_dir.to_str().expect("utf8 dir path");
        assert_eq!(
            sanitize_initial_directory(Some(&format!("  {valid_str}  "))),
            Some(existing_dir.clone())
        );

        let file_str = regular_file.to_str().expect("utf8 file path");
        assert_eq!(
            sanitize_initial_directory(Some(file_str)),
            None,
            "regular file must not pass as initial directory"
        );

        let missing = workspace.join("does-not-exist");
        assert_eq!(
            sanitize_initial_directory(missing.to_str()),
            None,
            "non-existent directory must be rejected"
        );

        let traversal = format!("{valid_str}/../vault");
        assert_eq!(
            sanitize_initial_directory(Some(&traversal)),
            None,
            "parent traversal must be rejected"
        );

        for injected in [
            format!("{valid_str}\0"),
            format!("{valid_str}\n"),
            format!("{valid_str}\u{202E}"),
            "a".repeat(MAX_INITIAL_DIRECTORY_BYTES + 1),
        ] {
            assert_eq!(
                sanitize_initial_directory(Some(&injected)),
                None,
                "injected or oversized initial directory must be rejected"
            );
        }

        let _ = fs::remove_dir_all(&workspace);
    }

    #[test]
    fn sanitize_default_file_name_enforces_path_bounds_and_injection_rules() {
        assert_eq!(sanitize_default_file_name(None), None);
        assert_eq!(sanitize_default_file_name(Some("")), None);
        assert_eq!(sanitize_default_file_name(Some("   ")), None);

        assert_eq!(
            sanitize_default_file_name(Some("  Quarterly Report.nom  ")),
            Some("Quarterly Report.nom".to_owned())
        );
        assert_eq!(
            sanitize_default_file_name(Some("archive.tar.gz")),
            Some("archive.tar.gz".to_owned())
        );
        assert_eq!(
            sanitize_default_file_name(Some(".env")),
            Some(".env".to_owned())
        );

        let max_len_name = "a".repeat(MAX_DEFAULT_FILE_NAME_BYTES);
        assert_eq!(
            sanitize_default_file_name(Some(&max_len_name)).as_deref(),
            Some(max_len_name.as_str())
        );
        let over_len_name = "a".repeat(MAX_DEFAULT_FILE_NAME_BYTES + 1);
        assert_eq!(sanitize_default_file_name(Some(&over_len_name)), None);

        let rejected = [
            ".",
            "..",
            "../secret.nom",
            "notes/child.nom",
            "notes\\child.nom",
            "C:evil.nom",
            "note.nom:ads",
            "trailing.",
            "a..b.nom",
            "encoded%2Fslash.nom",
            "encoded%2fslash.nom",
            "encoded%5Cslash.nom",
            "encoded%00nul.nom",
            "nul\0byte.nom",
            "newline\nfile.nom",
            "trailing-newline.nom\n",
            "trailing-cr.nom\r",
            "ansi\x1bfile.nom",
            "bidi\u{202E}txt.exe",
            "bidi\u{200F}file.nom",
        ];
        for candidate in rejected {
            assert_eq!(
                sanitize_default_file_name(Some(candidate)),
                None,
                "expected rejection for default file name `{candidate:?}`"
            );
        }
    }

    #[test]
    fn sanitize_file_filters_bounds_counts_normalizes_extensions_and_skips_invalid_entries() {
        let input = vec![
            FilePickerFilterDto {
                extensions: vec![
                    ".NOM".into(),
                    "nom".into(),
                    "txt".into(),
                    "my-ext_1".into(),
                    String::new(),
                    ".".into(),
                    "..nom".into(),
                    "bad/ext".into(),
                    "bad ext".into(),
                    "*.pdf".into(),
                    "a".repeat(MAX_EXTENSION_BYTES),
                    "b".repeat(MAX_EXTENSION_BYTES + 1),
                ],
                name: "  Stratomicon\x1b Notes \u{202E} ".into(),
            },
            FilePickerFilterDto {
                extensions: vec!["pdf".into()],
                name: "   \0\n ".into(),
            },
            FilePickerFilterDto {
                extensions: vec!["../bad".into(), String::new()],
                name: "All invalid".into(),
            },
        ];

        let sanitized = sanitize_file_filters(&input);
        assert_eq!(
            sanitized.len(),
            1,
            "empty-label and empty-ext filters must drop"
        );
        assert_eq!(sanitized[0].name, "Stratomicon Notes");
        assert_eq!(
            sanitized[0].extensions,
            vec![
                "nom".to_owned(),
                "txt".to_owned(),
                "my-ext_1".to_owned(),
                "a".repeat(MAX_EXTENSION_BYTES),
            ]
        );

        let excessive_extensions: Vec<String> = (0..(MAX_EXTENSIONS_PER_FILTER + 10))
            .map(|index| format!("ext{index}"))
            .collect();
        let excessive_filters: Vec<FilePickerFilterDto> = (0..(MAX_FILE_FILTERS + 10))
            .map(|index| FilePickerFilterDto {
                extensions: excessive_extensions.clone(),
                name: format!("Group {index}"),
            })
            .collect();
        let bounded = sanitize_file_filters(&excessive_filters);
        assert_eq!(bounded.len(), MAX_FILE_FILTERS);
        assert_eq!(bounded[0].extensions.len(), MAX_EXTENSIONS_PER_FILTER);
    }

    #[test]
    fn normalize_dialog_file_path_handles_local_paths_file_urls_android_saf_and_rejections() {
        let local = FilePath::from(PathBuf::from("/home/stefan/vault/Welcome.nom"));
        assert_eq!(
            normalize_dialog_file_path(local).as_deref(),
            Some("/home/stefan/vault/Welcome.nom")
        );

        let file_url =
            FilePath::from_str("file:///home/stefan/vault/Welcome.nom").expect("file url parse");
        assert_eq!(
            normalize_dialog_file_path(file_url).as_deref(),
            Some("/home/stefan/vault/Welcome.nom")
        );

        let saf_uri = FilePath::from_str(
            "content://com.android.externalstorage.documents/document/primary%3ADocuments%2FWelcome.nom",
        )
        .expect("content uri parse");
        assert_eq!(
            normalize_dialog_file_path(saf_uri).as_deref(),
            Some(
                "content://com.android.externalstorage.documents/document/primary%3ADocuments%2FWelcome.nom"
            )
        );

        let empty_path = FilePath::from(PathBuf::from("   "));
        assert_eq!(normalize_dialog_file_path(empty_path), None);

        let injected_path = FilePath::from(PathBuf::from("/tmp/evil\0path.nom"));
        assert_eq!(normalize_dialog_file_path(injected_path), None);

        let bidi_path = FilePath::from(PathBuf::from("/tmp/evil\u{202E}nom.exe"));
        assert_eq!(normalize_dialog_file_path(bidi_path), None);

        for rejected_url in [
            "javascript:alert(1)",
            "https://example.com/file.nom",
            "http://127.0.0.1/file.nom",
            "content:///missing-authority/doc/1",
            "content://user:pass@com.android.providers/doc/1",
        ] {
            let parsed = FilePath::from_str(rejected_url).expect("from_str is infallible");
            assert_eq!(
                normalize_dialog_file_path(parsed),
                None,
                "disallowed dialog URI `{rejected_url}` must be rejected"
            );
        }
    }

    #[test]
    fn validate_local_open_path_accepts_clean_paths_and_rejects_injected_or_oversized_paths() {
        assert_eq!(
            validate_local_open_path(Path::new("/home/stefan/vault/paper.pdf"))
                .expect("clean path"),
            "/home/stefan/vault/paper.pdf"
        );
        assert!(matches!(
            validate_local_open_path(Path::new("")),
            Err(IpcError::ExternalOpenFailed)
        ));
        assert!(matches!(
            validate_local_open_path(Path::new("/tmp/bad\0file.pdf")),
            Err(IpcError::ExternalOpenFailed)
        ));
        assert!(matches!(
            validate_local_open_path(Path::new("/tmp/bad\u{202E}file.pdf")),
            Err(IpcError::ExternalOpenFailed)
        ));
        let oversized = format!("/{}", "a".repeat(MAX_PICKED_PATH_BYTES));
        for rejected in [
            "relative/paper.pdf",
            "-flag.pdf",
            "/tmp/-flag.pdf",
            "/tmp/-dir/paper.pdf",
            "/tmp/../etc/passwd",
            oversized.as_str(),
        ] {
            assert!(
                matches!(
                    validate_local_open_path(Path::new(rejected)),
                    Err(IpcError::ExternalOpenFailed)
                ),
                "expected ExternalOpenFailed for `{rejected}`"
            );
        }
    }

    #[test]
    fn file_picker_options_dto_round_trips_camel_case_json() {
        let raw_json = r#"{
            "defaultFileName": "Report.nom",
            "filters": [{ "extensions": [".nom", "txt"], "name": "Nom documents" }],
            "initialPath": "/home/stefan/vault",
            "title": "Select note"
        }"#;
        let decoded: FilePickerOptionsDto =
            serde_json::from_str(raw_json).expect("FilePickerOptionsDto must deserialize");
        assert_eq!(decoded.default_file_name.as_deref(), Some("Report.nom"));
        assert_eq!(decoded.title.as_deref(), Some("Select note"));
        assert_eq!(decoded.initial_path.as_deref(), Some("/home/stefan/vault"));
        assert_eq!(decoded.filters.len(), 1);
        assert_eq!(decoded.filters[0].name, "Nom documents");
        assert_eq!(decoded.filters[0].extensions, vec![".nom", "txt"]);

        let empty: FilePickerOptionsDto =
            serde_json::from_str("{}").expect("empty object must deserialize with defaults");
        assert_eq!(empty, FilePickerOptionsDto::default());
    }

    #[test]
    fn validate_clipboard_text_accepts_verbatim_code_and_rejects_oversized_or_nul() {
        assert_eq!(validate_clipboard_text("").expect("empty text"), "");
        let multiline_code =
            "fn main() {\r\n\tprintln!(\"[[4wElC0mE1a]] \u{200E} Hello, Stratomicon!\");\r\n}\n";
        assert_eq!(
            validate_clipboard_text(multiline_code).expect("multiline source code"),
            multiline_code
        );

        let below_limit = "x".repeat(MAX_CLIPBOARD_TEXT_BYTES - 1);
        assert_eq!(
            validate_clipboard_text(&below_limit).expect("below limit must pass"),
            below_limit.as_str()
        );
        let exact_limit = "x".repeat(MAX_CLIPBOARD_TEXT_BYTES);
        assert_eq!(
            validate_clipboard_text(&exact_limit).expect("exact limit must pass"),
            exact_limit.as_str()
        );
        // 2-byte UTF-8 scalar repeating exactly 1 MiB passes; adding one more crosses 1 MiB.
        let exact_utf8_limit = "é".repeat(MAX_CLIPBOARD_TEXT_BYTES / 2);
        assert_eq!(exact_utf8_limit.len(), MAX_CLIPBOARD_TEXT_BYTES);
        assert_eq!(
            validate_clipboard_text(&exact_utf8_limit).expect("exact multibyte UTF-8 limit"),
            exact_utf8_limit.as_str()
        );
        let over_utf8_limit = format!("{exact_utf8_limit}é");
        assert_eq!(
            validate_clipboard_text(&over_utf8_limit)
                .expect_err("multibyte UTF-8 over 1 MiB must fail")
                .code(),
            "clipboard_text_too_large"
        );

        let over_limit = "x".repeat(MAX_CLIPBOARD_TEXT_BYTES + 1);
        assert_eq!(
            validate_clipboard_text(&over_limit)
                .expect_err("oversized must fail")
                .code(),
            "clipboard_text_too_large"
        );
        // Size bound takes precedence over NUL scan to avoid scanning arbitrarily large payloads.
        let oversized_with_nul = format!("\0{}", "x".repeat(MAX_CLIPBOARD_TEXT_BYTES));
        assert_eq!(
            validate_clipboard_text(&oversized_with_nul)
                .expect_err("oversized payload with NUL must report size limit first")
                .code(),
            "clipboard_text_too_large"
        );

        for invalid in ["\0", "\0leading", "hello\0world", "trailing\0"] {
            assert_eq!(
                validate_clipboard_text(invalid)
                    .expect_err("embedded NUL byte must fail")
                    .code(),
                "invalid_clipboard_text"
            );
        }
    }
}
