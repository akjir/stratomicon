// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Read-only desktop System-FS directory listing, stat, and cancelable recursive search
//! (`system_fs:read`).

use std::cmp::Ordering;
use std::collections::BTreeSet;
#[cfg(unix)]
use std::collections::HashSet;
use std::fs::{self, DirEntry, Metadata};
#[cfg(unix)]
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;

use stratomicon_library::split_file_name_stem_extension;

use crate::error::IpcError;
use crate::fs_open_flags::is_symlink_or_reparse_point;

use super::dto::{
    SystemDirListingDto, SystemDirectorySizeDto, SystemFsEntryDto, SystemFsSearchOptionsDto,
};
use super::jobs::JobProgress;
#[cfg(unix)]
use super::shared::MAX_MEASURE_HARDLINK_TRACK;
use super::shared::{
    build_system_fs_entry, check_not_cancelled, is_hidden_entry_name, open_verified_directory,
    validate_system_path, MapSystemFsIo, VerifiedDirectory, MAX_DIR_ENTRIES, MAX_MEASURE_DIRS,
    MAX_MEASURE_ENTRIES, MAX_SEARCH_RESULTS, MAX_SEARCH_VISITED_DIRS,
};

/// Maximum immediate children inspected inside any single directory during recursive search.
const MAX_SEARCH_ENTRIES_PER_DIR: usize = MAX_DIR_ENTRIES;

/// Mutable counters accumulated during a bounded iterative `measureDirectorySize` walk.
struct MeasureAccumulator {
    directory_count: u64,
    file_count: u64,
    #[cfg(unix)]
    seen_hardlinks: HashSet<(u64, u64)>,
    #[cfg(unix)]
    size_on_disk_bytes: u64,
    symlink_count: u64,
    total_bytes: u64,
    truncated: bool,
    unreadable_count: u64,
    visited_entries: usize,
}

impl MeasureAccumulator {
    /// Creates a zeroed folder measurement accumulator.
    fn new() -> Self {
        Self {
            directory_count: 0,
            file_count: 0,
            #[cfg(unix)]
            seen_hardlinks: HashSet::new(),
            #[cfg(unix)]
            size_on_disk_bytes: 0,
            symlink_count: 0,
            total_bytes: 0,
            truncated: false,
            unreadable_count: 0,
            visited_entries: 0,
        }
    }
}

/// Immutable bounds and cancellation state shared across `measure_directory_size` directories.
struct MeasureContext<'a> {
    cancel_flag: &'a AtomicBool,
    max_dirs: usize,
    max_entries: usize,
}

/// Immutable parameters shared across directories visited by `search_directory`.
struct SearchContext<'a> {
    cancel_flag: &'a AtomicBool,
    extensions: &'a BTreeSet<String>,
    include_hidden: bool,
    max_entries_per_dir: usize,
    max_results: usize,
    max_visited_dirs: usize,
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

/// Recursively measures directory byte totals and item counts without following symlinks.
///
/// # Errors
///
/// Returns [`IpcError`] when `raw_root` is invalid, missing, a symlink/non-directory, unreadable,
/// or cancelled via `cancel_flag`.
pub(super) fn measure_directory_size(
    raw_root: &str,
    cancel_flag: &AtomicBool,
) -> Result<SystemDirectorySizeDto, IpcError> {
    measure_directory_size_with_limits(raw_root, cancel_flag, MAX_MEASURE_DIRS, MAX_MEASURE_ENTRIES)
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
    progress: &mut JobProgress,
) -> Result<Vec<SystemFsEntryDto>, IpcError> {
    search_directory_with_limits(
        raw_root,
        options,
        cancel_flag,
        MAX_SEARCH_VISITED_DIRS,
        MAX_SEARCH_ENTRIES_PER_DIR,
        progress,
    )
}

