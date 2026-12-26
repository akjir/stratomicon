// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Desktop OS places (Home, XDG user directories, mounts, drives) and recent files discovery
//! (`system_fs:read`).

#[cfg(target_os = "windows")]
use std::cmp::Reverse;
use std::collections::{BTreeMap, BTreeSet};
use std::env;
#[cfg(target_os = "windows")]
use std::fs;
#[cfg(target_os = "linux")]
use std::fs::File;
#[cfg(target_os = "linux")]
use std::io::Read;
use std::path::{Path, PathBuf};

#[cfg(target_os = "linux")]
use stratomicon_library::percent_decode_utf8;

use super::dto::{SystemFsEntryDto, SystemPlaceEntryDto};
#[cfg(target_os = "linux")]
use super::shared::validate_system_path;
use super::shared::{build_system_fs_entry, read_bounded_follow_symlinks, MAX_RECENTS};

/// Maximum bytes read from `recently-used.xbel`, `/proc/mounts`, or `user-dirs.dirs` metadata files (8 MiB).
const MAX_XDG_METADATA_BYTES: usize = 8 * 1024 * 1024;

/// Maximum bytes read from procfs pseudo-files as `u64` (8 MiB).
#[cfg(target_os = "linux")]
const MAX_XDG_METADATA_BYTES_U64: u64 = 8 * 1024 * 1024;

/// Decodes standard octal escapes (`\040`, `\011`, `\012`, `\134`) in `/proc/mounts` in one pass.
#[cfg(target_os = "linux")]
pub(super) fn decode_proc_mount_path(raw: &str) -> String {
    if !raw.contains('\\') {
        return raw.to_owned();
    }
    let bytes = raw.as_bytes();
    let mut decoded = String::with_capacity(raw.len());
    let mut index = 0_usize;
    while index < bytes.len() {
        if let Some(replacement) = match_proc_mount_escape(bytes, index) {
            decoded.push(replacement);
            index += 4;
            continue;
        }
        let Some(rest) = raw.get(index..) else {
            break;
        };
        let Some(character) = rest.chars().next() else {
            break;
        };
        decoded.push(character);
        index += character.len_utf8();
    }
    decoded
}

/// Returns the first candidate path that is both absolute and an existing directory.
#[must_use]
pub(super) fn first_valid_directory_candidate<I, P>(candidates: I) -> Option<PathBuf>
where
    I: IntoIterator<Item = P>,
    P: Into<PathBuf>,
{
    candidates
        .into_iter()
        .map(Into::into)
        .find(|path| path.is_absolute() && path.is_dir())
}

/// Lists standard desktop OS places: Home, user directories, and local drives or mounts.
pub(super) fn list_places() -> Vec<SystemPlaceEntryDto> {
    let mut places = Vec::new();
    let mut seen_paths = BTreeSet::new();

    if let Some(home) = resolve_home_directory() {
        push_place_if_dir(
            &mut places,
            &mut seen_paths,
            "home",
            "home",
            "home",
            "Home",
            &home,
        );
        append_user_directories(&mut places, &mut seen_paths, &home);
    }
    append_drives_and_mounts(&mut places, &mut seen_paths);

    places
}

/// Lists OS recent files bounded to `<= MAX_RECENTS` (`200`), newest first.
pub(super) fn list_recents(limit: Option<usize>) -> Vec<SystemFsEntryDto> {
    let bounded_limit = limit.unwrap_or(40).clamp(1, MAX_RECENTS);
    let candidate_paths = collect_recent_paths(bounded_limit);
    let mut results = Vec::with_capacity(candidate_paths.len().min(bounded_limit));
    let mut seen = BTreeSet::new();

    for path in candidate_paths {
        if results.len() >= bounded_limit {
            break;
        }
        let key = path.to_string_lossy().into_owned();
        if !seen.insert(key) {
            continue;
        }
        if let Ok(entry) = build_system_fs_entry(&path, false) {
            results.push(entry);
        }
    }
    results
}

