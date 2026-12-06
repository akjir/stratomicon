// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Desktop OS application discovery, safe non-shell app launch, and terminal emulator launch
//! (`os:launch`).

use std::collections::BTreeSet;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use stratomicon_library::{
    is_forbidden_control_or_bidi, mime_type_for_path, split_file_name_stem_extension,
};
use tauri::AppHandle;
use tauri_plugin_opener::OpenerExt;

use crate::dto::SystemAppInfoDto;
use crate::error::IpcError;

use super::shared::{path_exists_no_follow, validate_system_path};

/// Common desktop file extensions mapped to bare XDG MIME types beyond web asset types.
const DESKTOP_MIME_TABLE: &[(&str, &str)] = &[
    (".7z", "application/x-7z-compressed"),
    (".avi", "video/x-msvideo"),
    (".avif", "image/avif"),
    (".bmp", "image/bmp"),
    (".bz2", "application/x-bzip2"),
    (".c", "text/plain"),
    (".cc", "text/plain"),
    (".cpp", "text/plain"),
    (".csv", "text/csv"),
    (
        ".docx",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ),
    (".flac", "audio/flac"),
    (".gif", "image/gif"),
    (".go", "text/plain"),
    (".gz", "application/gzip"),
    (".h", "text/plain"),
    (".hpp", "text/plain"),
    (".java", "text/plain"),
    (".jsx", "text/javascript"),
    (".kt", "text/plain"),
    (".m4a", "audio/mp4"),
    (".mkv", "video/x-matroska"),
    (".mov", "video/quicktime"),
    (".mp3", "audio/mpeg"),
    (".mp4", "video/mp4"),
    (".odt", "application/vnd.oasis.opendocument.text"),
    (".ogg", "audio/ogg"),
    (".opus", "audio/opus"),
    (".py", "text/plain"),
    (".qml", "text/plain"),
    (".rar", "application/vnd.rar"),
    (".rs", "text/plain"),
    (".rtf", "application/rtf"),
    (".sh", "text/plain"),
    (".sql", "text/plain"),
    (".tar", "application/x-tar"),
    (".tgz", "application/gzip"),
    (".toml", "text/plain"),
    (".ts", "text/plain"),
    (".tsx", "text/plain"),
    (".wav", "audio/wav"),
    (".webm", "video/webm"),
    (".webp", "image/webp"),
    (".xml", "application/xml"),
    (".xz", "application/x-xz"),
    (".yaml", "text/plain"),
    (".yml", "text/plain"),
    (".zip", "application/zip"),
];

/// Maximum bytes read from a `.desktop` or MIME cache file (2 MiB).
#[cfg(target_os = "linux")]
const MAX_DESKTOP_FILE_BYTES: usize = 2 * 1024 * 1024;

/// Maximum candidate applications returned by `listOpenWithApps`.
#[cfg(target_os = "linux")]
const MAX_OPEN_WITH_APPS: usize = 32;

/// Parsed metadata for one Linux freedesktop `.desktop` application entry.
#[cfg(target_os = "linux")]
struct DesktopEntrySpec {
    exec: String,
    id: String,
    name: String,
}

/// Lists OS applications registered to open `raw_path` based on its MIME type.
///
/// # Errors
///
/// Returns [`IpcError`] when `raw_path` fails validation or does not exist.
pub(super) fn list_open_with_apps(raw_path: &str) -> Result<Vec<SystemAppInfoDto>, IpcError> {
    let path = validate_system_path(raw_path)?;
    if !path_exists_no_follow(&path) {
        return Err(IpcError::SystemFsNotFound);
    }
    let file_name = path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    let mime_type = resolve_desktop_mime_essence(&file_name);
    Ok(discover_apps_for_mime(mime_type))
}

/// Opens a validated directory in the user's preferred desktop terminal emulator without a shell.
///
/// # Errors
///
/// Returns [`IpcError`] when `raw_directory` is invalid/missing or no terminal emulator could spawn.
pub(super) fn open_terminal(raw_directory: &str) -> Result<(), IpcError> {
    let directory = validate_system_path(raw_directory)?;
    if !directory.is_dir() {
        return Err(IpcError::SystemFsNotFound);
    }
    spawn_platform_terminal(&directory)
}

