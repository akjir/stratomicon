// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Desktop OS places (Home, XDG user directories, mounts, drives) and recent files discovery
//! (`system_fs:read`).

#[cfg(target_os = "linux")]
use std::borrow::Cow;
#[cfg(any(target_os = "windows", test))]
use std::cmp::Reverse;
use std::collections::{BTreeMap, BTreeSet};
use std::env;
#[cfg(any(target_os = "windows", test))]
use std::fs;
#[cfg(target_os = "linux")]
use std::fs::File;
#[cfg(target_os = "linux")]
use std::io::Read;
use std::path::{Path, PathBuf};

#[cfg(target_os = "linux")]
use stratomicon_library::percent_decode_utf8;

use super::devices;
use super::dto::{SystemDeviceEntryDto, SystemFsEntryDto, SystemPlaceEntryDto};
#[cfg(target_os = "linux")]
use super::shared::validate_system_path;
use super::shared::{build_system_fs_entry, read_bounded_follow_symlinks, MAX_RECENTS};

/// Maximum entries scanned inside `%APPDATA%\Microsoft\Windows\Recent` on Windows.
#[cfg(any(target_os = "windows", test))]
const MAX_WINDOWS_RECENT_SCAN_ENTRIES: usize = 4_096;

/// Maximum bytes read from `recently-used.xbel`, `/proc/mounts`, or `user-dirs.dirs` metadata files (8 MiB).
const MAX_XDG_METADATA_BYTES: usize = 8 * 1024 * 1024;

/// Maximum bytes read from procfs pseudo-files as `u64` (8 MiB).
#[cfg(target_os = "linux")]
const MAX_XDG_METADATA_BYTES_U64: u64 = 8 * 1024 * 1024;

#[cfg(target_os = "linux")]
pub(super) use super::devices_common::decode_proc_mount_path;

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

/// Lists standard desktop OS places: Home, user directories, and local drives or mounts,
/// enriched with batched disk capacity and storage device metadata.
pub(super) fn list_places() -> Vec<SystemPlaceEntryDto> {
    let mut places = Vec::new();
    let mut seen_paths = BTreeSet::new();
    let devices = devices::list_devices_for_places();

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
    append_drives_and_mounts(&mut places, &mut seen_paths, &devices);
    enrich_places_with_disk_space_and_devices(&mut places, &devices);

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

/// Appends Linux root, removable device mounts, and `/proc/mounts` user mounts with deterministic IDs.
#[cfg(target_os = "linux")]
fn append_drives_and_mounts(
    places: &mut Vec<SystemPlaceEntryDto>,
    seen: &mut BTreeSet<String>,
    devices: &[SystemDeviceEntryDto],
) {
    push_place_if_dir(
        places,
        seen,
        "root",
        "hard-drive",
        "drive",
        "Filesystem",
        Path::new("/"),
    );
    for device in devices {
        if !device.is_mounted || !device.is_removable {
            continue;
        }
        let Some(mount_path) = device.mount_path.as_deref() else {
            continue;
        };
        if mount_path == "/" {
            continue;
        }
        let id = devices::deterministic_mount_place_id(mount_path);
        push_place_if_dir(
            places,
            seen,
            &id,
            "hard-drive",
            "mount",
            &device.label,
            Path::new(mount_path),
        );
    }
    let Some(raw_mounts) = read_proc_mounts_bounded() else {
        return;
    };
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
        let id = devices::deterministic_mount_place_id(&decoded);
        push_place_if_dir(places, seen, &id, "hard-drive", "mount", &label, &path);
    }
}

