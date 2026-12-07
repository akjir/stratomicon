// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Desktop OS application discovery, safe non-shell app launch, and terminal emulator launch
//! (`os:launch`).

#[cfg(target_os = "linux")]
use std::collections::BTreeSet;
#[cfg(target_os = "linux")]
use std::env;
use std::path::Path;
#[cfg(target_os = "linux")]
use std::path::PathBuf;
use std::process::{Command, Stdio};
#[cfg(unix)]
use std::thread;

#[cfg(target_os = "linux")]
use stratomicon_library::is_forbidden_control_or_bidi;
use stratomicon_library::{mime_type_for_path, split_file_name_stem_extension};
use tauri::AppHandle;
use tauri_plugin_opener::OpenerExt;

use crate::dto::SystemAppInfoDto;
use crate::error::IpcError;

#[cfg(target_os = "linux")]
use super::shared::read_regular_file_bounded;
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
struct DesktopEntrySpecification {
    exec_command: String,
    id: String,
    name: String,
}

/// Mutable state advancing through a freedesktop `Exec=` command string.
#[cfg(target_os = "linux")]
struct ExecTokenizerState {
    active_quote: Option<char>,
    current: String,
    escaped: bool,
    tokens: Vec<String>,
}

/// Expands freedesktop `%f`/`%F`/`%u`/`%U` field codes into concrete argument strings.
#[cfg(target_os = "linux")]
pub(super) fn expand_desktop_exec_args(raw_arguments: &[String], file_path: &Path) -> Vec<String> {
    let path_text = file_path.to_string_lossy().into_owned();
    let mut expanded = Vec::with_capacity(raw_arguments.len() + 1);
    let mut substituted = false;

    for token in raw_arguments {
        match token.as_str() {
            "%f" | "%F" => {
                expanded.push(path_text.clone());
                substituted = true;
            }
            "%u" | "%U" => {
                expanded.push(format!("file://{}", encode_file_url_path(&path_text)));
                substituted = true;
            }
            "%i" | "%c" | "%k" | "%d" | "%D" | "%n" | "%N" | "%v" | "%m" => {}
            _ => expanded.push(token.clone()),
        }
    }
    if !substituted {
        expanded.push(path_text);
    }
    expanded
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
    for &(known_extension, mime) in DESKTOP_MIME_TABLE {
        if extension.eq_ignore_ascii_case(known_extension) {
            return mime;
        }
    }
    essence
}

/// Tokenizes a freedesktop `Exec=` command string respecting quotes and backslash escapes.
#[cfg(target_os = "linux")]
pub(super) fn tokenize_desktop_exec(exec_line: &str) -> Vec<String> {
    let mut state = ExecTokenizerState {
        active_quote: None,
        current: String::new(),
        escaped: false,
        tokens: Vec::new(),
    };
    for character in exec_line.chars() {
        step_exec_tokenizer(&mut state, character);
    }
    if !state.current.is_empty() {
        state.tokens.push(state.current);
    }
    state.tokens
}

/// Appends safe semicolon-separated `.desktop` identifiers into `candidates`.
#[cfg(target_os = "linux")]
fn append_semicolon_desktop_ids(value: &str, candidates: &mut Vec<String>) {
    for raw_id in value.split(';') {
        let id = raw_id.trim();
        if is_safe_desktop_id(id) {
            candidates.push(id.to_owned());
        }
    }
}