/// Performs a bounded recursive search under explicit visited-directory and per-directory entry caps.
fn search_directory_with_limits(
    raw_root: &str,
    options: &SystemFsSearchOptionsDto,
    cancel_flag: &AtomicBool,
    max_visited_dirs: usize,
    max_entries_per_dir: usize,
    progress: &mut JobProgress,
) -> Result<Vec<SystemFsEntryDto>, IpcError> {
    let root = validate_system_path(raw_root)?;
    if !root.is_dir() {
        return Err(IpcError::SystemFsNotFound);
    }

    progress.begin_running(None, None);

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
        max_entries_per_dir,
        max_results,
        max_visited_dirs,
        query_lower: &query_lower,
    };

    let mut stack = vec![root];
    let mut results = Vec::new();
    let mut visited_directories = 0_usize;

    while let Some(current_directory) = stack.pop() {
        check_not_cancelled(cancel_flag)?;
        visited_directories = visited_directories.saturating_add(1);
        if visited_directories > max_visited_dirs || results.len() >= max_results {
            break;
        }
        scan_search_directory(
            &current_directory,
            &search_context,
            visited_directories,
            &mut stack,
            &mut results,
            progress,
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
    visited_directories: usize,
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
            if visited_directories.saturating_add(stack.len()) < search_context.max_visited_dirs {
                stack.push(path.clone());
            }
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

/// Performs a bounded recursive size measurement under explicit directory and entry caps.
fn measure_directory_size_with_limits(
    raw_root: &str,
    cancel_flag: &AtomicBool,
    max_dirs: usize,
    max_entries: usize,
) -> Result<SystemDirectorySizeDto, IpcError> {
    let root = validate_system_path(raw_root)?;
    check_not_cancelled(cancel_flag)?;
    let root_verified = open_verified_directory(&root)?;
    let root_read_dir = root_verified.read_dir()?;

    let measure_context = MeasureContext {
        cancel_flag,
        max_dirs,
        max_entries,
    };
    let mut accumulator = MeasureAccumulator::new();
    let mut stack = Vec::new();
    let mut visited_dirs = 1_usize;

    scan_measure_directory_entries(
        &root_verified,
        root_read_dir,
        &measure_context,
        visited_dirs,
        &mut stack,
        &mut accumulator,
    )?;

    while let Some(current_directory) = stack.pop() {
        check_not_cancelled(cancel_flag)?;
        if accumulator.visited_entries >= max_entries || visited_dirs >= max_dirs {
            accumulator.truncated = true;
            break;
        }
        visited_dirs = visited_dirs.saturating_add(1);
        let Ok(verified_directory) = open_verified_directory(&current_directory) else {
            accumulator.unreadable_count = accumulator.unreadable_count.saturating_add(1);
            continue;
        };
        let Ok(read_dir) = verified_directory.read_dir() else {
            accumulator.unreadable_count = accumulator.unreadable_count.saturating_add(1);
            continue;
        };
        scan_measure_directory_entries(
            &verified_directory,
            read_dir,
            &measure_context,
            visited_dirs,
            &mut stack,
            &mut accumulator,
        )?;
    }

    #[cfg(unix)]
    let size_on_disk_bytes = Some(accumulator.size_on_disk_bytes);
    #[cfg(not(unix))]
    let size_on_disk_bytes = None;

    Ok(SystemDirectorySizeDto {
        directory_count: accumulator.directory_count,
        file_count: accumulator.file_count,
        path: root.to_string_lossy().into_owned(),
        size_on_disk_bytes,
        symlink_count: accumulator.symlink_count,
        total_bytes: accumulator.total_bytes,
        truncated: accumulator.truncated,
        unreadable_count: accumulator.unreadable_count,
    })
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

/// Accumulates logical and allocated disk bytes for one regular file, deduplicating Unix hard links.
#[cfg(unix)]
fn record_measured_file_bytes(metadata: &Metadata, accumulator: &mut MeasureAccumulator) {
    if metadata.nlink() > 1 {
        let inode_key = (metadata.dev(), metadata.ino());
        if accumulator.seen_hardlinks.contains(&inode_key) {
            return;
        }
        if accumulator.seen_hardlinks.len() < MAX_MEASURE_HARDLINK_TRACK {
            accumulator.seen_hardlinks.insert(inode_key);
        }
    }
    accumulator.total_bytes = accumulator.total_bytes.saturating_add(metadata.len());
    accumulator.size_on_disk_bytes = accumulator
        .size_on_disk_bytes
        .saturating_add(metadata.blocks().saturating_mul(512));
}

/// Accumulates logical byte totals for one regular file on non-Unix platforms.
#[cfg(not(unix))]
fn record_measured_file_bytes(metadata: &Metadata, accumulator: &mut MeasureAccumulator) {
    accumulator.total_bytes = accumulator.total_bytes.saturating_add(metadata.len());
}

/// Scans immediate entries of one verified directory during `measureDirectorySize`.
fn scan_measure_directory_entries(
    verified_directory: &VerifiedDirectory,
    read_dir: fs::ReadDir,
    measure_context: &MeasureContext<'_>,
    visited_dirs: usize,
    stack: &mut Vec<PathBuf>,
    accumulator: &mut MeasureAccumulator,
) -> Result<(), IpcError> {
    for entry_result in read_dir {
        check_not_cancelled(measure_context.cancel_flag)?;
        if accumulator.visited_entries >= measure_context.max_entries {
            accumulator.truncated = true;
            break;
        }
        let Ok(entry) = entry_result else {
            accumulator.unreadable_count = accumulator.unreadable_count.saturating_add(1);
            continue;
        };
        accumulator.visited_entries = accumulator.visited_entries.saturating_add(1);
        let file_name = entry.file_name();
        let child_io_path = verified_directory.child_io_path(&file_name);
        let Ok(metadata) = fs::symlink_metadata(&child_io_path) else {
            accumulator.unreadable_count = accumulator.unreadable_count.saturating_add(1);
            continue;
        };
        if is_symlink_or_reparse_point(&metadata) {
            accumulator.symlink_count = accumulator.symlink_count.saturating_add(1);
        } else if metadata.is_dir() {
            accumulator.directory_count = accumulator.directory_count.saturating_add(1);
            if visited_dirs.saturating_add(stack.len()) < measure_context.max_dirs {
                stack.push(verified_directory.child_logical_path(&file_name));
            } else {
                accumulator.truncated = true;
            }
        } else if metadata.is_file() {
            accumulator.file_count = accumulator.file_count.saturating_add(1);
            record_measured_file_bytes(&metadata, accumulator);
        }
    }
    Ok(())
}

/// Scans immediate children of one directory for `search_directory` without following symlinks.
fn scan_search_directory(
    directory: &Path,
    search_context: &SearchContext<'_>,
    visited_directories: usize,
    stack: &mut Vec<PathBuf>,
    results: &mut Vec<SystemFsEntryDto>,
    progress: &mut JobProgress,
) -> Result<(), IpcError> {
    let Ok(read_dir) = fs::read_dir(directory) else {
        return Ok(());
    };
    let mut scanned_entries = 0_usize;
    for item_result in read_dir {
        check_not_cancelled(search_context.cancel_flag)?;
        if results.len() >= search_context.max_results
            || scanned_entries >= search_context.max_entries_per_dir
        {
            break;
        }
        scanned_entries = scanned_entries.saturating_add(1);
        progress.advance_items(1, Some(directory));
        let Ok(item) = item_result else {
            continue;
        };
        inspect_search_entry(&item, search_context, visited_directories, stack, results);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    use super::*;

    static READ_OPS_TEST_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    fn unique_read_temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let sequence = READ_OPS_TEST_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!(
            "stratomicon-read-ops-{label}-{}-{nanos}-{sequence}",
            std::process::id()
        ));
        fs::create_dir_all(&path).expect("create temp dir");
        path
    }

    #[test]
    fn search_directory_bounds_queued_subdirectories_and_per_directory_scanned_entries() {
        let root = unique_read_temp_dir("search-bounds");
        for index in 0..8_usize {
            let child_dir = root.join(format!("dir-{index}"));
            fs::create_dir_all(&child_dir).expect("create child dir");
            fs::write(child_dir.join("needle.txt"), "hit").expect("write child hit");
        }

        let cancel = AtomicBool::new(false);
        let extensions = BTreeSet::new();
        let search_context = SearchContext {
            cancel_flag: &cancel,
            extensions: &extensions,
            include_hidden: false,
            max_entries_per_dir: 100,
            max_results: 100,
            max_visited_dirs: 3,
            query_lower: "needle",
        };
        let mut stack = Vec::new();
        let mut results = Vec::new();
        scan_search_directory(
            &root,
            &search_context,
            1,
            &mut stack,
            &mut results,
            &mut JobProgress::disabled(),
        )
        .expect("scan root with visited_dirs cap");
        assert_eq!(
            stack.len(),
            2,
            "stack pushes must stop once visited_directories + stack.len() reaches max_visited_dirs"
        );

        let bounded_hits = search_directory_with_limits(
            root.to_str().expect("utf8 root"),
            &SystemFsSearchOptionsDto {
                extensions: Vec::new(),
                include_hidden: false,
                job_id: None,
                max_results: Some(100),
                query: "needle".to_owned(),
            },
            &cancel,
            3,
            100,
            &mut JobProgress::disabled(),
        )
        .expect("bounded dir search");
        assert_eq!(
            bounded_hits.len(),
            2,
            "only root + 2 queued subdirectories should be visited under max_visited_dirs = 3"
        );

        // Verify per-directory scanned entry cap stops scanning large flat directories.
        let flat = root.join("flat");
        fs::create_dir_all(&flat).expect("create flat dir");
        for index in 0..10_usize {
            fs::write(flat.join(format!("match-{index}.txt")), "x").expect("write flat file");
        }
        let per_dir_hits = search_directory_with_limits(
            flat.to_str().expect("utf8 flat"),
            &SystemFsSearchOptionsDto {
                extensions: Vec::new(),
                include_hidden: false,
                job_id: None,
                max_results: Some(100),
                query: "match".to_owned(),
            },
            &cancel,
            10,
            4,
            &mut JobProgress::disabled(),
        )
        .expect("bounded per-dir scan");
        assert_eq!(
            per_dir_hits.len(),
            4,
            "scan_search_directory must stop after max_entries_per_dir entries"
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn measure_directory_size_counts_nested_hidden_symlinks_caps_and_cancellation() {
        let root = unique_read_temp_dir("measure-size");
        let nested = root.join("nested");
        let hidden_dir = root.join(".hidden");
        fs::create_dir_all(&nested).expect("create nested dir");
        fs::create_dir_all(&hidden_dir).expect("create hidden dir");

        let file_a = root.join("alpha.bin");
        let file_b = nested.join("beta.bin");
        let hidden_file = hidden_dir.join(".secret.bin");
        fs::write(&file_a, vec![b'a'; 1_000]).expect("write alpha");
        fs::write(&file_b, vec![b'b'; 2_500]).expect("write beta");
        fs::write(&hidden_file, vec![b'c'; 500]).expect("write hidden");

        #[cfg(unix)]
        let outside = unique_read_temp_dir("measure-outside");
        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;

            fs::write(outside.join("huge.bin"), vec![b'x'; 50_000]).expect("write outside");
            symlink(&outside, root.join("outside-link")).expect("create dir symlink");
            symlink(&file_a, nested.join("file-link")).expect("create file symlink");
            fs::hard_link(&file_a, nested.join("alpha-hardlink.bin")).expect("create hardlink");
        }

        let cancel = AtomicBool::new(false);
        let summary = measure_directory_size(root.to_str().expect("utf8 root"), &cancel)
            .expect("measure directory size");
        assert_eq!(summary.directory_count, 2, "must count nested and .hidden");
        assert_eq!(
            summary.total_bytes, 4_000,
            "logical bytes must include hidden files, skip symlinks, and deduplicate Unix hard links"
        );
        assert!(!summary.truncated);
        assert_eq!(summary.unreadable_count, 0);
        #[cfg(unix)]
        {
            assert_eq!(summary.file_count, 4, "must count both hard-linked entries");
            assert_eq!(
                summary.symlink_count, 2,
                "must count symlinks without following"
            );
            assert!(summary.size_on_disk_bytes.is_some());
        }
        #[cfg(not(unix))]
        {
            assert_eq!(summary.file_count, 3);
            assert_eq!(summary.size_on_disk_bytes, None);
        }

        // Verify entry and directory cap truncation without failing.
        let entry_capped =
            measure_directory_size_with_limits(root.to_str().expect("utf8 root"), &cancel, 100, 2)
                .expect("entry-capped measurement");
        assert!(
            entry_capped.truncated,
            "measurement hitting max_entries must report truncated = true"
        );

        let dir_capped =
            measure_directory_size_with_limits(root.to_str().expect("utf8 root"), &cancel, 1, 100)
                .expect("dir-capped measurement");
        assert!(
            dir_capped.truncated,
            "measurement hitting max_dirs must report truncated = true"
        );

        // Verify cancellation aborts with SystemFsJobCancelled.
        let cancelled = AtomicBool::new(true);
        assert!(matches!(
            measure_directory_size(root.to_str().expect("utf8 root"), &cancelled),
            Err(IpcError::SystemFsJobCancelled)
        ));

        // Verify non-directory and root symlink are rejected with SystemFsInvalidPath.
        assert!(matches!(
            measure_directory_size(file_a.to_str().expect("utf8 file"), &cancel),
            Err(IpcError::SystemFsInvalidPath)
        ));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;

            // Verify an unreadable nested directory increments unreadable_count without failing.
            let locked_sub = root.join("locked-sub");
            fs::create_dir(&locked_sub).expect("create locked-sub");
            fs::write(locked_sub.join("inside.bin"), b"1234").expect("write locked child");
            fs::set_permissions(&locked_sub, fs::Permissions::from_mode(0o000))
                .expect("chmod 0o000 locked-sub");
            let with_locked = measure_directory_size(root.to_str().expect("utf8 root"), &cancel)
                .expect("measurement must tolerate unreadable child dir");
            fs::set_permissions(&locked_sub, fs::Permissions::from_mode(0o755))
                .expect("restore locked-sub permissions");
            // When running as non-root, locked-sub is unreadable and counted in unreadable_count.
            if with_locked.unreadable_count > 0 {
                assert_eq!(with_locked.unreadable_count, 1);
            }

            let root_link = root.join("outside-link");
            assert!(matches!(
                measure_directory_size(root_link.to_str().expect("utf8 link"), &cancel),
                Err(IpcError::SystemFsInvalidPath)
            ));
            let _ = fs::remove_dir_all(&outside);
        }
        assert!(matches!(
            measure_directory_size(
                root.join("missing").to_str().expect("utf8 missing"),
                &cancel
            ),
            Err(IpcError::SystemFsNotFound)
        ));

        let _ = fs::remove_dir_all(&root);
    }
}
