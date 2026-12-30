// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Linux freedesktop `.desktop`, `mimeapps.list`, and `mimeinfo.cache` discovery and
//! shell-free `Exec=` command tokenization (`os:launch`).

use std::collections::BTreeSet;
use std::env;
use std::ffi::OsStr;
use std::fs::{self, OpenOptions};
use std::io::{ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::process;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

use stratomicon_library::is_forbidden_control_or_bidi;

use crate::error::IpcError;

use super::dto::{SystemAppInfoDto, SystemDefaultAppDto};
use super::shared::{
    generate_temp_entropy_token, map_io_error, open_verified_regular_file,
    read_bounded_follow_symlinks, MapSystemFsIo,
};

/// Maximum bytes read from a `.desktop` or MIME cache file (2 MiB).
const MAX_DESKTOP_FILE_BYTES: usize = 2 * 1024 * 1024;

/// Maximum UTF-8 byte length permitted for a bare `type/subtype` MIME essence.
const MAX_MIME_TYPE_BYTES: usize = 128;

/// Maximum candidate applications returned by `listOpenWithApps`.
const MAX_OPEN_WITH_APPS: usize = 32;

/// Monotonic sequence counter for unpredictable sibling temporary filenames during `mimeapps.list` updates.
static MIMEAPPS_TEMP_COUNTER: AtomicU64 = AtomicU64::new(1);

/// Process-wide lock serializing read-modify-write updates to user XDG `mimeapps.list`.
static MIMEAPPS_WRITE_LOCK: Mutex<()> = Mutex::new(());

/// Parsed metadata for one Linux freedesktop `.desktop` application entry.
struct DesktopEntrySpecification {
    exec_command: String,
    id: String,
    name: String,
}

/// Mutable state advancing through a freedesktop `Exec=` command string.
struct ExecTokenizerState {
    active_quote: Option<char>,
    current: String,
    escaped: bool,
    token_started: bool,
    tokens: Vec<String>,
}

/// Discovers Linux `.desktop` applications associated with `mime_type` via XDG `mimeapps.list` and `mimeinfo.cache`.
pub(super) fn discover_apps_for_mime(mime_type: &str) -> Vec<SystemAppInfoDto> {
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

/// Expands freedesktop `%f`/`%F`/`%u`/`%U`/`%c` field codes and unescapes `%%` into concrete arguments.
pub(super) fn expand_desktop_exec_args(
    raw_arguments: &[String],
    file_path: &Path,
    app_name: &str,
) -> Vec<String> {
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
            "%c" => expanded.push(app_name.to_owned()),
            "%i" | "%k" | "%d" | "%D" | "%n" | "%N" | "%v" | "%m" => {}
            _ => expanded.push(unescape_desktop_percent(token)),
        }
    }
    if !substituted {
        expanded.push(path_text);
    }
    expanded
}

/// Resolves the `(program, expanded_arguments)` command tuple for a validated `.desktop` ID.
///
/// # Errors
///
/// Returns [`IpcError::SystemFsInvalidPath`] for unsafe IDs, [`IpcError::SystemFsNotFound`] when
/// no matching `.desktop` file exists, or [`IpcError::OsLaunchFailed`] for empty `Exec=` lines.
pub(super) fn resolve_explicit_app_command(
    path: &Path,
    desktop_id: &str,
) -> Result<(String, Vec<String>), IpcError> {
    if !is_safe_desktop_id(desktop_id) {
        return Err(IpcError::SystemFsInvalidPath);
    }
    let application_directories = collect_linux_application_directories();
    let desktop_entry = load_desktop_entry(&application_directories, desktop_id)
        .ok_or(IpcError::SystemFsNotFound)?;
    let tokens = tokenize_desktop_exec(&desktop_entry.exec_command);
    let (program, raw_arguments) = tokens.split_first().ok_or(IpcError::OsLaunchFailed)?;
    if program.is_empty() {
        return Err(IpcError::OsLaunchFailed);
    }
    let expanded_arguments = expand_desktop_exec_args(raw_arguments, path, &desktop_entry.name);
    Ok((program.clone(), expanded_arguments))
}

/// Resolves ordered Linux XDG `applications/` directories, ignoring empty or relative XDG/HOME
/// paths and falling back to XDG Base Directory Specification defaults.
pub(super) fn resolve_linux_application_directories(
    xdg_data_home: Option<&Path>,
    home: Option<&Path>,
    xdg_data_dirs: Option<&OsStr>,
) -> Vec<PathBuf> {
    let mut directories = Vec::new();
    if let Some(data_home) = xdg_data_home.filter(|path| path.is_absolute()) {
        directories.push(data_home.join("applications"));
    } else if let Some(home_dir) = home.filter(|path| path.is_absolute()) {
        directories.push(home_dir.join(".local").join("share").join("applications"));
    }

    let mut added_system_directory = false;
    if let Some(raw_data_dirs) = xdg_data_dirs {
        for candidate in env::split_paths(raw_data_dirs) {
            if candidate.is_absolute() {
                directories.push(candidate.join("applications"));
                added_system_directory = true;
            }
        }
    }
    if !added_system_directory {
        directories.push(PathBuf::from("/usr/local/share/applications"));
        directories.push(PathBuf::from("/usr/share/applications"));
    }
    directories
}