/// Appends existing Windows drive letters (`A:\` through `Z:\`).
#[cfg(target_os = "windows")]
fn append_drives_and_mounts(
    places: &mut Vec<SystemPlaceEntryDto>,
    seen: &mut BTreeSet<String>,
    devices: &[SystemDeviceEntryDto],
) {
    let _ = devices;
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
fn append_drives_and_mounts(
    places: &mut Vec<SystemPlaceEntryDto>,
    seen: &mut BTreeSet<String>,
    devices: &[SystemDeviceEntryDto],
) {
    let _ = devices;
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
    let Some(appdata) = env::var_os("APPDATA")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
    else {
        return Vec::new();
    };
    let recent_directory = appdata.join("Microsoft").join("Windows").join("Recent");
    collect_recent_paths_from_directory(&recent_directory, limit, MAX_WINDOWS_RECENT_SCAN_ENTRIES)
}

/// Scans at most `max_scan_entries` items inside `recent_directory` and returns the newest `limit` paths.
#[cfg(any(target_os = "windows", test))]
fn collect_recent_paths_from_directory(
    recent_directory: &Path,
    limit: usize,
    max_scan_entries: usize,
) -> Vec<PathBuf> {
    let Ok(entries) = fs::read_dir(recent_directory) else {
        return Vec::new();
    };
    let mut items = Vec::with_capacity(limit.min(max_scan_entries));
    for entry_result in entries.take(max_scan_entries) {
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

/// Decodes one XML entity reference immediately following `&`, returning consumed bytes
/// (including the terminating `;`) and the decoded Unicode scalar value.
#[cfg(target_os = "linux")]
fn decode_xml_entity_prefix(remaining: &str) -> Option<(usize, char)> {
    let semicolon_index = remaining.find(';')?;
    if semicolon_index == 0 || semicolon_index > 16 {
        return None;
    }
    let token = remaining.get(..semicolon_index)?;
    let decoded = match token {
        "amp" => '&',
        "apos" => '\'',
        "gt" => '>',
        "lt" => '<',
        "quot" => '"',
        _ => decode_xml_numeric_entity(token)?,
    };
    Some((semicolon_index + 1, decoded))
}

/// Decodes an XML decimal (`#38`) or hexadecimal (`#x26`) character reference.
#[cfg(target_os = "linux")]
fn decode_xml_numeric_entity(token: &str) -> Option<char> {
    let numeric = token.strip_prefix('#')?;
    let code_point = if let Some(hex) = numeric
        .strip_prefix('x')
        .or_else(|| numeric.strip_prefix('X'))
    {
        if hex.is_empty() || !hex.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return None;
        }
        u32::from_str_radix(hex, 16).ok()?
    } else {
        if numeric.is_empty() || !numeric.bytes().all(|byte| byte.is_ascii_digit()) {
            return None;
        }
        numeric.parse::<u32>().ok()?
    };
    if code_point == 0 {
        return None;
    }
    char::from_u32(code_point)
}

/// Extracts an XML attribute value (`attr="..."` or `attr='...'`) from a bookmark tag slice.
#[cfg(target_os = "linux")]
fn extract_xml_attribute<'a>(tag: &'a str, attribute: &str) -> Option<&'a str> {
    let bytes = tag.as_bytes();
    let mut cursor = 0_usize;
    while cursor < bytes.len() {
        cursor = skip_xml_attribute_separators(bytes, cursor);
        if cursor >= bytes.len() {
            break;
        }
        let (name, after_name) = read_xml_attribute_name(tag, bytes, cursor)?;
        cursor = skip_xml_ascii_whitespace(bytes, after_name);
        if bytes.get(cursor) != Some(&b'=') {
            continue;
        }
        cursor = skip_xml_ascii_whitespace(bytes, cursor + 1);
        let (value, next_cursor) = read_xml_quoted_value(tag, bytes, cursor)?;
        cursor = next_cursor;
        if name == attribute {
            return Some(value);
        }
    }
    None
}

/// Returns true when a Linux mount path belongs to user-visible removable or mounted storage.
#[cfg(target_os = "linux")]
fn is_user_visible_mount(path: &str) -> bool {
    path.starts_with("/mnt/") || path.starts_with("/media/") || path.starts_with("/run/media/")
}

/// Normalizes a place path by collapsing redundant separators and stripping non-root trailing
/// slashes while preserving filesystem roots such as `/` and `C:\`.
fn normalize_place_path(path: &Path) -> PathBuf {
    path.components().collect()
}

/// Parses one `<bookmark ...>` tag fragment from `recently-used.xbel`.
#[cfg(target_os = "linux")]
fn parse_xbel_bookmark_tag(segment: &str) -> Option<(String, PathBuf)> {
    let tag_end = segment.find('>')?;
    let tag = segment.get(..tag_end)?;
    let raw_href = extract_xml_attribute(tag, "href")?;
    let href = unescape_xml_entities(raw_href);
    let raw_file_path = href.strip_prefix("file://")?;
    let decoded = percent_decode_utf8(raw_file_path).ok()?;
    let path = validate_system_path(&decoded).ok()?;
    let sort_key = extract_xml_attribute(tag, "visited")
        .or_else(|| extract_xml_attribute(tag, "modified"))
        .unwrap_or("")
        .to_owned();
    Some((sort_key, path))
}

