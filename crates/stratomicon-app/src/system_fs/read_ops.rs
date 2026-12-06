// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Read-only desktop System-FS operations: places, bounded directory listings, stat,
//! cancelable recursive search, and OS recent files (`system_fs:read`).

use std::collections::{BTreeMap, BTreeSet};
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;

use stratomicon_library::percent_decode_utf8;

use crate::dto::{
    SystemDirListingDto, SystemFsEntryDto, SystemFsSearchOptionsDto, SystemPlaceEntryDto,
};
use crate::error::IpcError;

use super::shared::{
    build_system_fs_entry, check_not_cancelled, validate_system_path, MapSystemFsIo,
    MAX_DIR_ENTRIES, MAX_RECENTS, MAX_SEARCH_RESULTS, MAX_SEARCH_VISITED_DIRS,
};

/// Maximum bytes read from `recently-used.xbel` or `user-dirs.dirs` metadata files (8 MiB).
const MAX_XDG_METADATA_BYTES: usize = 8 * 1024 * 1024;

/// Lists immediate children of `raw_path`, bounded by [`MAX_DIR_ENTRIES`] and sorted folders-first.
///
/// # Errors
///
/// Returns [`IpcError`] when `raw_path` is invalid, missing, not a directory, or unreadable.
pub(super) fn list_directory(
    raw_path: &str,
    include_hidden: bool,
) -> Result<SystemDirListingDto, IpcError> {
    let directory = validate_system_path(raw_path)?;
    let metadata = fs::metadata(&directory).map_sysfs_io()?;
    if !metadata.is_dir() {
        return Err(IpcError::SystemFsInvalidPath);
    }

    let read_dir = fs::read_dir(&directory).map_sysfs_io()?;
    let mut entries = Vec::new();
    let mut truncated = false;

    for item_result in read_dir {
        let Ok(item) = item_result else {
            continue;
        };
        let Ok(entry) = build_system_fs_entry(&item.path(), true) else {
            continue;
        };
        if !include_hidden && entry.is_hidden {
            continue;
        }
        if entries.len() >= MAX_DIR_ENTRIES {
            truncated = true;
            break;
        }
        entries.push(entry);
    }

    entries.sort_by(compare_entries_dirs_first);
    let parent_path = directory
        .parent()
        .map(|parent| parent.to_string_lossy().into_owned());

    Ok(SystemDirListingDto {
        entries,
        parent_path,
        path: directory.to_string_lossy().into_owned(),
        truncated,
    })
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

/// Immutable parameters shared across directories visited by `search_directory`.
struct SearchContext<'a> {
    cancel_flag: &'a AtomicBool,
    extensions: &'a BTreeSet<String>,
    include_hidden: bool,
    max_results: usize,
    query_lower: &'a str,
}

/// Performs a bounded, cancelable, non-symlink-following recursive search under `raw_root`.
///
/// # Errors
///
/// Returns [`IpcError`] when `raw_root` is invalid, missing, or cancelled via `cancel_flag`.
pub(super) fn search_directory(
    raw_root: &str,
    options: &SystemFsSearchOptionsDto,
    cancel_flag: &AtomicBool,
) -> Result<Vec<SystemFsEntryDto>, IpcError> {
    let root = validate_system_path(raw_root)?;
    if !root.is_dir() {
        return Err(IpcError::SystemFsNotFound);
    }

    let query_lower = options.query.trim().to_ascii_lowercase();
    let normalized_extensions = normalize_extension_filters(&options.extensions);
    let max_results = options
        .max_results
        .unwrap_or(500)
        .clamp(1, MAX_SEARCH_RESULTS);
    let search_context = SearchContext {
        cancel_flag,
        extensions: &normalized_extensions,
        include_hidden: options.include_hidden,
        max_results,
        query_lower: &query_lower,
    };

    let mut stack = vec![root];
    let mut results = Vec::new();
    let mut visited_dirs = 0_usize;

    while let Some(current_dir) = stack.pop() {
        check_not_cancelled(cancel_flag)?;
        visited_dirs = visited_dirs.saturating_add(1);
        if visited_dirs > MAX_SEARCH_VISITED_DIRS || results.len() >= max_results {
            break;
        }
        scan_search_directory(&current_dir, &search_context, &mut stack, &mut results)?;
    }

    results.sort_by(compare_entries_dirs_first);
    Ok(results)
}