/// Parses Linux `recently-used.xbel` bookmark tags into existing local paths ordered newest first.
#[cfg(target_os = "linux")]
pub(super) fn parse_recently_used_xbel(content: &str, limit: usize) -> Vec<PathBuf> {
    let mut parsed: Vec<(String, PathBuf)> = Vec::new();
    for segment in content.split("<bookmark ").skip(1) {
        if let Some(bookmark) = parse_xbel_bookmark_tag(segment) {
            parsed.push(bookmark);
        }
    }
    parsed.sort_unstable_by(|left, right| right.0.cmp(&left.0));
    parsed
        .into_iter()
        .take(limit.saturating_mul(2))
        .map(|(_, path)| path)
        .collect()
}

/// Appends Linux root and removable/local mount points from `/proc/mounts` with a bounded read.
#[cfg(target_os = "linux")]
fn append_drives_and_mounts(places: &mut Vec<SystemPlaceEntryDto>, seen: &mut BTreeSet<String>) {
    push_place_if_dir(
        places,
        seen,
        "root",
        "hard-drive",
        "drive",
        "Filesystem",
        Path::new("/"),
    );
    let Some(raw_mounts) = read_proc_mounts_bounded() else {
        return;
    };
    let mut mount_index = 1_usize;
    for line in raw_mounts.lines() {
        let mut parts = line.split_whitespace();
        let _device = parts.next();
        let Some(raw_mount) = parts.next() else {
            continue;
        };
        let decoded = decode_proc_mount_path(raw_mount);
        if !is_user_visible_mount(&decoded) {
            continue;
        }
        let path = PathBuf::from(&decoded);
        let label = path.file_name().map_or_else(
            || decoded.clone(),
            |name| name.to_string_lossy().into_owned(),
        );
        let id = format!("mount-{mount_index}");
        mount_index = mount_index.saturating_add(1);
        push_place_if_dir(places, seen, &id, "hard-drive", "mount", &label, &path);
    }
}

/// Appends existing Windows drive letters (`A:\` through `Z:\`).
#[cfg(target_os = "windows")]
fn append_drives_and_mounts(places: &mut Vec<SystemPlaceEntryDto>, seen: &mut BTreeSet<String>) {
    for letter in b'A'..=b'Z' {
        let drive_char = char::from(letter);
        let path_text = format!("{drive_char}:\\");
        let path = PathBuf::from(&path_text);
        if path.is_dir() {
            let id = format!("drive-{}", drive_char.to_ascii_lowercase());
            let label = format!("Drive ({drive_char}:)");
            push_place_if_dir(places, seen, &id, "hard-drive", "drive", &label, &path);
        }
    }
}

/// Fallback stub for other non-Android desktop targets.
#[cfg(not(any(target_os = "linux", target_os = "windows")))]
fn append_drives_and_mounts(places: &mut Vec<SystemPlaceEntryDto>, seen: &mut BTreeSet<String>) {
    push_place_if_dir(
        places,
        seen,
        "root",
        "hard-drive",
        "drive",
        "Filesystem",
        Path::new("/"),
    );
}

/// Appends standard XDG / Known Folder user directories (`Documents`, `Downloads`, etc.).
fn append_user_directories(
    places: &mut Vec<SystemPlaceEntryDto>,
    seen: &mut BTreeSet<String>,
    home: &Path,
) {
    let xdg_overrides = parse_xdg_user_dirs(home);
    let standard = [
        (
            "documents",
            "XDG_DOCUMENTS_DIR",
            "documents",
            "Documents",
            "Documents",
        ),
        (
            "downloads",
            "XDG_DOWNLOAD_DIR",
            "download",
            "Downloads",
            "Downloads",
        ),
        ("music", "XDG_MUSIC_DIR", "music", "Music", "Music"),
        (
            "pictures",
            "XDG_PICTURES_DIR",
            "image",
            "Pictures",
            "Pictures",
        ),
        ("videos", "XDG_VIDEOS_DIR", "video", "Videos", "Videos"),
    ];
    for (id, xdg_key, icon, label, fallback_directory) in standard {
        let candidate = xdg_overrides
            .get(xdg_key)
            .cloned()
            .unwrap_or_else(|| home.join(fallback_directory));
        push_place_if_dir(places, seen, id, icon, "user_dir", label, &candidate);
    }
}