/// Parses `~/.config/user-dirs.dirs` into normalized absolute directory paths with bounded reads.
fn parse_xdg_user_dirs(home: &Path) -> BTreeMap<String, PathBuf> {
    let xdg_config_home = env::var_os("XDG_CONFIG_HOME").map(PathBuf::from);
    let user_dirs_path = resolve_xdg_user_dirs_path(xdg_config_home.as_deref(), home);
    let Some(bytes) = read_bounded_follow_symlinks(&user_dirs_path, MAX_XDG_METADATA_BYTES) else {
        return BTreeMap::new();
    };
    let Ok(content) = String::from_utf8(bytes) else {
        return BTreeMap::new();
    };
    parse_xdg_user_dirs_content(&content, home)
}

/// Parses `user-dirs.dirs` text into normalized absolute directory paths relative to `home`.
fn parse_xdg_user_dirs_content(content: &str, home: &Path) -> BTreeMap<String, PathBuf> {
    let mut map = BTreeMap::new();
    let normalized_home = normalize_place_path(home);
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
            if suffix.is_empty() {
                normalized_home.clone()
            } else {
                normalized_home.join(suffix)
            }
        } else if unquoted == "$HOME" {
            normalized_home.clone()
        } else {
            PathBuf::from(unquoted)
        };
        if resolved.is_absolute() {
            map.insert(key.trim().to_owned(), normalize_place_path(&resolved));
        }
    }
    map
}