/// Resolves ordered Linux XDG `mimeapps.list` paths per freedesktop MIME Applications Associations
/// spec, ignoring empty or relative XDG/HOME paths and always including user data-dir `mimeapps.list`.
pub(super) fn resolve_linux_mimeapps_files(
    xdg_config_home: Option<&Path>,
    xdg_data_home: Option<&Path>,
    home: Option<&Path>,
) -> Vec<PathBuf> {
    let mut files = Vec::with_capacity(4);
    if let Some(config_home) = xdg_config_home.filter(|path| path.is_absolute()) {
        files.push(config_home.join("mimeapps.list"));
    } else if let Some(home_dir) = home.filter(|path| path.is_absolute()) {
        files.push(home_dir.join(".config").join("mimeapps.list"));
    }

    if let Some(data_home) = xdg_data_home.filter(|path| path.is_absolute()) {
        files.push(data_home.join("applications").join("mimeapps.list"));
    } else if let Some(home_dir) = home.filter(|path| path.is_absolute()) {
        files.push(
            home_dir
                .join(".local")
                .join("share")
                .join("applications")
                .join("mimeapps.list"),
        );
    }

    files.push(PathBuf::from("/usr/local/share/applications/mimeapps.list"));
    files.push(PathBuf::from("/usr/share/applications/mimeapps.list"));
    files
}

/// Resolves the primary user-writable Linux XDG `mimeapps.list` path (`$XDG_CONFIG_HOME/mimeapps.list`
/// or `$HOME/.config/mimeapps.list`), ignoring empty or relative environment paths.
pub(super) fn resolve_user_mimeapps_write_path(
    xdg_config_home: Option<&Path>,
    home: Option<&Path>,
) -> Option<PathBuf> {
    if let Some(config_home) = xdg_config_home.filter(|path| path.is_absolute()) {
        return Some(config_home.join("mimeapps.list"));
    }
    home.filter(|path| path.is_absolute())
        .map(|home_dir| home_dir.join(".config").join("mimeapps.list"))
}

/// Persists `desktop_id` as the user's default Linux application for `mime_type` in XDG `mimeapps.list`.
///
/// # Errors
///
/// Returns [`IpcError::SystemFsInvalidPath`] for invalid IDs/MIME strings, [`IpcError::SystemFsNotFound`]
/// when no installed visible `.desktop` entry matches `desktop_id`, or [`IpcError::SystemFsOperationFailed`]
/// if `mimeapps.list` is a symlink, exceeds bounds, or fails to write atomically.
pub(super) fn set_default_app_for_mime(
    mime_type: &str,
    desktop_id: &str,
) -> Result<SystemDefaultAppDto, IpcError> {
    let config_home = env::var_os("XDG_CONFIG_HOME").map(PathBuf::from);
    let home = env::var_os("HOME").map(PathBuf::from);
    let mimeapps_path = resolve_user_mimeapps_write_path(config_home.as_deref(), home.as_deref())
        .ok_or(IpcError::SystemFsOperationFailed)?;
    let application_directories = collect_linux_application_directories();
    set_default_app_for_mime_at(
        mime_type,
        desktop_id,
        &mimeapps_path,
        &application_directories,
    )
}

/// Tokenizes a freedesktop `Exec=` command string respecting quotes, empty quoted args, and escapes.
pub(super) fn tokenize_desktop_exec(exec_line: &str) -> Vec<String> {
    let mut state = ExecTokenizerState {
        active_quote: None,
        current: String::new(),
        escaped: false,
        token_started: false,
        tokens: Vec::new(),
    };
    for character in exec_line.chars() {
        step_exec_tokenizer(&mut state, character);
    }
    if state.token_started {
        state.tokens.push(state.current);
    }
    state.tokens
}

/// Updates freedesktop `mimeapps.list` text so `desktop_id` is the default for `mime_type` under
/// `[Default Applications]` and cleared from `[Removed Associations]` while preserving all other entries.
pub(super) fn update_mimeapps_content(existing: &str, mime_type: &str, desktop_id: &str) -> String {
    let mut output_lines: Vec<String> = Vec::new();
    let mut current_section = String::new();
    let mut pending_default_line = Some(format!("{mime_type}={desktop_id};"));

    for raw_line in existing.lines() {
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        let trimmed = line.trim();
        if trimmed.starts_with('[') && trimmed.ends_with(']') {
            if current_section == "[Default Applications]" {
                if let Some(default_line) = pending_default_line.take() {
                    insert_before_trailing_blanks(&mut output_lines, default_line);
                }
            }
            current_section.clear();
            current_section.push_str(trimmed);
            output_lines.push(line.to_owned());
            continue;
        }

        if current_section == "[Default Applications]" {
            if let Some((key, _)) = line.split_once('=') {
                if key.trim() == mime_type {
                    if let Some(default_line) = pending_default_line.take() {
                        output_lines.push(default_line);
                    }
                    continue;
                }
            }
        } else if current_section == "[Removed Associations]" {
            if let Some((key, value)) = line.split_once('=') {
                if key.trim() == mime_type {
                    let remaining: Vec<&str> = value
                        .split(';')
                        .map(str::trim)
                        .filter(|entry| !entry.is_empty() && *entry != desktop_id)
                        .collect();
                    if !remaining.is_empty() {
                        output_lines.push(format!("{mime_type}={};", remaining.join(";")));
                    }
                    continue;
                }
            }
        }

        output_lines.push(line.to_owned());
    }

    if current_section == "[Default Applications]" {
        if let Some(default_line) = pending_default_line.take() {
            insert_before_trailing_blanks(&mut output_lines, default_line);
        }
    }

    if let Some(default_line) = pending_default_line {
        if !output_lines.is_empty() && !output_lines.last().is_some_and(String::is_empty) {
            output_lines.push(String::new());
        }
        output_lines.push("[Default Applications]".to_owned());
        output_lines.push(default_line);
    }

    let mut rendered = output_lines.join("\n");
    rendered.push('\n');
    rendered
}