/// Collects recent file paths on Linux from XDG `recently-used.xbel` with bounded regular-file reads.
#[cfg(target_os = "linux")]
fn collect_recent_paths(limit: usize) -> Vec<PathBuf> {
    let Some(xbel_path) = resolve_linux_xbel_path() else {
        return Vec::new();
    };
    let Some(bytes) = read_bounded_follow_symlinks(&xbel_path, MAX_XDG_METADATA_BYTES) else {
        return Vec::new();
    };
    let Ok(content) = String::from_utf8(bytes) else {
        return Vec::new();
    };
    parse_recently_used_xbel(&content, limit)
}

/// Collects recent file paths on Windows from `%APPDATA%\Microsoft\Windows\Recent`.
#[cfg(target_os = "windows")]
fn collect_recent_paths(limit: usize) -> Vec<PathBuf> {
    let Ok(appdata) = env::var("APPDATA") else {
        return Vec::new();
    };
    let recent_directory = PathBuf::from(appdata)
        .join("Microsoft")
        .join("Windows")
        .join("Recent");
    let Ok(entries) = fs::read_dir(recent_directory) else {
        return Vec::new();
    };
    let mut items = Vec::new();
    for entry_result in entries {
        let Ok(entry) = entry_result else {
            continue;
        };
        let modified = entry
            .metadata()
            .ok()
            .and_then(|metadata| metadata.modified().ok());
        items.push((modified, entry.path()));
    }
    items.sort_unstable_by_key(|entry| Reverse(entry.0));
    items
        .into_iter()
        .take(limit)
        .map(|(_, path)| path)
        .collect()
}

/// Fallback empty recents list on other targets.
#[cfg(not(any(target_os = "linux", target_os = "windows")))]
fn collect_recent_paths(_limit: usize) -> Vec<PathBuf> {
    Vec::new()
}

/// Extracts an XML attribute value (`attr="..."`) from a bookmark tag slice without allocating.
#[cfg(target_os = "linux")]
fn extract_xml_attribute<'a>(tag: &'a str, attribute: &str) -> Option<&'a str> {
    let mut remaining = tag;
    while let Some(position) = remaining.find(attribute) {
        let after_name = remaining.get(position + attribute.len()..)?;
        let boundary_ok = position == 0
            || remaining
                .as_bytes()
                .get(position - 1)
                .is_some_and(u8::is_ascii_whitespace);
        if boundary_ok {
            if let Some(after_quote) = after_name.strip_prefix("=\"") {
                let end = after_quote.find('"')?;
                return after_quote.get(..end);
            }
        }
        remaining = after_name;
    }
    None
}

/// Returns true when a Linux mount path belongs to user-visible removable or mounted storage.
#[cfg(target_os = "linux")]
fn is_user_visible_mount(path: &str) -> bool {
    path.starts_with("/mnt/") || path.starts_with("/media/") || path.starts_with("/run/media/")
}

/// Matches a four-byte `/proc/mounts` octal escape sequence at `index`.
#[cfg(target_os = "linux")]
fn match_proc_mount_escape(bytes: &[u8], index: usize) -> Option<char> {
    match bytes.get(index..index + 4) {
        Some(b"\\040") => Some(' '),
        Some(b"\\011") => Some('\t'),
        Some(b"\\012") => Some('\n'),
        Some(b"\\134") => Some('\\'),
        _ => None,
    }
}