/// Opens `raw_path` using the OS default application (when `app_id` is empty/none) or a chosen app.
///
/// # Errors
///
/// Returns [`IpcError`] when validation fails, the app is unknown, or spawning fails.
pub(super) fn open_with_app(
    raw_path: &str,
    app_id: Option<&str>,
    app_handle: &AppHandle,
) -> Result<(), IpcError> {
    let path = validate_system_path(raw_path)?;
    if !path_exists_no_follow(&path) {
        return Err(IpcError::SystemFsNotFound);
    }
    let cleaned_app_id = app_id.map(str::trim).filter(|value| !value.is_empty());
    let Some(target_app_id) = cleaned_app_id else {
        let path_text = path.to_string_lossy().into_owned();
        return app_handle
            .opener()
            .open_path(path_text, None::<&str>)
            .map_err(|_| IpcError::OsLaunchFailed);
    };
    launch_explicit_app(&path, target_app_id)
}

/// Resolves the bare `type/subtype` MIME essence for OS application lookup without `; charset=...` parameters.
pub(super) fn resolve_desktop_mime_essence(file_name: &str) -> &'static str {
    let raw_mime = mime_type_for_path(file_name);
    let essence = raw_mime.split(';').next().map_or(raw_mime, str::trim);
    if essence != "application/octet-stream" {
        return essence;
    }
    let (_, extension) = split_file_name_stem_extension(file_name);
    if extension.is_empty() {
        return essence;
    }
    for &(known_ext, mime) in DESKTOP_MIME_TABLE {
        if extension.eq_ignore_ascii_case(known_ext) {
            return mime;
        }
    }
    essence
}

/// Discovers Linux `.desktop` applications associated with `mime_type` via XDG `mimeapps.list` and `mimeinfo.cache`.
#[cfg(target_os = "linux")]
fn discover_apps_for_mime(mime_type: &str) -> Vec<SystemAppInfoDto> {
    let app_dirs = collect_linux_application_dirs();
    let direct = discover_apps_for_single_mime(mime_type, &app_dirs);
    if !direct.is_empty() {
        return direct;
    }
    let is_text_fallback_eligible = mime_type != "text/plain"
        && (mime_type.starts_with("text/")
            || mime_type == "application/json"
            || mime_type == "application/xml");
    if is_text_fallback_eligible {
        return discover_apps_for_single_mime("text/plain", &app_dirs);
    }
    direct
}

/// Resolves ordered `.desktop` applications associated with one exact `mime_type` key.
#[cfg(target_os = "linux")]
fn discover_apps_for_single_mime(mime_type: &str, app_dirs: &[PathBuf]) -> Vec<SystemAppInfoDto> {
    let mut default_ids = Vec::new();
    let mut candidate_ids = Vec::new();
    let mut removed_ids = BTreeSet::new();

    for config_file in collect_linux_mimeapps_files() {
        parse_mimeapps_file(
            &config_file,
            mime_type,
            &mut default_ids,
            &mut candidate_ids,
            &mut removed_ids,
        );
    }
    for dir in app_dirs {
        parse_mimeinfo_cache(&dir.join("mimeinfo.cache"), mime_type, &mut candidate_ids);
    }

    let primary_default = default_ids
        .iter()
        .find(|desktop_id| !removed_ids.contains(desktop_id.as_str()))
        .cloned();
    let mut ordered_ids = Vec::new();
    let mut seen_ids = BTreeSet::new();
    for desktop_id in default_ids.into_iter().chain(candidate_ids) {
        if removed_ids.contains(&desktop_id) || !seen_ids.insert(desktop_id.clone()) {
            continue;
        }
        ordered_ids.push(desktop_id);
        if ordered_ids.len() >= MAX_OPEN_WITH_APPS {
            break;
        }
    }

    let mut apps = Vec::with_capacity(ordered_ids.len());
    for desktop_id in ordered_ids {
        let Some(spec) = load_desktop_entry(app_dirs, &desktop_id) else {
            continue;
        };
        let is_default = primary_default.as_deref() == Some(spec.id.as_str());
        apps.push(SystemAppInfoDto {
            id: spec.id,
            is_default,
            name: spec.name,
        });
    }
    apps
}