/// Returns normalized metadata for one OS path without following symlinks.
///
/// # Errors
///
/// Returns [`IpcError`] when `raw_path` is invalid, missing, or unreadable.
pub(super) fn stat_path(raw_path: &str) -> Result<SystemFsEntryDto, IpcError> {
    let path = validate_system_path(raw_path)?;
    build_system_fs_entry(&path, true)
}

/// Appends Linux root and removable/local mount points from `/proc/mounts`.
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
    let Ok(raw_mounts) = fs::read_to_string("/proc/mounts") else {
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
    for (id, xdg_key, icon, label, fallback_dir) in standard {
        let candidate = xdg_overrides
            .get(xdg_key)
            .cloned()
            .unwrap_or_else(|| home.join(fallback_dir));
        push_place_if_dir(places, seen, id, icon, "user_dir", label, &candidate);
    }
}

/// Collects recent file paths on Linux from XDG `recently-used.xbel`.
#[cfg(target_os = "linux")]
fn collect_recent_paths(limit: usize) -> Vec<PathBuf> {
    let Some(xbel_path) = resolve_linux_xbel_path() else {
        return Vec::new();
    };
    let Ok(bytes) = fs::read(&xbel_path) else {
        return Vec::new();
    };
    if bytes.len() > MAX_XDG_METADATA_BYTES {
        return Vec::new();
    }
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
    let recent_dir = PathBuf::from(appdata)
        .join("Microsoft")
        .join("Windows")
        .join("Recent");
    let Ok(entries) = fs::read_dir(recent_dir) else {
        return Vec::new();
    };
    let mut items = Vec::new();
    for entry_result in entries {
        let Ok(entry) = entry_result else {
            continue;
        };
        let modified = entry.metadata().ok().and_then(|meta| meta.modified().ok());
        items.push((modified, entry.path()));
    }
    items.sort_by(|left, right| right.0.cmp(&left.0));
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

/// Sorts directories before files, then case-insensitively by entry name.
fn compare_entries_dirs_first(
    left: &SystemFsEntryDto,
    right: &SystemFsEntryDto,
) -> std::cmp::Ordering {
    right
        .is_dir
        .cmp(&left.is_dir)
        .then_with(|| {
            left.name
                .to_ascii_lowercase()
                .cmp(&right.name.to_ascii_lowercase())
        })
        .then_with(|| left.name.cmp(&right.name))
}

/// Decodes standard octal space escapes (`\040`) appearing in `/proc/mounts` paths.
#[cfg(target_os = "linux")]
fn decode_proc_mount_path(raw: &str) -> String {
    raw.replace("\\040", " ")
        .replace("\\011", "\t")
        .replace("\\134", "\\")
}

/// Extracts an XML attribute value (`attr="..."`) from a single bookmark tag slice.
#[cfg(target_os = "linux")]
fn extract_xml_attribute<'a>(tag: &'a str, attribute: &str) -> Option<&'a str> {
    let needle = format!("{attribute}=\"");
    let start = tag.find(&needle)?.saturating_add(needle.len());
    let rest = tag.get(start..)?;
    let end = rest.find('"')?;
    rest.get(..end)
}

/// Returns true when a Linux mount path belongs to user-visible removable or mounted storage.
#[cfg(target_os = "linux")]
fn is_user_visible_mount(path: &str) -> bool {
    path.starts_with("/mnt/") || path.starts_with("/media/") || path.starts_with("/run/media/")
}

