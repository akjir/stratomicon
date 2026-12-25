// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Read-only desktop System-FS directory listing, stat, and cancelable recursive search
//! (`system_fs:read`).

use std::cmp::Ordering;
use std::collections::BTreeSet;
use std::fs::{self, DirEntry};
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;

use stratomicon_library::split_file_name_stem_extension;

use crate::error::IpcError;

use super::dto::{SystemDirListingDto, SystemFsEntryDto, SystemFsSearchOptionsDto};
use super::shared::{
    build_system_fs_entry, check_not_cancelled, is_hidden_entry_name, validate_system_path,
    MapSystemFsIo, MAX_DIR_ENTRIES, MAX_SEARCH_RESULTS, MAX_SEARCH_VISITED_DIRS,
};

/// Immutable parameters shared across directories visited by `search_directory`.
struct SearchContext<'a> {
    cancel_flag: &'a AtomicBool,
    extensions: &'a BTreeSet<String>,
    include_hidden: bool,
    max_results: usize,
    query_lower: &'a str,
}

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
        if !include_hidden && is_hidden_entry_name(&item.file_name()) {
            continue;
        }
        let Ok(entry) = build_system_fs_entry(&item.path(), false) else {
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

    entries.sort_unstable_by(compare_entries_dirs_first);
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
    let mut visited_directories = 0_usize;

    while let Some(current_directory) = stack.pop() {
        check_not_cancelled(cancel_flag)?;
        visited_directories = visited_directories.saturating_add(1);
        if visited_directories > MAX_SEARCH_VISITED_DIRS || results.len() >= max_results {
            break;
        }
        scan_search_directory(
            &current_directory,
            &search_context,
            &mut stack,
            &mut results,
        )?;
    }

    results.sort_unstable_by(compare_entries_dirs_first);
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

/// Compares two strings ASCII case-insensitively without allocating temporary lowercase strings.
fn cmp_ascii_case_insensitive(left: &str, right: &str) -> Ordering {
    for (left_byte, right_byte) in left.bytes().zip(right.bytes()) {
        let ordering = left_byte
            .to_ascii_lowercase()
            .cmp(&right_byte.to_ascii_lowercase());
        if ordering != Ordering::Equal {
            return ordering;
        }
    }
    left.len().cmp(&right.len())
}

/// Sorts directories before files, then ASCII case-insensitively by entry name without allocations.
fn compare_entries_dirs_first(left: &SystemFsEntryDto, right: &SystemFsEntryDto) -> Ordering {
    right
        .is_dir
        .cmp(&left.is_dir)
        .then_with(|| cmp_ascii_case_insensitive(&left.name, &right.name))
        .then_with(|| left.name.cmp(&right.name))
}

/// Returns true when `haystack` contains lowercase `needle_lower` ASCII case-insensitively.
fn contains_ascii_case_insensitive(haystack: &str, needle_lower: &str) -> bool {
    let needle_bytes = needle_lower.as_bytes();
    if needle_bytes.is_empty() {
        return true;
    }
    haystack
        .as_bytes()
        .windows(needle_bytes.len())
        .any(|window| window.eq_ignore_ascii_case(needle_bytes))
}

/// Evaluates one directory child during recursive search, pruning before metadata hydration.
fn inspect_search_entry(
    item: &DirEntry,
    search_context: &SearchContext<'_>,
    stack: &mut Vec<PathBuf>,
    results: &mut Vec<SystemFsEntryDto>,
) {
    let file_name = item.file_name();
    if !search_context.include_hidden && is_hidden_entry_name(&file_name) {
        return;
    }
    let Ok(file_type) = item.file_type() else {
        return;
    };
    let is_symlink = file_type.is_symlink();
    let is_dir = !is_symlink && file_type.is_dir();
    let path = item.path();

    if is_dir {
        if search_context.include_hidden || !is_windows_hidden_entry(&path) {
            stack.push(path.clone());
        } else {
            return;
        }
    }

    let name_text = file_name.to_string_lossy();
    if !matches_raw_search_criteria(
        &name_text,
        is_dir,
        search_context.query_lower,
        search_context.extensions,
    ) {
        return;
    }
    let Ok(entry) = build_system_fs_entry(&path, false) else {
        return;
    };
    if !search_context.include_hidden && entry.is_hidden {
        return;
    }
    results.push(entry);
}

/// Returns true when a path carries the Windows hidden attribute (always false on Unix).
#[cfg(windows)]
fn is_windows_hidden_entry(path: &Path) -> bool {
    use std::os::windows::fs::MetadataExt;

    const FILE_ATTRIBUTE_HIDDEN: u32 = 0x2;
    fs::symlink_metadata(path)
        .is_ok_and(|metadata| (metadata.file_attributes() & FILE_ATTRIBUTE_HIDDEN) != 0)
}

/// Returns false for Windows hidden attribute checks on non-Windows targets.
#[cfg(not(windows))]
const fn is_windows_hidden_entry(_path: &Path) -> bool {
    false
}

/// Checks filename substring and optional extension allowlist before running `symlink_metadata`.
fn matches_raw_search_criteria(
    file_name: &str,
    is_dir: bool,
    query_lower: &str,
    extensions: &BTreeSet<String>,
) -> bool {
    if !query_lower.is_empty() && !contains_ascii_case_insensitive(file_name, query_lower) {
        return false;
    }
    if extensions.is_empty() {
        return true;
    }
    if is_dir {
        return false;
    }
    let (_, extension_with_dot) = split_file_name_stem_extension(file_name);
    let extension = extension_with_dot.trim_start_matches('.');
    if extension.is_empty() {
        return false;
    }
    extensions
        .iter()
        .any(|allowed| allowed.eq_ignore_ascii_case(extension))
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
        inspect_search_entry(&item, search_context, stack, results);
    }
    Ok(())
}