/// Parses one `<bookmark ...>` tag fragment from `recently-used.xbel`.
#[cfg(target_os = "linux")]
fn parse_xbel_bookmark_tag(segment: &str) -> Option<(String, PathBuf)> {
    let tag_end = segment.find('>')?;
    let tag = segment.get(..tag_end)?;
    let href = extract_xml_attribute(tag, "href")?;
    let raw_file_path = href.strip_prefix("file://")?;
    let decoded = percent_decode_utf8(raw_file_path).ok()?;
    let path = validate_system_path(&decoded).ok()?;
    let sort_key = extract_xml_attribute(tag, "visited")
        .or_else(|| extract_xml_attribute(tag, "modified"))
        .unwrap_or("")
        .to_owned();
    Some((sort_key, path))
}

/// Parses `~/.config/user-dirs.dirs` into resolved absolute directory paths with bounded reads.
fn parse_xdg_user_dirs(home: &Path) -> BTreeMap<String, PathBuf> {
    let mut map = BTreeMap::new();
    let config_root =
        env::var_os("XDG_CONFIG_HOME").map_or_else(|| home.join(".config"), PathBuf::from);
    let Some(bytes) =
        read_bounded_follow_symlinks(&config_root.join("user-dirs.dirs"), MAX_XDG_METADATA_BYTES)
    else {
        return map;
    };
    let Ok(content) = String::from_utf8(bytes) else {
        return map;
    };
    for raw_line in content.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let Some((key, raw_value)) = line.split_once('=') else {
            continue;
        };
        let unquoted = raw_value.trim().trim_matches('"');
        let resolved = if let Some(suffix) = unquoted.strip_prefix("$HOME/") {
            home.join(suffix)
        } else if unquoted == "$HOME" {
            home.to_path_buf()
        } else {
            PathBuf::from(unquoted)
        };
        if resolved.is_absolute() {
            map.insert(key.trim().to_owned(), resolved);
        }
    }
    map
}

/// Appends one place entry when `path` exists as a directory and has not been added yet.
fn push_place_if_dir(
    places: &mut Vec<SystemPlaceEntryDto>,
    seen: &mut BTreeSet<String>,
    id: &str,
    icon: &str,
    kind: &str,
    label: &str,
    path: &Path,
) {
    if !path.is_dir() {
        return;
    }
    let path_text = path.to_string_lossy().into_owned();
    if seen.insert(path_text.clone()) {
        places.push(SystemPlaceEntryDto {
            icon: icon.to_owned(),
            id: id.to_owned(),
            kind: kind.to_owned(),
            label: label.to_owned(),
            path: path_text,
        });
    }
}

/// Reads `/proc/mounts` strictly bounded via `Read::take` (procfs reports `len() == 0`).
#[cfg(target_os = "linux")]
fn read_proc_mounts_bounded() -> Option<String> {
    let file = File::open("/proc/mounts").ok()?;
    let mut bytes = Vec::new();
    file.take(MAX_XDG_METADATA_BYTES_U64.saturating_add(1))
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() > MAX_XDG_METADATA_BYTES {
        return None;
    }
    String::from_utf8(bytes).ok()
}

/// Resolves the current desktop user's home directory from platform environment variables.
fn resolve_home_directory() -> Option<PathBuf> {
    #[cfg(windows)]
    let keys = ["USERPROFILE", "HOME"];
    #[cfg(not(windows))]
    let keys = ["HOME", "USERPROFILE"];

    first_valid_directory_candidate(keys.into_iter().filter_map(env::var_os))
}

/// Resolves Linux XDG `recently-used.xbel` file path.
#[cfg(target_os = "linux")]
fn resolve_linux_xbel_path() -> Option<PathBuf> {
    if let Some(data_home) = env::var_os("XDG_DATA_HOME").map(PathBuf::from) {
        let candidate = data_home.join("recently-used.xbel");
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    let home = resolve_home_directory()?;
    let candidate = home.join(".local").join("share").join("recently-used.xbel");
    if candidate.is_file() {
        Some(candidate)
    } else {
        None
    }
}