/// Fallback empty app discovery on Windows (default open via `tauri-plugin-opener` remains supported).
#[cfg(not(target_os = "linux"))]
fn discover_apps_for_mime(_mime_type: &str) -> Vec<SystemAppInfoDto> {
    Vec::new()
}

/// Launches a validated `.desktop` application on Linux by tokenizing `Exec=` without invoking a shell.
#[cfg(target_os = "linux")]
fn launch_explicit_app(path: &Path, desktop_id: &str) -> Result<(), IpcError> {
    if !is_safe_desktop_id(desktop_id) {
        return Err(IpcError::SystemFsInvalidPath);
    }
    let app_dirs = collect_linux_application_dirs();
    let spec = load_desktop_entry(&app_dirs, desktop_id).ok_or(IpcError::SystemFsNotFound)?;
    let tokens = tokenize_desktop_exec(&spec.exec);
    let (program, raw_args) = tokens.split_first().ok_or(IpcError::OsLaunchFailed)?;
    let expanded_args = expand_desktop_exec_args(raw_args, path);
    spawn_detached(program, &expanded_args, path.parent())
}

/// Rejects explicit app ID launch on non-Linux targets (pass `null` for OS default handler).
#[cfg(not(target_os = "linux"))]
fn launch_explicit_app(_path: &Path, _app_id: &str) -> Result<(), IpcError> {
    Err(IpcError::SystemFsUnsupported)
}

/// Spawns a Linux terminal emulator using `$TERMINAL`, `xdg-terminal-exec`, or known desktop terminals.
#[cfg(target_os = "linux")]
fn spawn_platform_terminal(directory: &Path) -> Result<(), IpcError> {
    if let Ok(env_terminal) = env::var("TERMINAL") {
        let trimmed = env_terminal.trim();
        if !trimmed.is_empty() && !trimmed.chars().any(is_forbidden_control_or_bidi) {
            let tokens = tokenize_desktop_exec(trimmed);
            if let Some((program, args)) = tokens.split_first() {
                if spawn_detached(program, args, Some(directory)).is_ok() {
                    return Ok(());
                }
            }
        }
    }

    let candidates = [
        "xdg-terminal-exec",
        "ghostty",
        "alacritty",
        "kitty",
        "foot",
        "wezterm",
        "gnome-terminal",
        "konsole",
        "xfce4-terminal",
        "xterm",
    ];
    for candidate in candidates {
        if spawn_detached(candidate, &[], Some(directory)).is_ok() {
            return Ok(());
        }
    }
    Err(IpcError::OsLaunchFailed)
}

/// Spawns a Windows terminal emulator (`wt.exe`, `pwsh.exe`, `powershell.exe`, or `cmd.exe`).
#[cfg(target_os = "windows")]
fn spawn_platform_terminal(directory: &Path) -> Result<(), IpcError> {
    let dir_text = directory.to_string_lossy().into_owned();
    if spawn_detached("wt.exe", &["-d".to_owned(), dir_text], Some(directory)).is_ok() {
        return Ok(());
    }
    for candidate in ["pwsh.exe", "powershell.exe", "cmd.exe"] {
        if spawn_detached(candidate, &[], Some(directory)).is_ok() {
            return Ok(());
        }
    }
    Err(IpcError::OsLaunchFailed)
}

/// Fallback terminal launch stub for other desktop targets.
#[cfg(not(any(target_os = "linux", target_os = "windows")))]
fn spawn_platform_terminal(_directory: &Path) -> Result<(), IpcError> {
    Err(IpcError::SystemFsUnsupported)
}

/// Spawns a detached OS process directly via `Command` (never via a shell) with null stdio handles.
fn spawn_detached(
    program: &str,
    args: &[String],
    working_directory: Option<&Path>,
) -> Result<(), IpcError> {
    let mut command = Command::new(program);
    command
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if let Some(directory) = working_directory {
        if directory.is_dir() {
            command.current_dir(directory);
        }
    }
    let _child = command.spawn().map_err(|_| IpcError::OsLaunchFailed)?;
    Ok(())
}