/// Returns ordered Linux XDG `applications/` search directories.
#[cfg(target_os = "linux")]
fn collect_linux_application_directories() -> Vec<PathBuf> {
    let mut directories = Vec::new();
    if let Some(data_home) = env::var_os("XDG_DATA_HOME").map(PathBuf::from) {
        directories.push(data_home.join("applications"));
    } else if let Some(home) = env::var_os("HOME").map(PathBuf::from) {
        directories.push(home.join(".local").join("share").join("applications"));
    }
    let data_directories =
        env::var("XDG_DATA_DIRS").unwrap_or_else(|_| "/usr/local/share:/usr/share".to_owned());
    for entry in data_directories.split(':') {
        let trimmed = entry.trim();
        if !trimmed.is_empty() {
            directories.push(PathBuf::from(trimmed).join("applications"));
        }
    }
    directories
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

/// Discovers Linux `.desktop` applications associated with `mime_type` via XDG `mimeapps.list` and `mimeinfo.cache`.
#[cfg(target_os = "linux")]
fn discover_apps_for_mime(mime_type: &str) -> Vec<SystemAppInfoDto> {
    let application_directories = collect_linux_application_directories();
    let direct = discover_apps_for_single_mime(mime_type, &application_directories);
    if !direct.is_empty() {
        return direct;
    }
    let is_text_fallback_eligible = mime_type != "text/plain"
        && (mime_type.starts_with("text/")
            || mime_type == "application/json"
            || mime_type == "application/xml");
    if is_text_fallback_eligible {
        return discover_apps_for_single_mime("text/plain", &application_directories);
    }
    direct
}

/// Fallback empty app discovery on Windows (default open via `tauri-plugin-opener` remains supported).
#[cfg(not(target_os = "linux"))]
fn discover_apps_for_mime(_mime_type: &str) -> Vec<SystemAppInfoDto> {
    Vec::new()
}

/// Resolves ordered `.desktop` applications associated with one exact `mime_type` key.
#[cfg(target_os = "linux")]
fn discover_apps_for_single_mime(
    mime_type: &str,
    application_directories: &[PathBuf],
) -> Vec<SystemAppInfoDto> {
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
    for directory in application_directories {
        parse_mimeinfo_cache(
            &directory.join("mimeinfo.cache"),
            mime_type,
            &mut candidate_ids,
        );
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
        let Some(desktop_entry) = load_desktop_entry(application_directories, &desktop_id) else {
            continue;
        };
        let is_default = primary_default.as_deref() == Some(desktop_entry.id.as_str());
        apps.push(SystemAppInfoDto {
            id: desktop_entry.id,
            is_default,
            name: desktop_entry.name,
        });
    }
    apps
}

/// Percent-encodes URL-significant characters (`%`, space, `#`, `?`) in a local path for `file://` URLs.
#[cfg(target_os = "linux")]
fn encode_file_url_path(path_text: &str) -> String {
    let mut encoded = String::with_capacity(path_text.len());
    for character in path_text.chars() {
        match character {
            '%' => encoded.push_str("%25"),
            ' ' => encoded.push_str("%20"),
            '#' => encoded.push_str("%23"),
            '?' => encoded.push_str("%3F"),
            other => encoded.push(other),
        }
    }
    encoded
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

/// Launches a validated `.desktop` application on Linux by tokenizing `Exec=` without invoking a shell.
#[cfg(target_os = "linux")]
fn launch_explicit_app(path: &Path, desktop_id: &str) -> Result<(), IpcError> {
    if !is_safe_desktop_id(desktop_id) {
        return Err(IpcError::SystemFsInvalidPath);
    }
    let application_directories = collect_linux_application_directories();
    let desktop_entry = load_desktop_entry(&application_directories, desktop_id)
        .ok_or(IpcError::SystemFsNotFound)?;
    let tokens = tokenize_desktop_exec(&desktop_entry.exec_command);
    let (program, raw_arguments) = tokens.split_first().ok_or(IpcError::OsLaunchFailed)?;
    let expanded_arguments = expand_desktop_exec_args(raw_arguments, path);
    spawn_detached(program, &expanded_arguments, path.parent())
}

/// Rejects explicit app ID launch on non-Linux targets (pass `null` for OS default handler).
#[cfg(not(target_os = "linux"))]
fn launch_explicit_app(_path: &Path, _app_id: &str) -> Result<(), IpcError> {
    Err(IpcError::SystemFsUnsupported)
}

/// Loads and parses the `[Desktop Entry]` section of `desktop_id` from XDG `applications/` directories.
#[cfg(target_os = "linux")]
fn load_desktop_entry(
    application_directories: &[PathBuf],
    desktop_id: &str,
) -> Option<DesktopEntrySpecification> {
    if !is_safe_desktop_id(desktop_id) {
        return None;
    }
    for directory in application_directories {
        let candidate = directory.join(desktop_id);
        let Some(bytes) = read_regular_file_bounded(&candidate, MAX_DESKTOP_FILE_BYTES) else {
            continue;
        };
        let Ok(content) = String::from_utf8(bytes) else {
            continue;
        };
        return parse_desktop_entry_content(desktop_id, &content);
    }
    None
}

/// Parses `[Desktop Entry]` keys (`Name`, `Exec`, `Hidden`, `NoDisplay`) from `.desktop` file text.
#[cfg(target_os = "linux")]
fn parse_desktop_entry_content(
    desktop_id: &str,
    content: &str,
) -> Option<DesktopEntrySpecification> {
    let mut in_main_section = false;
    let mut name: Option<String> = None;
    let mut exec_command: Option<String> = None;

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
            "Exec" if exec_command.is_none() => exec_command = Some(value.trim().to_owned()),
            _ => {}
        }
    }

    let resolved_name = name.filter(|text| !text.is_empty())?;
    let resolved_exec = exec_command.filter(|text| !text.is_empty())?;
    Some(DesktopEntrySpecification {
        exec_command: resolved_exec,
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
    let Some(bytes) = read_regular_file_bounded(file_path, MAX_DESKTOP_FILE_BYTES) else {
        return;
    };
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

/// Reads associated `.desktop` IDs for `mime_type` from a freedesktop `mimeinfo.cache` file.
#[cfg(target_os = "linux")]
fn parse_mimeinfo_cache(file_path: &Path, mime_type: &str, candidates: &mut Vec<String>) {
    let Some(bytes) = read_regular_file_bounded(file_path, MAX_DESKTOP_FILE_BYTES) else {
        return;
    };
    let Ok(content) = String::from_utf8(bytes) else {
        return;
    };
    for raw_line in content.lines() {
        let Some((key, value)) = raw_line.trim().split_once('=') else {
            continue;
        };
        if key.trim() == mime_type {
            append_semicolon_desktop_ids(value, candidates);
        }
    }
}

/// Spawns a detached OS process directly via `Command` (never via a shell) and reaps it cleanly on Unix.
fn spawn_detached(
    program: &str,
    arguments: &[String],
    working_directory: Option<&Path>,
) -> Result<(), IpcError> {
    let mut command = Command::new(program);
    command
        .args(arguments)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if let Some(directory) = working_directory {
        if directory.is_dir() {
            command.current_dir(directory);
        }
    }
    let mut child = command.spawn().map_err(|_| IpcError::OsLaunchFailed)?;
    #[cfg(unix)]
    let _ = thread::Builder::new()
        .name("stratomicon-child-reaper".to_owned())
        .spawn(move || {
            let _ = child.wait();
        });
    #[cfg(not(unix))]
    let _ = &mut child;
    Ok(())
}

/// Spawns a Linux terminal emulator using `$TERMINAL`, `xdg-terminal-exec`, or known desktop terminals.
#[cfg(target_os = "linux")]
fn spawn_platform_terminal(directory: &Path) -> Result<(), IpcError> {
    if try_spawn_env_terminal(directory) {
        return Ok(());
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
    let directory_text = directory.to_string_lossy().into_owned();
    if spawn_detached(
        "wt.exe",
        &["-d".to_owned(), directory_text],
        Some(directory),
    )
    .is_ok()
    {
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

/// Advances [`ExecTokenizerState`] by one character from a freedesktop `Exec=` line.
#[cfg(target_os = "linux")]
fn step_exec_tokenizer(state: &mut ExecTokenizerState, character: char) {
    if state.escaped {
        state.current.push(character);
        state.escaped = false;
        return;
    }
    if character == '\\' && state.active_quote != Some('\'') {
        state.escaped = true;
        return;
    }
    if let Some(quote) = state.active_quote {
        if character == quote {
            state.active_quote = None;
        } else {
            state.current.push(character);
        }
        return;
    }
    if character == '"' || character == '\'' {
        state.active_quote = Some(character);
    } else if character.is_ascii_whitespace() {
        if !state.current.is_empty() {
            state.tokens.push(std::mem::take(&mut state.current));
        }
    } else {
        state.current.push(character);
    }
}

/// Attempts to spawn the user's configured `$TERMINAL` command inside `directory`.
#[cfg(target_os = "linux")]
fn try_spawn_env_terminal(directory: &Path) -> bool {
    let Ok(env_terminal) = env::var("TERMINAL") else {
        return false;
    };
    let trimmed = env_terminal.trim();
    if trimmed.is_empty() || trimmed.chars().any(is_forbidden_control_or_bidi) {
        return false;
    }
    let tokens = tokenize_desktop_exec(trimmed);
    let Some((program, arguments)) = tokens.split_first() else {
        return false;
    };
    spawn_detached(program, arguments, Some(directory)).is_ok()
}