/// Returns true when `entry` matches both the substring query and optional extension allowlist.
fn matches_search_criteria(
    entry: &SystemFsEntryDto,
    query_lower: &str,
    extensions: &BTreeSet<String>,
) -> bool {
    if !query_lower.is_empty() && !entry.name.to_ascii_lowercase().contains(query_lower) {
        return false;
    }
    if !extensions.is_empty() && (entry.is_dir || !extensions.contains(&entry.extension)) {
        return false;
    }
    true
}

/// Normalizes caller extension filters by trimming whitespace, leading dots, and lowercasing.
fn normalize_extension_filters(raw_extensions: &[String]) -> BTreeSet<String> {
    let mut normalized = BTreeSet::new();
    for raw in raw_extensions {
        let cleaned = raw.trim().trim_start_matches('.').to_ascii_lowercase();
        if !cleaned.is_empty() {
            normalized.insert(cleaned);
        }
    }
    normalized
}

/// Parses Linux `recently-used.xbel` bookmark tags into existing local paths ordered newest first.
#[cfg(target_os = "linux")]
pub(super) fn parse_recently_used_xbel(content: &str, limit: usize) -> Vec<PathBuf> {
    let mut parsed: Vec<(String, PathBuf)> = Vec::new();
    for segment in content.split("<bookmark ").skip(1) {
        let Some(tag_end) = segment.find('>') else {
            continue;
        };
        let Some(tag) = segment.get(..tag_end) else {
            continue;
        };
        let Some(href) = extract_xml_attribute(tag, "href") else {
            continue;
        };
        let Some(raw_file_path) = href.strip_prefix("file://") else {
            continue;
        };
        let Ok(decoded) = percent_decode_utf8(raw_file_path) else {
            continue;
        };
        let Ok(path) = validate_system_path(&decoded) else {
            continue;
        };
        let sort_key = extract_xml_attribute(tag, "visited")
            .or_else(|| extract_xml_attribute(tag, "modified"))
            .unwrap_or("")
            .to_owned();
        parsed.push((sort_key, path));
    }
    parsed.sort_by(|left, right| right.0.cmp(&left.0));
    parsed
        .into_iter()
        .take(limit.saturating_mul(2))
        .map(|(_, path)| path)
        .collect()
}

/// Parses `~/.config/user-dirs.dirs` into resolved absolute directory paths on Linux.
fn parse_xdg_user_dirs(home: &Path) -> BTreeMap<String, PathBuf> {
    let mut map = BTreeMap::new();
    let config_root =
        env::var_os("XDG_CONFIG_HOME").map_or_else(|| home.join(".config"), PathBuf::from);
    let Ok(bytes) = fs::read(config_root.join("user-dirs.dirs")) else {
        return map;
    };
    if bytes.len() > MAX_XDG_METADATA_BYTES {
        return map;
    }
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

/// Resolves the current desktop user's home directory from platform environment variables.
fn resolve_home_directory() -> Option<PathBuf> {
    env::var_os("HOME")
        .or_else(|| env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .filter(|path| path.is_absolute() && path.is_dir())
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

/// Scans immediate children of one directory for `search_directory` without following symlinks.
fn scan_search_directory(
    directory: &Path,
    search_context: &SearchContext<'_>,
    stack: &mut Vec<PathBuf>,
    results: &mut Vec<SystemFsEntryDto>,
) -> Result<(), IpcError> {
    let Ok(read_dir) = fs::read_dir(directory) else {
        return Ok(());
    };
    for item_result in read_dir {
        check_not_cancelled(search_context.cancel_flag)?;
        if results.len() >= search_context.max_results {
            break;
        }
        let Ok(item) = item_result else {
            continue;
        };
        let path = item.path();
        let Ok(entry) = build_system_fs_entry(&path, false) else {
            continue;
        };
        if !search_context.include_hidden && entry.is_hidden {
            continue;
        }
        if entry.is_dir && !entry.is_symlink {
            stack.push(path);
        }
        if matches_search_criteria(
            &entry,
            search_context.query_lower,
            search_context.extensions,
        ) {
            results.push(entry);
        }
    }
    Ok(())
}