/// Returns ordered Linux XDG `applications/` search directories.
#[cfg(target_os = "linux")]
fn collect_linux_application_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(data_home) = env::var_os("XDG_DATA_HOME").map(PathBuf::from) {
        dirs.push(data_home.join("applications"));
    } else if let Some(home) = env::var_os("HOME").map(PathBuf::from) {
        dirs.push(home.join(".local").join("share").join("applications"));
    }
    let data_dirs =
        env::var("XDG_DATA_DIRS").unwrap_or_else(|_| "/usr/local/share:/usr/share".to_owned());
    for entry in data_dirs.split(':') {
        let trimmed = entry.trim();
        if !trimmed.is_empty() {
            dirs.push(PathBuf::from(trimmed).join("applications"));
        }
    }
    dirs
}

/// Returns ordered Linux XDG `mimeapps.list` paths per freedesktop MIME Applications Associations spec.
#[cfg(target_os = "linux")]
fn collect_linux_mimeapps_files() -> Vec<PathBuf> {
    let mut files = Vec::new();
    if let Some(config_home) = env::var_os("XDG_CONFIG_HOME").map(PathBuf::from) {
        files.push(config_home.join("mimeapps.list"));
    } else if let Some(home) = env::var_os("HOME").map(PathBuf::from) {
        files.push(home.join(".config").join("mimeapps.list"));
        files.push(
            home.join(".local")
                .join("share")
                .join("applications")
                .join("mimeapps.list"),
        );
    }
    files.push(PathBuf::from("/usr/local/share/applications/mimeapps.list"));
    files.push(PathBuf::from("/usr/share/applications/mimeapps.list"));
    files
}

/// Expands freedesktop `%f`/`%F`/`%u`/`%U` field codes into concrete argument strings.
#[cfg(target_os = "linux")]
pub(super) fn expand_desktop_exec_args(raw_args: &[String], file_path: &Path) -> Vec<String> {
    let path_str = file_path.to_string_lossy().into_owned();
    let mut expanded = Vec::with_capacity(raw_args.len() + 1);
    let mut substituted = false;

    for token in raw_args {
        match token.as_str() {
            "%f" | "%F" => {
                expanded.push(path_str.clone());
                substituted = true;
            }
            "%u" | "%U" => {
                expanded.push(format!("file://{path_str}"));
                substituted = true;
            }
            "%i" | "%c" | "%k" | "%d" | "%D" | "%n" | "%N" | "%v" | "%m" => {}
            _ => expanded.push(token.clone()),
        }
    }
    if !substituted {
        expanded.push(path_str);
    }
    expanded
}

/// Validates a freedesktop `.desktop` identifier rejecting slashes, traversal, and control chars.
#[cfg(target_os = "linux")]
fn is_safe_desktop_id(desktop_id: &str) -> bool {
    !desktop_id.is_empty()
        && desktop_id.len() <= 200
        && desktop_id.ends_with(".desktop")
        && !desktop_id.contains('/')
        && !desktop_id.contains('\\')
        && !desktop_id.contains("..")
        && !desktop_id.contains('\0')
        && !desktop_id.chars().any(is_forbidden_control_or_bidi)
}

/// Loads and parses the `[Desktop Entry]` section of `desktop_id` from XDG `applications/` dirs.
#[cfg(target_os = "linux")]
fn load_desktop_entry(app_dirs: &[PathBuf], desktop_id: &str) -> Option<DesktopEntrySpec> {
    if !is_safe_desktop_id(desktop_id) {
        return None;
    }
    for dir in app_dirs {
        let candidate = dir.join(desktop_id);
        let Ok(bytes) = fs::read(&candidate) else {
            continue;
        };
        if bytes.len() > MAX_DESKTOP_FILE_BYTES {
            continue;
        }
        let Ok(content) = String::from_utf8(bytes) else {
            continue;
        };
        return parse_desktop_entry_content(desktop_id, &content);
    }
    None
}