/// Loads unique `.desktop` entries up to [`MAX_OPEN_WITH_APPS`], marking the first
/// loaded default entry when `mark_first_as_default` is true.
fn append_loaded_desktop_apps(
    desktop_ids: &[String],
    application_directories: &[PathBuf],
    mark_first_as_default: bool,
    seen_ids: &mut BTreeSet<String>,
    apps: &mut Vec<SystemAppInfoDto>,
) {
    let mut default_assigned = !mark_first_as_default;
    for desktop_id in desktop_ids {
        if apps.len() >= MAX_OPEN_WITH_APPS {
            break;
        }
        if !seen_ids.insert(desktop_id.clone()) {
            continue;
        }
        let Some(desktop_entry) = load_desktop_entry(application_directories, desktop_id) else {
            continue;
        };
        let is_default = !default_assigned;
        default_assigned = true;
        apps.push(SystemAppInfoDto {
            id: desktop_entry.id,
            is_default,
            name: desktop_entry.name,
        });
    }
}

/// Appends safe, non-removed semicolon-separated `.desktop` identifiers into `candidates`.
fn append_semicolon_desktop_ids(
    value: &str,
    removed_ids: &BTreeSet<String>,
    candidates: &mut Vec<String>,
) {
    for raw_id in value.split(';') {
        let id = raw_id.trim();
        if is_safe_desktop_id(id) && !removed_ids.contains(id) {
            candidates.push(id.to_owned());
        }
    }
}

/// Returns ordered Linux XDG `applications/` search directories from process environment variables.
fn collect_linux_application_directories() -> Vec<PathBuf> {
    let data_home = env::var_os("XDG_DATA_HOME").map(PathBuf::from);
    let home = env::var_os("HOME").map(PathBuf::from);
    let data_dirs = env::var_os("XDG_DATA_DIRS");
    resolve_linux_application_directories(
        data_home.as_deref(),
        home.as_deref(),
        data_dirs.as_deref(),
    )
}

/// Returns ordered Linux XDG `mimeapps.list` paths from process environment variables.
fn collect_linux_mimeapps_files() -> Vec<PathBuf> {
    let config_home = env::var_os("XDG_CONFIG_HOME").map(PathBuf::from);
    let data_home = env::var_os("XDG_DATA_HOME").map(PathBuf::from);
    let home = env::var_os("HOME").map(PathBuf::from);
    resolve_linux_mimeapps_files(
        config_home.as_deref(),
        data_home.as_deref(),
        home.as_deref(),
    )
}

/// Appends semicolon-separated `.desktop` IDs into the target collection for `section`.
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

/// Resolves ordered `.desktop` applications associated with one exact `mime_type` key.
fn discover_apps_for_single_mime(
    mime_type: &str,
    application_directories: &[PathBuf],
) -> Vec<SystemAppInfoDto> {
    let mimeapps_files = collect_linux_mimeapps_files();
    discover_apps_for_single_mime_with_files(mime_type, &mimeapps_files, application_directories)
}

/// Resolves ordered `.desktop` applications for `mime_type` using explicit `mimeapps.list` paths.
fn discover_apps_for_single_mime_with_files(
    mime_type: &str,
    mimeapps_files: &[PathBuf],
    application_directories: &[PathBuf],
) -> Vec<SystemAppInfoDto> {
    let mut default_ids = Vec::new();
    let mut candidate_ids = Vec::new();
    let mut removed_ids = BTreeSet::new();

    for config_file in mimeapps_files {
        parse_mimeapps_file(
            config_file,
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
            &removed_ids,
            &mut candidate_ids,
        );
    }

    let mut apps = Vec::new();
    let mut seen_ids = BTreeSet::new();
    append_loaded_desktop_apps(
        &default_ids,
        application_directories,
        true,
        &mut seen_ids,
        &mut apps,
    );
    append_loaded_desktop_apps(
        &candidate_ids,
        application_directories,
        false,
        &mut seen_ids,
        &mut apps,
    );
    apps
}

/// Percent-encodes bytes outside RFC 3986 path segment characters (`pchar` and `/`) as uppercase
/// `%XX` UTF-8 byte sequences for `file://` URLs.
fn encode_file_url_path(path_text: &str) -> String {
    let mut encoded = String::with_capacity(path_text.len());
    for &byte in path_text.as_bytes() {
        if is_rfc3986_file_url_path_byte(byte) {
            encoded.push(char::from(byte));
        } else {
            encoded.push('%');
            encoded.push(encode_upper_hex_nibble(byte >> 4));
            encoded.push(encode_upper_hex_nibble(byte & 0x0F));
        }
    }
    encoded
}

/// Formats a 4-bit nibble (`0..=15`) as an uppercase ASCII hexadecimal character.
fn encode_upper_hex_nibble(nibble: u8) -> char {
    if nibble < 10 {
        char::from(b'0' + nibble)
    } else {
        char::from(b'A' + (nibble - 10))
    }
}

/// Returns true when `byte` is valid unencoded in an RFC 3986 `file://` URL path (`pchar` or `/`).
const fn is_rfc3986_file_url_path_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric()
        || matches!(
            byte,
            b'-' | b'.'
                | b'_'
                | b'~'
                | b'!'
                | b'$'
                | b'&'
                | b'\''
                | b'('
                | b')'
                | b'*'
                | b'+'
                | b','
                | b';'
                | b'='
                | b':'
                | b'@'
                | b'/'
        )
}

/// Inserts `entry_line` directly before any trailing blank lines in `lines`.
fn insert_before_trailing_blanks(lines: &mut Vec<String>, entry_line: String) {
    let mut insert_at = lines.len();
    while insert_at > 0 && lines[insert_at - 1].trim().is_empty() {
        insert_at -= 1;
    }
    lines.insert(insert_at, entry_line);
}

/// Validates a freedesktop `.desktop` identifier rejecting slashes, traversal, and control chars.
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

