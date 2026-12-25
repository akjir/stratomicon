// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Linux freedesktop `.desktop`, `mimeapps.list`, and `mimeinfo.cache` discovery and
//! shell-free `Exec=` command tokenization (`os:launch`).

use std::collections::BTreeSet;
use std::env;
use std::path::{Path, PathBuf};

use stratomicon_library::is_forbidden_control_or_bidi;

use crate::error::IpcError;

use super::dto::SystemAppInfoDto;
use super::shared::read_bounded_follow_symlinks;

/// Maximum bytes read from a `.desktop` or MIME cache file (2 MiB).
const MAX_DESKTOP_FILE_BYTES: usize = 2 * 1024 * 1024;

/// Maximum candidate applications returned by `listOpenWithApps`.
const MAX_OPEN_WITH_APPS: usize = 32;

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

/// Expands freedesktop `%f`/`%F`/`%u`/`%U` field codes into concrete argument strings.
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
    let expanded_arguments = expand_desktop_exec_args(raw_arguments, path);
    Ok((program.clone(), expanded_arguments))
}

/// Resolves ordered Linux XDG `mimeapps.list` paths per freedesktop MIME Applications Associations
/// spec, always including the user data-dir `mimeapps.list` even when `XDG_CONFIG_HOME` is set.
pub(super) fn resolve_linux_mimeapps_files(
    xdg_config_home: Option<&Path>,
    xdg_data_home: Option<&Path>,
    home: Option<&Path>,
) -> Vec<PathBuf> {
    let mut files = Vec::with_capacity(4);
    if let Some(config_home) = xdg_config_home.filter(|path| !path.as_os_str().is_empty()) {
        files.push(config_home.join("mimeapps.list"));
    } else if let Some(home_dir) = home.filter(|path| !path.as_os_str().is_empty()) {
        files.push(home_dir.join(".config").join("mimeapps.list"));
    }

    if let Some(data_home) = xdg_data_home.filter(|path| !path.as_os_str().is_empty()) {
        files.push(data_home.join("applications").join("mimeapps.list"));
    } else if let Some(home_dir) = home.filter(|path| !path.as_os_str().is_empty()) {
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

/// Tokenizes a freedesktop `Exec=` command string respecting quotes and backslash escapes.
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
fn append_semicolon_desktop_ids(value: &str, candidates: &mut Vec<String>) {
    for raw_id in value.split(';') {
        let id = raw_id.trim();
        if is_safe_desktop_id(id) {
            candidates.push(id.to_owned());
        }
    }
}

/// Returns ordered Linux XDG `applications/` search directories.
fn collect_linux_application_directories() -> Vec<PathBuf> {
    let mut directories = Vec::new();
    if let Some(data_home) = env::var_os("XDG_DATA_HOME")
        .map(PathBuf::from)
        .filter(|path| !path.as_os_str().is_empty())
    {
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

/// Reads default, added, and removed `.desktop` IDs for `mime_type` from a `mimeapps.list` file.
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
fn parse_mimeinfo_cache(file_path: &Path, mime_type: &str, candidates: &mut Vec<String>) {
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
            append_semicolon_desktop_ids(value, candidates);
        }
    }
}

/// Advances [`ExecTokenizerState`] by one character from a freedesktop `Exec=` line.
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

#[cfg(test)]
mod tests {
    use super::*;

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
}