/// Parses `[Desktop Entry]` keys (`Name`, `Exec`, `Hidden`, `NoDisplay`) from `.desktop` file text.
#[cfg(target_os = "linux")]
fn parse_desktop_entry_content(desktop_id: &str, content: &str) -> Option<DesktopEntrySpec> {
    let mut in_main_section = false;
    let mut name: Option<String> = None;
    let mut exec: Option<String> = None;

    for raw_line in content.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if line.starts_with('[') && line.ends_with(']') {
            in_main_section = line == "[Desktop Entry]";
            continue;
        }
        if !in_main_section {
            continue;
        }
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        match key.trim() {
            "Hidden" | "NoDisplay" if value.trim().eq_ignore_ascii_case("true") => return None,
            "Name" if name.is_none() => name = Some(value.trim().to_owned()),
            "Exec" if exec.is_none() => exec = Some(value.trim().to_owned()),
            _ => {}
        }
    }

    let resolved_name = name.filter(|text| !text.is_empty())?;
    let resolved_exec = exec.filter(|text| !text.is_empty())?;
    Some(DesktopEntrySpec {
        exec: resolved_exec,
        id: desktop_id.to_owned(),
        name: resolved_name,
    })
}

/// Reads default, added, and removed `.desktop` IDs for `mime_type` from a `mimeapps.list` file.
#[cfg(target_os = "linux")]
fn parse_mimeapps_file(
    file_path: &Path,
    mime_type: &str,
    defaults: &mut Vec<String>,
    candidates: &mut Vec<String>,
    removed: &mut BTreeSet<String>,
) {
    let Ok(bytes) = fs::read(file_path) else {
        return;
    };
    if bytes.len() > MAX_DESKTOP_FILE_BYTES {
        return;
    }
    let Ok(content) = String::from_utf8(bytes) else {
        return;
    };
    let mut section = "";
    for raw_line in content.lines() {
        let line = raw_line.trim();
        if line.starts_with('[') && line.ends_with(']') {
            section = line;
            continue;
        }
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        if key.trim() != mime_type {
            continue;
        }
        collect_semicolon_desktop_ids(value, section, defaults, candidates, removed);
    }
}

/// Appends semicolon-separated `.desktop` IDs into the target collection for `section`.
#[cfg(target_os = "linux")]
fn collect_semicolon_desktop_ids(
    value: &str,
    section: &str,
    defaults: &mut Vec<String>,
    candidates: &mut Vec<String>,
    removed: &mut BTreeSet<String>,
) {
    for raw_id in value.split(';') {
        let id = raw_id.trim();
        if !is_safe_desktop_id(id) {
            continue;
        }
        match section {
            "[Default Applications]" => defaults.push(id.to_owned()),
            "[Added Associations]" => candidates.push(id.to_owned()),
            "[Removed Associations]" => {
                removed.insert(id.to_owned());
            }
            _ => {}
        }
    }
}

/// Reads associated `.desktop` IDs for `mime_type` from a freedesktop `mimeinfo.cache` file.
#[cfg(target_os = "linux")]
fn parse_mimeinfo_cache(file_path: &Path, mime_type: &str, candidates: &mut Vec<String>) {
    let Ok(bytes) = fs::read(file_path) else {
        return;
    };
    if bytes.len() > MAX_DESKTOP_FILE_BYTES {
        return;
    }
    let Ok(content) = String::from_utf8(bytes) else {
        return;
    };
    for raw_line in content.lines() {
        let Some((key, value)) = raw_line.trim().split_once('=') else {
            continue;
        };
        if key.trim() != mime_type {
            continue;
        }
        for raw_id in value.split(';') {
            let id = raw_id.trim();
            if is_safe_desktop_id(id) {
                candidates.push(id.to_owned());
            }
        }
    }
}

/// Tokenizes a freedesktop `Exec=` command string respecting quotes and backslash escapes.
#[cfg(target_os = "linux")]
pub(super) fn tokenize_desktop_exec(exec_line: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut current = String::new();
    let mut active_quote: Option<char> = None;
    let mut escaped = false;

    for character in exec_line.chars() {
        if escaped {
            current.push(character);
            escaped = false;
            continue;
        }
        if character == '\\' && active_quote != Some('\'') {
            escaped = true;
            continue;
        }
        if let Some(quote) = active_quote {
            if character == quote {
                active_quote = None;
            } else {
                current.push(character);
            }
            continue;
        }
        if character == '"' || character == '\'' {
            active_quote = Some(character);
        } else if character.is_ascii_whitespace() {
            if !current.is_empty() {
                tokens.push(std::mem::take(&mut current));
            }
        } else {
            current.push(character);
        }
    }
    if !current.is_empty() {
        tokens.push(current);
    }
    tokens
}