/// Validates a bare `type/subtype` MIME essence suitable for an XDG `mimeapps.list` key.
fn is_safe_mime_type(mime_type: &str) -> bool {
    if mime_type.is_empty() || mime_type.len() > MAX_MIME_TYPE_BYTES || !mime_type.is_ascii() {
        return false;
    }
    let Some((top_level, subtype)) = mime_type.split_once('/') else {
        return false;
    };
    !top_level.is_empty()
        && !subtype.is_empty()
        && !subtype.contains('/')
        && top_level
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'+' | b'.'))
        && subtype
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'+' | b'.'))
}

/// Loads and parses the `[Desktop Entry]` section of `desktop_id` from XDG `applications/` directories.
fn load_desktop_entry(
    application_directories: &[PathBuf],
    desktop_id: &str,
) -> Option<DesktopEntrySpecification> {
    if !is_safe_desktop_id(desktop_id) {
        return None;
    }
    for directory in application_directories {
        let candidate = directory.join(desktop_id);
        let Some(bytes) = read_bounded_follow_symlinks(&candidate, MAX_DESKTOP_FILE_BYTES) else {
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

/// Reads default, added, and removed `.desktop` IDs for `mime_type` from one `mimeapps.list`
/// file in precedence order so lower-precedence removals never override higher-precedence entries.
fn parse_mimeapps_file(
    file_path: &Path,
    mime_type: &str,
    defaults: &mut Vec<String>,
    candidates: &mut Vec<String>,
    removed: &mut BTreeSet<String>,
) {
    let Some(bytes) = read_bounded_follow_symlinks(file_path, MAX_DESKTOP_FILE_BYTES) else {
        return;
    };
    let Ok(content) = String::from_utf8(bytes) else {
        return;
    };
    let mut section = "";
    let mut file_added = Vec::new();
    let mut file_removed = BTreeSet::new();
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
        collect_semicolon_desktop_ids(value, section, defaults, &mut file_added, &mut file_removed);
    }
    removed.extend(file_removed);
    for desktop_id in file_added {
        if !removed.contains(&desktop_id) {
            candidates.push(desktop_id);
        }
    }
}

/// Reads non-removed associated `.desktop` IDs for `mime_type` from a freedesktop `mimeinfo.cache`.
fn parse_mimeinfo_cache(
    file_path: &Path,
    mime_type: &str,
    removed: &BTreeSet<String>,
    candidates: &mut Vec<String>,
) {
    let Some(bytes) = read_bounded_follow_symlinks(file_path, MAX_DESKTOP_FILE_BYTES) else {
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
            append_semicolon_desktop_ids(value, removed, candidates);
        }
    }
}

/// Reads an existing regular non-symlink `mimeapps.list` file bounded by [`MAX_DESKTOP_FILE_BYTES`].
fn read_existing_user_mimeapps(mimeapps_path: &Path) -> Result<String, IpcError> {
    match fs::symlink_metadata(mimeapps_path) {
        Ok(metadata) => {
            if metadata.file_type().is_symlink() || !metadata.is_file() {
                return Err(IpcError::SystemFsOperationFailed);
            }
        }
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(String::new()),
        Err(error) => return Err(map_io_error(&error)),
    }
    let file = open_verified_regular_file(mimeapps_path)?;
    let max_bytes_u64 = u64::try_from(MAX_DESKTOP_FILE_BYTES).unwrap_or(u64::MAX);
    let mut bytes = Vec::new();
    file.take(max_bytes_u64.saturating_add(1))
        .read_to_end(&mut bytes)
        .map_sysfs_io()?;
    if bytes.len() > MAX_DESKTOP_FILE_BYTES {
        return Err(IpcError::SystemFsOperationFailed);
    }
    String::from_utf8(bytes).map_err(|_| IpcError::SystemFsOperationFailed)
}

/// Validates and atomically updates `mimeapps_path` to set `desktop_id` as default for `mime_type`.
fn set_default_app_for_mime_at(
    mime_type: &str,
    desktop_id: &str,
    mimeapps_path: &Path,
    application_directories: &[PathBuf],
) -> Result<SystemDefaultAppDto, IpcError> {
    let trimmed_id = desktop_id.trim();
    if !is_safe_desktop_id(trimmed_id) || !is_safe_mime_type(mime_type) {
        return Err(IpcError::SystemFsInvalidPath);
    }
    let desktop_entry = load_desktop_entry(application_directories, trimmed_id)
        .ok_or(IpcError::SystemFsNotFound)?;
    let _write_guard = MIMEAPPS_WRITE_LOCK
        .lock()
        .map_err(|_| IpcError::StateUnavailable)?;
    let existing = read_existing_user_mimeapps(mimeapps_path)?;
    let updated = update_mimeapps_content(&existing, mime_type, &desktop_entry.id);
    write_user_mimeapps_atomic(mimeapps_path, updated.as_bytes())?;
    Ok(SystemDefaultAppDto {
        id: desktop_entry.id,
        is_default: true,
        mime_type: mime_type.to_owned(),
        name: desktop_entry.name,
    })
}

/// Advances [`ExecTokenizerState`] by one character from a freedesktop `Exec=` line.
fn step_exec_tokenizer(state: &mut ExecTokenizerState, character: char) {
    if state.escaped {
        state.current.push(character);
        state.escaped = false;
        state.token_started = true;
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
        state.token_started = true;
    } else if character.is_ascii_whitespace() {
        if state.token_started {
            state.tokens.push(std::mem::take(&mut state.current));
            state.token_started = false;
        }
    } else {
        state.current.push(character);
        state.token_started = true;
    }
}

/// Unescapes freedesktop `%%` literal percent sequences in a single pass.
fn unescape_desktop_percent(token: &str) -> String {
    if !token.contains("%%") {
        return token.to_owned();
    }
    let mut unescaped = String::with_capacity(token.len());
    let mut characters = token.chars();
    while let Some(character) = characters.next() {
        if character == '%' && characters.as_str().starts_with('%') {
            let _ = characters.next();
        }
        unescaped.push(character);
    }
    unescaped
}

/// Atomically writes `content` to `mimeapps_path` via an unpredictable sibling temp file while
/// refusing to replace symlinks or non-regular files.
fn write_user_mimeapps_atomic(mimeapps_path: &Path, content: &[u8]) -> Result<(), IpcError> {
    let parent = mimeapps_path
        .parent()
        .ok_or(IpcError::SystemFsOperationFailed)?;
    fs::create_dir_all(parent).map_sysfs_io()?;
    let process_id = process::id();
    let mut temp_target: Option<(PathBuf, fs::File)> = None;
    for _ in 0..64_u32 {
        let sequence = MIMEAPPS_TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
        let entropy = generate_temp_entropy_token(sequence);
        let candidate = parent.join(format!(
            ".stratomicon-mimeapps-{process_id}-{entropy:016x}-{sequence}.tmp"
        ));
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&candidate)
        {
            Ok(file) => {
                temp_target = Some((candidate, file));
                break;
            }
            Err(error) if error.kind() == ErrorKind::AlreadyExists => {}
            Err(error) => return Err(map_io_error(&error)),
        }
    }
    let (temp_path, mut temp_file) = temp_target.ok_or(IpcError::SystemFsOperationFailed)?;
    if let Err(error) = temp_file
        .write_all(content)
        .and_then(|()| temp_file.sync_all())
    {
        drop(temp_file);
        let _ = fs::remove_file(&temp_path);
        return Err(map_io_error(&error));
    }
    drop(temp_file);

    if let Ok(metadata) = fs::symlink_metadata(mimeapps_path) {
        if metadata.file_type().is_symlink() || !metadata.is_file() {
            let _ = fs::remove_file(&temp_path);
            return Err(IpcError::SystemFsOperationFailed);
        }
    }
    if let Err(error) = fs::rename(&temp_path, mimeapps_path) {
        let _ = fs::remove_file(&temp_path);
        return Err(map_io_error(&error));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::fmt::Write as _;
    use std::fs;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    use super::*;

    static DISCOVERY_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    #[test]
    fn resolve_linux_mimeapps_files_includes_user_data_dir_even_when_xdg_config_home_is_set() {
        let with_config_only = resolve_linux_mimeapps_files(
            Some(Path::new("/custom/config")),
            None,
            Some(Path::new("/home/alice")),
        );
        assert_eq!(
            with_config_only,
            vec![
                PathBuf::from("/custom/config/mimeapps.list"),
                PathBuf::from("/home/alice/.local/share/applications/mimeapps.list"),
                PathBuf::from("/usr/local/share/applications/mimeapps.list"),
                PathBuf::from("/usr/share/applications/mimeapps.list"),
            ],
            "setting XDG_CONFIG_HOME must never skip ~/.local/share/applications/mimeapps.list"
        );

        let with_both = resolve_linux_mimeapps_files(
            Some(Path::new("/custom/config")),
            Some(Path::new("/custom/data")),
            Some(Path::new("/home/alice")),
        );
        assert_eq!(
            with_both,
            vec![
                PathBuf::from("/custom/config/mimeapps.list"),
                PathBuf::from("/custom/data/applications/mimeapps.list"),
                PathBuf::from("/usr/local/share/applications/mimeapps.list"),
                PathBuf::from("/usr/share/applications/mimeapps.list"),
            ],
            "setting both XDG_CONFIG_HOME and XDG_DATA_HOME must include both user mimeapps.list files"
        );

        let with_defaults =
            resolve_linux_mimeapps_files(None, None, Some(Path::new("/home/alice")));
        assert_eq!(
            with_defaults,
            vec![
                PathBuf::from("/home/alice/.config/mimeapps.list"),
                PathBuf::from("/home/alice/.local/share/applications/mimeapps.list"),
                PathBuf::from("/usr/local/share/applications/mimeapps.list"),
                PathBuf::from("/usr/share/applications/mimeapps.list"),
            ]
        );
    }

    #[test]
    fn resolve_linux_mimeapps_files_ignores_empty_and_relative_xdg_paths() {
        let with_relative = resolve_linux_mimeapps_files(
            Some(Path::new("relative/config")),
            Some(Path::new("relative/data")),
            Some(Path::new("/home/alice")),
        );
        assert!(
            with_relative.iter().all(|path| path.is_absolute()),
            "all resolved mimeapps.list paths must be absolute: {with_relative:?}"
        );
        assert_eq!(
            with_relative,
            vec![
                PathBuf::from("/home/alice/.config/mimeapps.list"),
                PathBuf::from("/home/alice/.local/share/applications/mimeapps.list"),
                PathBuf::from("/usr/local/share/applications/mimeapps.list"),
                PathBuf::from("/usr/share/applications/mimeapps.list"),
            ]
        );

        let with_relative_home = resolve_linux_mimeapps_files(
            Some(Path::new("")),
            Some(Path::new("rel-data")),
            Some(Path::new("rel-home")),
        );
        assert_eq!(
            with_relative_home,
            vec![
                PathBuf::from("/usr/local/share/applications/mimeapps.list"),
                PathBuf::from("/usr/share/applications/mimeapps.list"),
            ],
            "relative HOME must not produce relative mimeapps paths"
        );
    }

    #[test]
    fn desktop_exec_tokenizer_and_expander_preserve_empty_quotes_caption_and_literal_percent() {
        let empty_double = tokenize_desktop_exec("app --prefix \"\" %f");
        assert_eq!(
            empty_double,
            vec!["app", "--prefix", "", "%f"],
            "empty double-quoted argument must be preserved"
        );

        let empty_single = tokenize_desktop_exec("app --prefix '' ''");
        assert_eq!(
            empty_single,
            vec!["app", "--prefix", "", ""],
            "empty single-quoted arguments including trailing must be preserved"
        );

        let percent_tokens = vec![
            "100%%".to_owned(),
            "%%%%".to_owned(),
            "%%f".to_owned(),
            "%f".to_owned(),
        ];
        let percent_expanded =
            expand_desktop_exec_args(&percent_tokens, Path::new("/tmp/a.txt"), "Editor");
        assert_eq!(
            percent_expanded,
            vec!["100%", "%%", "%f", "/tmp/a.txt"],
            "literal %% sequences must unescape to single % without triggering %f substitution"
        );

        let kate_tokens = tokenize_desktop_exec("kate -qwindowtitle %c %U");
        let kate_expanded =
            expand_desktop_exec_args(&kate_tokens[1..], Path::new("/tmp/a.txt"), "Kate");
        assert_eq!(
            kate_expanded,
            vec!["-qwindowtitle", "Kate", "file:///tmp/a.txt"],
            "%c must expand to application Name rather than shifting %U into -qwindowtitle"
        );
    }

    #[test]
    fn resolve_linux_application_directories_enforces_absolute_paths_and_default_fallback() {
        let relative_all = resolve_linux_application_directories(
            Some(Path::new("rel/data")),
            Some(Path::new("/home/alice")),
            Some(OsStr::new("rel/share:./other")),
        );
        assert_eq!(
            relative_all,
            vec![
                PathBuf::from("/home/alice/.local/share/applications"),
                PathBuf::from("/usr/local/share/applications"),
                PathBuf::from("/usr/share/applications"),
            ]
        );

        let empty_data_dirs = resolve_linux_application_directories(
            Some(Path::new("")),
            Some(Path::new("relative/home")),
            Some(OsStr::new("")),
        );
        assert_eq!(
            empty_data_dirs,
            vec![
                PathBuf::from("/usr/local/share/applications"),
                PathBuf::from("/usr/share/applications"),
            ],
            "empty XDG_DATA_DIRS must fall back to /usr/local/share:/usr/share"
        );

        let mixed_data_dirs = resolve_linux_application_directories(
            Some(Path::new("/custom/data")),
            Some(Path::new("/home/alice")),
            Some(OsStr::new("relative/ignored:/opt/share:/usr/share")),
        );
        assert_eq!(
            mixed_data_dirs,
            vec![
                PathBuf::from("/custom/data/applications"),
                PathBuf::from("/opt/share/applications"),
                PathBuf::from("/usr/share/applications"),
            ]
        );
    }

    #[test]
    fn discover_apps_for_single_mime_picks_first_installed_default_and_ignores_missing_for_cap() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock after epoch")
            .as_nanos();
        let sequence = DISCOVERY_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let root = std::env::temp_dir().join(format!(
            "stratomicon-desktop-discover-{}-{nanos}-{sequence}",
            std::process::id()
        ));
        let applications_dir = root.join("applications");
        fs::create_dir_all(&applications_dir).expect("create applications dir");

        fs::write(
            applications_dir.join("hidden.desktop"),
            "[Desktop Entry]\nName=Hidden\nExec=hidden %f\nHidden=true\n",
        )
        .expect("write hidden.desktop");
        fs::write(
            applications_dir.join("nodisplay.desktop"),
            "[Desktop Entry]\nName=NoDisplay\nExec=nodisplay %f\nNoDisplay=true\n",
        )
        .expect("write nodisplay.desktop");
        fs::write(
            applications_dir.join("installed-default.desktop"),
            "[Desktop Entry]\nName=Installed Default\nExec=editor %c %f\n",
        )
        .expect("write installed-default.desktop");
        fs::write(
            applications_dir.join("secondary.desktop"),
            "[Desktop Entry]\nName=Secondary\nExec=secondary %f\n",
        )
        .expect("write secondary.desktop");
        fs::write(
            applications_dir.join("after-many-missing.desktop"),
            "[Desktop Entry]\nName=After Missing\nExec=after %f\n",
        )
        .expect("write after-many-missing.desktop");

        let mut missing_list = String::new();
        for index in 0..40_usize {
            let _ = write!(missing_list, "missing-{index}.desktop;");
        }
        missing_list.push_str("after-many-missing.desktop;");

        let mimeapps_path = root.join("mimeapps.list");
        fs::write(
            &mimeapps_path,
            format!(
                "[Default Applications]\n\
                 text/plain=missing-default.desktop;hidden.desktop;nodisplay.desktop;installed-default.desktop;secondary.desktop;\n\
                 [Added Associations]\n\
                 text/plain={missing_list}\n"
            ),
        )
        .expect("write mimeapps.list");

        let apps = discover_apps_for_single_mime_with_files(
            "text/plain",
            &[mimeapps_path],
            &[applications_dir],
        );
        assert_eq!(apps.len(), 3, "expected 3 valid installed apps: {apps:?}");
        assert_eq!(apps[0].id, "installed-default.desktop");
        assert!(
            apps[0].is_default,
            "first installed non-hidden default must be marked is_default"
        );
        assert_eq!(apps[1].id, "secondary.desktop");
        assert!(!apps[1].is_default);
        assert_eq!(apps[2].id, "after-many-missing.desktop");
        assert!(
            !apps[2].is_default,
            "missing entries must not consume MAX_OPEN_WITH_APPS slots"
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn expand_desktop_exec_args_percent_encodes_backslashes_and_rfc3986_delims_in_file_urls() {
        let tokens = vec!["%U".to_owned()];
        let expanded = expand_desktop_exec_args(
            &tokens,
            Path::new(r"/tmp/work/a\..\..\etc\passwd"),
            "Browser",
        );
        assert_eq!(
            expanded,
            vec!["file:///tmp/work/a%5C..%5C..%5Cetc%5Cpasswd"],
            "backslashes in Linux paths must be percent-encoded to prevent WHATWG URL path traversal"
        );

        let delims_expanded =
            expand_desktop_exec_args(&tokens, Path::new("/tmp/a\"b<c>[d]^`{|}ü.txt"), "Browser");
        assert_eq!(
            delims_expanded,
            vec!["file:///tmp/a%22b%3Cc%3E%5Bd%5D%5E%60%7B%7C%7D%C3%BC.txt"],
            "disallowed RFC 3986 characters and non-ASCII UTF-8 bytes must be uppercase percent-encoded"
        );
    }

    #[test]
    fn higher_precedence_default_and_added_associations_override_lower_precedence_removed() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock after epoch")
            .as_nanos();
        let sequence = DISCOVERY_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let root = std::env::temp_dir().join(format!(
            "stratomicon-mimeapps-prec-{}-{nanos}-{sequence}",
            std::process::id()
        ));
        let applications_directory = root.join("applications");
        fs::create_dir_all(&applications_directory).expect("create applications dir");
        fs::write(
            applications_directory.join("editor.desktop"),
            "[Desktop Entry]\nName=Editor\nExec=editor %f\n",
        )
        .expect("write editor.desktop");
        fs::write(
            applications_directory.join("added.desktop"),
            "[Desktop Entry]\nName=Added\nExec=added %f\n",
        )
        .expect("write added.desktop");
        fs::write(
            applications_directory.join("blocked.desktop"),
            "[Desktop Entry]\nName=Blocked\nExec=blocked %f\n",
        )
        .expect("write blocked.desktop");

        let user_mimeapps = root.join("user-mimeapps.list");
        fs::write(
            &user_mimeapps,
            "[Default Applications]\n\
             text/plain=editor.desktop;\n\
             [Added Associations]\n\
             text/plain=editor.desktop;added.desktop;\n\
             [Removed Associations]\n\
             text/plain=blocked.desktop;\n",
        )
        .expect("write user mimeapps");
        let system_mimeapps = root.join("system-mimeapps.list");
        fs::write(
            &system_mimeapps,
            "[Added Associations]\n\
             text/plain=blocked.desktop;\n\
             [Removed Associations]\n\
             text/plain=editor.desktop;added.desktop;\n",
        )
        .expect("write system mimeapps");
        fs::write(
            applications_directory.join("mimeinfo.cache"),
            "[MIME Cache]\ntext/plain=blocked.desktop;\n",
        )
        .expect("write mimeinfo.cache");

        let apps = discover_apps_for_single_mime_with_files(
            "text/plain",
            &[user_mimeapps, system_mimeapps],
            std::slice::from_ref(&applications_directory),
        );
        assert_eq!(apps.len(), 2, "expected editor + added, got: {apps:?}");
        assert_eq!(apps[0].id, "editor.desktop");
        assert!(apps[0].is_default);
        assert_eq!(apps[1].id, "added.desktop");
        assert!(!apps[1].is_default);

        // System [Default Applications] must remain active even if user lists it in [Removed Associations].
        let user_removed_only = root.join("user-removed-only.list");
        fs::write(
            &user_removed_only,
            "[Removed Associations]\ntext/plain=editor.desktop;\n",
        )
        .expect("write user removed");
        let system_default_only = root.join("system-default-only.list");
        fs::write(
            &system_default_only,
            "[Default Applications]\ntext/plain=editor.desktop;\n",
        )
        .expect("write system default");
        let default_apps = discover_apps_for_single_mime_with_files(
            "text/plain",
            &[user_removed_only, system_default_only],
            &[applications_directory],
        );
        assert_eq!(
            default_apps.len(),
            2,
            "system default must not be suppressed by [Removed Associations], and unremoved cache entry remains: {default_apps:?}"
        );
        assert_eq!(default_apps[0].id, "editor.desktop");
        assert!(default_apps[0].is_default);
        assert_eq!(default_apps[1].id, "blocked.desktop");
        assert!(!default_apps[1].is_default);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn resolve_user_mimeapps_write_path_and_update_mimeapps_content_preserve_sections_and_comments()
    {
        assert_eq!(
            resolve_user_mimeapps_write_path(
                Some(Path::new("/custom/config")),
                Some(Path::new("/home/alice")),
            ),
            Some(PathBuf::from("/custom/config/mimeapps.list"))
        );
        assert_eq!(
            resolve_user_mimeapps_write_path(
                Some(Path::new("relative/config")),
                Some(Path::new("/home/alice")),
            ),
            Some(PathBuf::from("/home/alice/.config/mimeapps.list"))
        );
        assert_eq!(
            resolve_user_mimeapps_write_path(None, Some(Path::new("rel-home"))),
            None
        );

        assert_eq!(
            update_mimeapps_content("", "image/png", "viewer.desktop"),
            "[Default Applications]\nimage/png=viewer.desktop;\n"
        );

        let existing = "\
# User MIME preferences
[Added Associations]
text/plain=kate.desktop;nvim.desktop;

[Default Applications]
image/png=old-a.desktop;
image/png=old-b.desktop;
text/plain=kate.desktop;

[Removed Associations]
image/png=viewer.desktop;blocked.desktop;
text/plain=unused.desktop;
";
        let updated = update_mimeapps_content(existing, "image/png", "viewer.desktop");
        assert_eq!(
            updated,
            "\
# User MIME preferences
[Added Associations]
text/plain=kate.desktop;nvim.desktop;

[Default Applications]
image/png=viewer.desktop;
text/plain=kate.desktop;

[Removed Associations]
image/png=blocked.desktop;
text/plain=unused.desktop;
"
        );
    }

    #[test]
    fn set_default_app_for_mime_at_round_trips_discovery_and_rejects_symlinks_and_hidden_apps() {
        use std::os::unix::fs::symlink;

        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock after epoch")
            .as_nanos();
        let sequence = DISCOVERY_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let root = std::env::temp_dir().join(format!(
            "stratomicon-set-default-{}-{nanos}-{sequence}",
            std::process::id()
        ));
        let applications_dir = root.join("applications");
        fs::create_dir_all(&applications_dir).expect("create applications dir");
        fs::write(
            applications_dir.join("alpha.desktop"),
            "[Desktop Entry]\nName=Alpha Viewer\nExec=alpha %f\n",
        )
        .expect("write alpha.desktop");
        fs::write(
            applications_dir.join("beta.desktop"),
            "[Desktop Entry]\nName=Beta Viewer\nExec=beta %f\n",
        )
        .expect("write beta.desktop");
        fs::write(
            applications_dir.join("hidden.desktop"),
            "[Desktop Entry]\nName=Hidden\nExec=hidden %f\nHidden=true\n",
        )
        .expect("write hidden.desktop");

        let mimeapps_path = root.join("config").join("mimeapps.list");
        let first = set_default_app_for_mime_at(
            "image/png",
            "alpha.desktop",
            &mimeapps_path,
            std::slice::from_ref(&applications_dir),
        )
        .expect("set alpha.desktop default");
        assert_eq!(first.id, "alpha.desktop");
        assert_eq!(first.name, "Alpha Viewer");
        assert_eq!(first.mime_type, "image/png");
        assert!(first.is_default);

        let second = set_default_app_for_mime_at(
            "image/png",
            "beta.desktop",
            &mimeapps_path,
            std::slice::from_ref(&applications_dir),
        )
        .expect("switch default to beta.desktop");
        assert_eq!(second.id, "beta.desktop");

        let discovered = discover_apps_for_single_mime_with_files(
            "image/png",
            std::slice::from_ref(&mimeapps_path),
            std::slice::from_ref(&applications_dir),
        );
        assert_eq!(discovered.len(), 1);
        assert_eq!(discovered[0].id, "beta.desktop");
        assert!(discovered[0].is_default);

        // Reject missing, hidden, unsafe desktop IDs, and unsafe MIME types.
        assert!(matches!(
            set_default_app_for_mime_at(
                "image/png",
                "missing.desktop",
                &mimeapps_path,
                std::slice::from_ref(&applications_dir),
            ),
            Err(IpcError::SystemFsNotFound)
        ));
        assert!(matches!(
            set_default_app_for_mime_at(
                "image/png",
                "hidden.desktop",
                &mimeapps_path,
                std::slice::from_ref(&applications_dir),
            ),
            Err(IpcError::SystemFsNotFound)
        ));
        assert!(matches!(
            set_default_app_for_mime_at(
                "image/png",
                "../evil.desktop",
                &mimeapps_path,
                std::slice::from_ref(&applications_dir),
            ),
            Err(IpcError::SystemFsInvalidPath)
        ));
        assert!(matches!(
            set_default_app_for_mime_at(
                "image/png\n[Default Applications]",
                "alpha.desktop",
                &mimeapps_path,
                std::slice::from_ref(&applications_dir),
            ),
            Err(IpcError::SystemFsInvalidPath)
        ));

        // Refuse to overwrite symlinked mimeapps.list.
        let outside_target = root.join("outside.list");
        fs::write(&outside_target, "do-not-overwrite\n").expect("write outside target");
        let symlink_mimeapps = root.join("symlink-mimeapps.list");
        symlink(&outside_target, &symlink_mimeapps).expect("create mimeapps symlink");
        assert!(matches!(
            set_default_app_for_mime_at(
                "image/png",
                "alpha.desktop",
                &symlink_mimeapps,
                std::slice::from_ref(&applications_dir),
            ),
            Err(IpcError::SystemFsOperationFailed)
        ));
        assert_eq!(
            fs::read_to_string(&outside_target).expect("read outside target"),
            "do-not-overwrite\n"
        );

        // Concurrent updates to distinct MIME types must serialize without clobbering each other.
        let concurrent_mimeapps = root.join("config").join("concurrent-mimeapps.list");
        let app_dirs_a = vec![applications_dir.clone()];
        let app_dirs_b = vec![applications_dir];
        let path_a = concurrent_mimeapps.clone();
        let path_b = concurrent_mimeapps.clone();
        let worker_a = std::thread::spawn(move || {
            for _ in 0..8_u32 {
                set_default_app_for_mime_at("image/png", "alpha.desktop", &path_a, &app_dirs_a)
                    .expect("concurrent image/png update");
            }
        });
        let worker_b = std::thread::spawn(move || {
            for _ in 0..8_u32 {
                set_default_app_for_mime_at("text/plain", "beta.desktop", &path_b, &app_dirs_b)
                    .expect("concurrent text/plain update");
            }
        });
        worker_a.join().expect("join worker_a");
        worker_b.join().expect("join worker_b");
        let final_content =
            fs::read_to_string(&concurrent_mimeapps).expect("read concurrent mimeapps");
        assert!(
            final_content.contains("image/png=alpha.desktop;"),
            "image/png entry must survive concurrent updates: {final_content}"
        );
        assert!(
            final_content.contains("text/plain=beta.desktop;"),
            "text/plain entry must survive concurrent updates: {final_content}"
        );

        let _ = fs::remove_dir_all(&root);
    }
}