/// Enriches collected places with batched disk space and matching storage device metadata.
fn enrich_places_with_disk_space_and_devices(
    places: &mut [SystemPlaceEntryDto],
    devices: &[SystemDeviceEntryDto],
) {
    let mut devices_by_mount: BTreeMap<String, &SystemDeviceEntryDto> = BTreeMap::new();
    for device in devices {
        if let Some(mount_path) = device.mount_path.as_deref() {
            let normalized = normalize_place_path(Path::new(mount_path))
                .to_string_lossy()
                .into_owned();
            #[cfg(windows)]
            let key = normalized.to_lowercase();
            #[cfg(not(windows))]
            let key = normalized;
            devices_by_mount.insert(key, device);
        }
    }

    let unpopulated_place_paths: Vec<PathBuf> = places
        .iter()
        .filter(|place| {
            #[cfg(windows)]
            let key = place.path.to_lowercase();
            #[cfg(not(windows))]
            let key = place.path.clone();
            !devices_by_mount
                .get(&key)
                .is_some_and(|device| device.total_bytes.is_some() && device.free_bytes.is_some())
        })
        .map(|place| PathBuf::from(&place.path))
        .collect();
    let disk_spaces =
        devices::batch_disk_space_for_paths_with_devices(&unpopulated_place_paths, devices);

    for place in places.iter_mut() {
        if let Some(space) = disk_spaces.get(&place.path) {
            place.total_bytes = Some(space.total_bytes);
            place.free_bytes = Some(space.free_bytes);
            place.available_bytes = Some(space.available_bytes);
            place.fs_type = space.fs_type.clone();
            place.is_read_only = space.is_read_only;
        }

        if place.kind == "drive" || place.kind == "mount" {
            #[cfg(windows)]
            let lookup_key = place.path.to_lowercase();
            #[cfg(not(windows))]
            let lookup_key = place.path.clone();
            if let Some(device) = devices_by_mount.get(&lookup_key) {
                place.device_id = Some(device.device_id.clone());
                place.bus_type = Some(device.bus_type.clone());
                place.volume_label.clone_from(&device.volume_label);
                place.is_removable = device.is_removable;
                place.can_unmount = device.can_unmount;
                place.can_eject = device.can_eject;
                place.is_read_only = place.is_read_only || device.is_read_only;
                if place.fs_type.is_none() {
                    place.fs_type.clone_from(&device.fs_type);
                }
                if place.total_bytes.is_none() {
                    place.total_bytes = device.total_bytes;
                }
                if place.free_bytes.is_none() {
                    place.free_bytes = device.free_bytes;
                }
                if place.available_bytes.is_none() {
                    place.available_bytes = device.available_bytes;
                }
                if place.kind == "drive" && device.volume_label.is_some() && place.path != "/" {
                    place.label.clone_from(&device.label);
                }
            }
        }
    }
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
    let normalized = normalize_place_path(path);
    if !normalized.is_dir() {
        return;
    }
    let path_text = normalized.to_string_lossy().into_owned();
    #[cfg(windows)]
    let deduplication_key = path_text.to_lowercase();
    #[cfg(not(windows))]
    let deduplication_key = path_text.clone();
    if seen.insert(deduplication_key) {
        places.push(SystemPlaceEntryDto {
            available_bytes: None,
            bus_type: None,
            can_eject: false,
            can_unmount: false,
            device_id: None,
            free_bytes: None,
            fs_type: None,
            icon: icon.to_owned(),
            id: id.to_owned(),
            is_read_only: false,
            is_removable: false,
            kind: kind.to_owned(),
            label: label.to_owned(),
            path: path_text,
            total_bytes: None,
            volume_label: None,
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

/// Reads an XML attribute name starting at `start`, returning the name slice and next byte offset.
#[cfg(target_os = "linux")]
fn read_xml_attribute_name<'a>(
    tag: &'a str,
    bytes: &[u8],
    start: usize,
) -> Option<(&'a str, usize)> {
    let mut cursor = start;
    while bytes
        .get(cursor)
        .is_some_and(|&byte| !byte.is_ascii_whitespace() && byte != b'=' && byte != b'/')
    {
        cursor += 1;
    }
    Some((tag.get(start..cursor)?, cursor))
}

/// Reads a single- or double-quoted XML attribute value starting at its opening quote byte.
#[cfg(target_os = "linux")]
fn read_xml_quoted_value<'a>(tag: &'a str, bytes: &[u8], start: usize) -> Option<(&'a str, usize)> {
    let Some(quote @ (b'"' | b'\'')) = bytes.get(start).copied() else {
        return None;
    };
    let value_start = start + 1;
    let relative_end = tag.get(value_start..)?.find(char::from(quote))?;
    let value_end = value_start + relative_end;
    Some((tag.get(value_start..value_end)?, value_end + 1))
}

/// Resolves the current desktop user's home directory from platform environment variables.
fn resolve_home_directory() -> Option<PathBuf> {
    #[cfg(windows)]
    let keys = ["USERPROFILE", "HOME"];
    #[cfg(not(windows))]
    let keys = ["HOME", "USERPROFILE"];

    first_valid_directory_candidate(keys.into_iter().filter_map(env::var_os))
}

/// Resolves Linux XDG `recently-used.xbel` file path, ignoring empty or relative XDG env values.
#[cfg(target_os = "linux")]
fn resolve_linux_xbel_path() -> Option<PathBuf> {
    let xdg_data_home = env::var_os("XDG_DATA_HOME").map(PathBuf::from);
    let home = resolve_home_directory();
    let candidate = resolve_xdg_xbel_candidate(xdg_data_home.as_deref(), home.as_deref())?;
    if candidate.is_file() {
        Some(candidate)
    } else {
        None
    }
}

/// Resolves the `user-dirs.dirs` path from `XDG_CONFIG_HOME` and `home`, ignoring empty or relative values.
fn resolve_xdg_user_dirs_path(xdg_config_home: Option<&Path>, home: &Path) -> PathBuf {
    let config_root = xdg_config_home
        .filter(|path| path.is_absolute())
        .map_or_else(|| home.join(".config"), Path::to_path_buf);
    config_root.join("user-dirs.dirs")
}

/// Resolves the Linux `recently-used.xbel` candidate path from `XDG_DATA_HOME` and `home`,
/// ignoring unset, empty, or relative paths per the XDG Base Directory Specification.
#[cfg(target_os = "linux")]
fn resolve_xdg_xbel_candidate(
    xdg_data_home: Option<&Path>,
    home: Option<&Path>,
) -> Option<PathBuf> {
    let data_home = xdg_data_home
        .filter(|path| path.is_absolute())
        .map(Path::to_path_buf)
        .or_else(|| {
            home.filter(|path| path.is_absolute())
                .map(|home_dir| home_dir.join(".local").join("share"))
        })?;
    Some(data_home.join("recently-used.xbel"))
}

/// Advances `cursor` past ASCII whitespace bytes inside an XML tag slice.
#[cfg(target_os = "linux")]
fn skip_xml_ascii_whitespace(bytes: &[u8], mut cursor: usize) -> usize {
    while bytes.get(cursor).is_some_and(u8::is_ascii_whitespace) {
        cursor += 1;
    }
    cursor
}

/// Advances `cursor` past ASCII whitespace and self-closing `/` bytes between XML attributes.
#[cfg(target_os = "linux")]
fn skip_xml_attribute_separators(bytes: &[u8], mut cursor: usize) -> usize {
    while bytes
        .get(cursor)
        .is_some_and(|&byte| byte.is_ascii_whitespace() || byte == b'/')
    {
        cursor += 1;
    }
    cursor
}

/// Decodes standard XML named (`&amp;`, `&apos;`, `&quot;`, `&lt;`, `&gt;`) and numeric
/// (`&#...;`, `&#x...;`) character references in a single pass without double-unescaping.
#[cfg(target_os = "linux")]
fn unescape_xml_entities(raw: &str) -> Cow<'_, str> {
    if !raw.contains('&') {
        return Cow::Borrowed(raw);
    }
    let mut decoded = String::with_capacity(raw.len());
    let mut cursor = 0_usize;
    while let Some(tail) = raw.get(cursor..) {
        let Some(relative_ampersand) = tail.find('&') else {
            decoded.push_str(tail);
            break;
        };
        decoded.push_str(tail.get(..relative_ampersand).unwrap_or_default());
        let entity_start = cursor + relative_ampersand + 1;
        let remaining = raw.get(entity_start..).unwrap_or_default();
        if let Some((entity_length, replacement)) = decode_xml_entity_prefix(remaining) {
            decoded.push(replacement);
            cursor = entity_start + entity_length;
        } else {
            decoded.push('&');
            cursor = entity_start;
        }
    }
    Cow::Owned(decoded)
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    use super::*;

    static PLACES_TEST_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    #[test]
    fn xdg_user_dirs_and_xbel_resolvers_ignore_empty_and_relative_env_paths() {
        #[cfg(windows)]
        let (home, custom_config, expected_default, expected_custom) = (
            Path::new(r"C:\Users\alice"),
            Path::new(r"C:\custom\config"),
            PathBuf::from(r"C:\Users\alice\.config\user-dirs.dirs"),
            PathBuf::from(r"C:\custom\config\user-dirs.dirs"),
        );
        #[cfg(not(windows))]
        let (home, custom_config, expected_default, expected_custom) = (
            Path::new("/home/alice"),
            Path::new("/custom/config"),
            PathBuf::from("/home/alice/.config/user-dirs.dirs"),
            PathBuf::from("/custom/config/user-dirs.dirs"),
        );

        assert_eq!(
            resolve_xdg_user_dirs_path(Some(Path::new("")), home),
            expected_default,
            "empty XDG_CONFIG_HOME must fall back to $HOME/.config/user-dirs.dirs"
        );
        assert_eq!(
            resolve_xdg_user_dirs_path(Some(Path::new("relative/config")), home),
            expected_default,
            "relative XDG_CONFIG_HOME must fall back to $HOME/.config/user-dirs.dirs"
        );
        assert_eq!(
            resolve_xdg_user_dirs_path(Some(custom_config), home),
            expected_custom
        );

        #[cfg(target_os = "linux")]
        {
            assert_eq!(
                resolve_xdg_xbel_candidate(Some(Path::new("")), Some(home)),
                Some(PathBuf::from("/home/alice/.local/share/recently-used.xbel")),
                "empty XDG_DATA_HOME must fall back to $HOME/.local/share/recently-used.xbel"
            );
            assert_eq!(
                resolve_xdg_xbel_candidate(Some(Path::new("relative/data")), Some(home)),
                Some(PathBuf::from("/home/alice/.local/share/recently-used.xbel")),
                "relative XDG_DATA_HOME must fall back to $HOME/.local/share/recently-used.xbel"
            );
            assert_eq!(
                resolve_xdg_xbel_candidate(
                    Some(Path::new("relative/data")),
                    Some(Path::new("relative/home"))
                ),
                None,
                "relative HOME must not produce a relative xbel path"
            );
            assert_eq!(
                resolve_xdg_xbel_candidate(Some(Path::new("/custom/data")), Some(home)),
                Some(PathBuf::from("/custom/data/recently-used.xbel"))
            );
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn parse_recently_used_xbel_unescapes_xml_entities_and_enforces_attribute_boundaries() {
        let xbel = r#"<?xml version="1.0" encoding="UTF-8"?>
<xbel version="1.0">
  <bookmark href="file:///tmp/R&amp;D/Alice&apos;s%20notes.txt" visited="2026-01-04T12:00:00Z"/>
  <bookmark hrefhref="file:///tmp/wrong.txt" href="file:///tmp/right.txt" visited="2026-01-03T12:00:00Z"/>
  <bookmark title='see href="file:///tmp/fake.txt"' href="file:///tmp/a&quot;b&lt;c&gt;d&#38;e&#x27;f&amp;apos;.txt" visited="2026-01-02T12:00:00Z"/>
</xbel>"#;
        let parsed = parse_recently_used_xbel(xbel, 10);
        assert_eq!(
            parsed,
            vec![
                PathBuf::from("/tmp/R&D/Alice's notes.txt"),
                PathBuf::from("/tmp/right.txt"),
                PathBuf::from("/tmp/a\"b<c>d&e'f&apos;.txt"),
            ]
        );
    }

    #[test]
    fn push_place_if_dir_deduplicates_home_and_xdg_home_with_trailing_slash() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock after epoch")
            .as_nanos();
        let sequence = PLACES_TEST_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let root = std::env::temp_dir().join(format!(
            "stratomicon-places-dedup-{}-{nanos}-{sequence}",
            std::process::id()
        ));
        fs::create_dir_all(&root).expect("create temp root");

        let mut places = Vec::new();
        let mut seen = BTreeSet::new();
        push_place_if_dir(
            &mut places,
            &mut seen,
            "home",
            "home",
            "home",
            "Home",
            &root,
        );

        let disabled_document_dir = root.join("$HOME/".strip_prefix("$HOME/").unwrap_or(""));
        push_place_if_dir(
            &mut places,
            &mut seen,
            "documents",
            "documents",
            "user_dir",
            "Documents",
            &disabled_document_dir,
        );

        assert_eq!(
            places.len(),
            1,
            "disabled XDG dir $HOME/ must deduplicate against Home: {places:?}"
        );

        let xdg_text = "XDG_DOCUMENTS_DIR=\"$HOME/\"\nXDG_DOWNLOAD_DIR=\"$HOME/Downloads/\"\n";
        let overrides = parse_xdg_user_dirs_content(xdg_text, &root);
        assert_eq!(
            overrides.get("XDG_DOCUMENTS_DIR"),
            Some(&root),
            "XDG_DOCUMENTS_DIR=\"$HOME/\" must normalize to home without trailing slash"
        );
        assert_eq!(
            overrides.get("XDG_DOWNLOAD_DIR"),
            Some(&root.join("Downloads")),
            "XDG_DOWNLOAD_DIR trailing slash must be stripped"
        );
        #[cfg(not(windows))]
        assert_eq!(normalize_place_path(Path::new("/")), PathBuf::from("/"));
        #[cfg(windows)]
        assert_eq!(
            normalize_place_path(Path::new(r"C:\")),
            PathBuf::from(r"C:\")
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn collect_recent_paths_from_directory_caps_scanned_entries_and_output_limit() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock after epoch")
            .as_nanos();
        let sequence = PLACES_TEST_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let root = std::env::temp_dir().join(format!(
            "stratomicon-recents-cap-{}-{nanos}-{sequence}",
            std::process::id()
        ));
        fs::create_dir_all(&root).expect("create temp recents dir");
        for index in 0..8_usize {
            fs::write(root.join(format!("item-{index}.lnk")), "lnk").expect("write recent file");
        }

        let scan_capped = collect_recent_paths_from_directory(&root, 10, 3);
        assert_eq!(
            scan_capped.len(),
            3,
            "collect_recent_paths_from_directory must cap directory scan at max_scan_entries"
        );

        let limit_capped =
            collect_recent_paths_from_directory(&root, 2, MAX_WINDOWS_RECENT_SCAN_ENTRIES);
        assert_eq!(
            limit_capped.len(),
            2,
            "collect_recent_paths_from_directory must honor caller limit"
        );

        let _ = fs::remove_dir_all(&root);
    }
}
