// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! OS-specific directory traversal, watch attachment, symlink/reparse checks, and ancestor-safe
//! bounded file hashing for the desktop live vault filesystem watcher.

#[cfg(not(windows))]
use std::collections::BTreeMap;
use std::collections::BTreeSet;
use std::fs::{self, Metadata, OpenOptions};
use std::io::Read;
#[cfg(unix)]
use std::os::unix::fs::MetadataExt;
use std::path::{Component, Path, PathBuf};

use notify::{RecommendedWatcher, RecursiveMode, Watcher};
use stratomicon_core::{
    VaultWatchTarget, MAX_EXTERNAL_INCREMENTAL_BATCH_PATHS, MAX_SETTINGS_SCOPES,
    MAX_SYNCED_SETTINGS_FILE_BYTES, VAULT_SHARED_PLUGIN_SETTINGS_SUBDIRECTORY,
    VAULT_SHARED_SETTINGS_FILE_NAME, VAULT_SHARED_SETTINGS_SUBDIRECTORY,
};
use stratomicon_library::{encode_hex_lower, PathExclusionSet, Sha256};

use crate::fs_open_flags::{apply_nofollow_nonblock_open_flags, is_symlink_or_reparse_point};

/// Maximum file bytes hashed off-lock when verifying a self-echo revision against live disk bytes.
pub(super) const MAX_ECHO_HASH_BYTES: u64 = 16 * 1024 * 1024;

/// Maximum subdirectories scanned when seeding known folders off-lock.
pub(super) const MAX_SUBTREE_SCAN_DIRS: usize = 50_000;

/// Maximum non-recursive `inotify` directory watches attached on Linux per open vault.
#[cfg(not(windows))]
pub(super) const MAX_VAULT_WATCH_DIRS: usize = 8_192;

/// Classification of one Linux `inotify` watch attachment error.
#[cfg(not(windows))]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) struct LinuxWatchErrorAction {
    /// True when the error indicates incomplete watching that requires degraded focus catch-up.
    pub(super) marks_degraded: bool,
    /// True when the watch loop must stop immediately (global kernel `MaxFilesWatch` exhaustion).
    pub(super) stop_loop: bool,
}

/// Classifies a single Linux `notify::Error` during selective directory watching.
///
/// Only [`notify::ErrorKind::MaxFilesWatch`] terminates the directory watch loop; transient
/// `PathNotFound` entries are skipped silently without degrading the watcher, while single-entry
/// permission or I/O errors mark the watcher degraded and allow remaining directories to attach.
#[cfg(not(windows))]
pub(super) fn classify_linux_watch_error(error: &notify::Error) -> LinuxWatchErrorAction {
    match &error.kind {
        notify::ErrorKind::MaxFilesWatch => LinuxWatchErrorAction {
            marks_degraded: true,
            stop_loop: true,
        },
        notify::ErrorKind::PathNotFound => LinuxWatchErrorAction {
            marks_degraded: false,
            stop_loop: false,
        },
        notify::ErrorKind::Io(io_error) if io_error.kind() == std::io::ErrorKind::NotFound => {
            LinuxWatchErrorAction {
                marks_degraded: false,
                stop_loop: false,
            }
        }
        _ => LinuxWatchErrorAction {
            marks_degraded: true,
            stop_loop: false,
        },
    }
}

/// Scans `canonical_root` off-lock to collect all non-hidden, non-excluded, non-symlink directories
/// for Linux selective non-recursive watching.
#[cfg(not(windows))]
pub(super) fn collect_linux_watch_dirs(
    canonical_root: &Path,
    exclusions: &PathExclusionSet,
) -> (BTreeMap<PathBuf, String>, BTreeSet<String>, bool) {
    let mut watched_dirs = BTreeMap::new();
    let mut known_folders = BTreeSet::new();
    let mut stack = vec![(canonical_root.to_path_buf(), String::new())];
    let mut truncated = false;

    while let Some((current_abs, current_rel)) = stack.pop() {
        if watched_dirs.len() >= MAX_VAULT_WATCH_DIRS {
            truncated = true;
            break;
        }
        watched_dirs.insert(current_abs.clone(), current_rel.clone());
        if !current_rel.is_empty() {
            known_folders.insert(current_rel.clone());
        }
        let Ok(entries) = fs::read_dir(&current_abs) else {
            continue;
        };
        for entry_result in entries {
            let Ok(entry) = entry_result else {
                continue;
            };
            let name_os = entry.file_name();
            let Some(name_str) = name_os.to_str() else {
                continue;
            };
            if name_str.is_empty() || name_str.starts_with('.') {
                continue;
            }
            let child_abs = entry.path();
            let Ok(meta) = fs::symlink_metadata(&child_abs) else {
                continue;
            };
            if is_symlink_or_reparse_point(&meta) || !meta.is_dir() {
                continue;
            }
            let child_rel = join_vault_relative(&current_rel, name_str);
            if exclusions.is_dir_excluded(&child_rel) {
                continue;
            }
            if watched_dirs.len().saturating_add(stack.len()) >= MAX_VAULT_WATCH_DIRS {
                truncated = true;
                continue;
            }
            stack.push((child_abs, child_rel));
        }
    }

    (watched_dirs, known_folders, truncated)
}

/// Scans `canonical_root` off-lock to seed `known_folders` (non-hidden, non-excluded, non-symlink).
pub(super) fn collect_known_folders_off_lock(
    canonical_root: &Path,
    exclusions: &PathExclusionSet,
) -> BTreeSet<String> {
    let mut known_folders = BTreeSet::new();
    let mut stack = vec![(canonical_root.to_path_buf(), String::new())];
    let mut visited = 0usize;

    while let Some((current_abs, current_rel)) = stack.pop() {
        visited = visited.saturating_add(1);
        if visited > MAX_SUBTREE_SCAN_DIRS {
            break;
        }
        if !current_rel.is_empty() {
            known_folders.insert(current_rel.clone());
        }
        let Ok(entries) = fs::read_dir(&current_abs) else {
            continue;
        };
        for entry_result in entries {
            let Ok(entry) = entry_result else {
                continue;
            };
            let name_os = entry.file_name();
            let Some(name_str) = name_os.to_str() else {
                continue;
            };
            if name_str.is_empty() || name_str.starts_with('.') {
                continue;
            }
            let child_abs = entry.path();
            let Ok(meta) = fs::symlink_metadata(&child_abs) else {
                continue;
            };
            if is_symlink_or_reparse_point(&meta) || !meta.is_dir() {
                continue;
            }
            let child_rel = join_vault_relative(&current_rel, name_str);
            if exclusions.is_dir_excluded(&child_rel) {
                continue;
            }
            stack.push((child_abs, child_rel));
        }
    }

    known_folders
}

/// Initial OS watch registration summary returned by [`configure_platform_watches`].
pub(super) struct ConfiguredWatches {
    pub(super) attached_count: usize,
    pub(super) degraded: bool,
    pub(super) known_folders: BTreeSet<String>,
    #[cfg(not(windows))]
    pub(super) vault_shared_dirs_watched: BTreeSet<PathBuf>,
    #[cfg(not(windows))]
    pub(super) watched_dirs: BTreeMap<PathBuf, String>,
}

/// Discovered folders and files returned by [`scan_new_directory_subtree`].
pub(super) struct SubtreeScanResult {
    pub(super) created_folders: Vec<String>,
    pub(super) discovered_files: Vec<String>,
    pub(super) known_folders: Vec<String>,
    pub(super) overflowed: bool,
}

/// Observed on-disk state of `<vault>/.stratomicon/settings.nom` and per-plugin shared settings.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub(super) enum VaultSharedFileDigest {
    /// File or `.stratomicon` directory is absent on disk.
    #[default]
    Absent,
    /// Regular non-symlink file exceeds `MAX_SYNCED_SETTINGS_FILE_BYTES`.
    Oversized,
    /// Regular non-symlink file within bounds with exact SHA-256 content digest.
    Present([u8; 32]),
    /// Path or `.stratomicon` parent is a symlink/reparse point, directory, FIFO, or unreadable.
    SymlinkOrBlocked,
}

/// Configures platform-optimal OS watches on `driver` and discovers initial `known_folders`.
pub(super) fn configure_platform_watches(
    driver: &mut RecommendedWatcher,
    target: &VaultWatchTarget,
) -> ConfiguredWatches {
    #[cfg(windows)]
    {
        if driver
            .watch(&target.canonical_root, RecursiveMode::Recursive)
            .is_err()
        {
            return ConfiguredWatches {
                attached_count: 0,
                degraded: true,
                known_folders: BTreeSet::new(),
            };
        }
        let known_folders =
            collect_known_folders_off_lock(&target.canonical_root, &target.exclusions);
        ConfiguredWatches {
            attached_count: 1,
            degraded: false,
            known_folders,
        }
    }
    #[cfg(not(windows))]
    {
        let (desired_dirs, known_folders, truncated) =
            collect_linux_watch_dirs(&target.canonical_root, &target.exclusions);
        let mut watched_dirs = BTreeMap::new();
        let mut degraded = truncated;
        for (abs_dir, rel_folder) in desired_dirs {
            match driver.watch(&abs_dir, RecursiveMode::NonRecursive) {
                Ok(()) => {
                    watched_dirs.insert(abs_dir, rel_folder);
                }
                Err(error) => {
                    let action = classify_linux_watch_error(&error);
                    if action.marks_degraded {
                        degraded = true;
                    }
                    if action.stop_loop {
                        break;
                    }
                }
            }
        }
        let mut vault_shared_dirs_watched = BTreeSet::new();
        for shared_dir in resolve_contained_vault_shared_dirs_no_symlinks(&target.canonical_root) {
            match driver.watch(&shared_dir, RecursiveMode::NonRecursive) {
                Ok(()) => {
                    vault_shared_dirs_watched.insert(shared_dir);
                }
                Err(error) => {
                    if classify_linux_watch_error(&error).marks_degraded {
                        degraded = true;
                    }
                }
            }
        }
        ConfiguredWatches {
            attached_count: watched_dirs.len(),
            degraded,
            known_folders,
            vault_shared_dirs_watched,
            watched_dirs,
        }
    }
}

/// Computes `sha256:<64-hex>` for a contained regular non-symlink file beneath `canonical_root`
/// up to [`MAX_ECHO_HASH_BYTES`], rejecting any symlink/reparse ancestor, special file, FIFO, or
/// escape outside root without blocking.
pub(super) fn hash_regular_file_if_bounded(
    canonical_root: &Path,
    relative_path: &str,
) -> Option<String> {
    let canonical_file = resolve_contained_regular_file_no_symlinks(canonical_root, relative_path)?;
    let meta = fs::symlink_metadata(&canonical_file).ok()?;
    if is_symlink_or_reparse_point(&meta) || !meta.is_file() || meta.len() > MAX_ECHO_HASH_BYTES {
        return None;
    }
    let mut open_options = OpenOptions::new();
    open_options.read(true);
    apply_nofollow_nonblock_open_flags(&mut open_options);
    let file = open_options.open(&canonical_file).ok()?;
    let post_meta = file.metadata().ok()?;
    if is_symlink_or_reparse_point(&post_meta)
        || !post_meta.is_file()
        || post_meta.len() > MAX_ECHO_HASH_BYTES
    {
        return None;
    }
    #[cfg(unix)]
    if meta.dev() != post_meta.dev() || meta.ino() != post_meta.ino() {
        return None;
    }
    let mut reader = file.take(MAX_ECHO_HASH_BYTES.saturating_add(1));
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 8 * 1024];
    let mut total_read = 0u64;
    loop {
        let read_bytes = reader.read(&mut buffer).ok()?;
        if read_bytes == 0 {
            break;
        }
        total_read = total_read.saturating_add(u64::try_from(read_bytes).unwrap_or(u64::MAX));
        if total_read > MAX_ECHO_HASH_BYTES {
            return None;
        }
        hasher.update(&buffer[..read_bytes]);
    }
    let digest = hasher.finalize();
    Some(format!("sha256:{}", encode_hex_lower(&digest)))
}

/// Returns true when `relative_path` resolves to an existing non-symlink entry beneath
/// `canonical_root` with zero symlink/reparse ancestors.
pub(super) fn has_contained_non_symlink_entry(canonical_root: &Path, relative_path: &str) -> bool {
    walk_non_symlink_path(canonical_root, relative_path).is_some()
}

/// Probes `<canonical_root>/.stratomicon/settings.nom` and all valid non-symlink
/// `<canonical_root>/.stratomicon/settings/plugins/<plugin_id>.nom` files without following
/// symlinks or blocking on FIFOs, returning a combined bounded SHA-256 fingerprint.
pub(super) fn probe_vault_shared_config_digest(canonical_root: &Path) -> VaultSharedFileDigest {
    let dot_candidate = canonical_root.join(".stratomicon");
    match fs::symlink_metadata(&dot_candidate) {
        Ok(meta) => {
            if is_symlink_or_reparse_point(&meta) || !meta.is_dir() {
                return VaultSharedFileDigest::SymlinkOrBlocked;
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return VaultSharedFileDigest::Absent;
        }
        Err(_) => return VaultSharedFileDigest::SymlinkOrBlocked,
    }
    let Some(dot_dir) = resolve_contained_dot_stratomicon_dir_no_symlinks(canonical_root) else {
        return VaultSharedFileDigest::SymlinkOrBlocked;
    };

    let mut combined = Sha256::new();
    let mut found_any = false;

    match probe_single_shared_file_digest(&dot_dir, VAULT_SHARED_SETTINGS_FILE_NAME) {
        VaultSharedFileDigest::Absent => {}
        VaultSharedFileDigest::Oversized => return VaultSharedFileDigest::Oversized,
        VaultSharedFileDigest::SymlinkOrBlocked => return VaultSharedFileDigest::SymlinkOrBlocked,
        VaultSharedFileDigest::Present(file_hash) => {
            found_any = true;
            combined.update(b"global:");
            combined.update(&file_hash);
        }
    }

    let settings_dir_candidate = dot_dir.join(VAULT_SHARED_SETTINGS_SUBDIRECTORY);
    match fs::symlink_metadata(&settings_dir_candidate) {
        Ok(meta) => {
            if is_symlink_or_reparse_point(&meta) || !meta.is_dir() {
                return VaultSharedFileDigest::SymlinkOrBlocked;
            }
            let Some(settings_dir) =
                resolve_contained_direct_subdir(&dot_dir, VAULT_SHARED_SETTINGS_SUBDIRECTORY)
            else {
                return VaultSharedFileDigest::SymlinkOrBlocked;
            };
            let plugins_dir_candidate =
                settings_dir.join(VAULT_SHARED_PLUGIN_SETTINGS_SUBDIRECTORY);
            match fs::symlink_metadata(&plugins_dir_candidate) {
                Ok(p_meta) => {
                    if is_symlink_or_reparse_point(&p_meta) || !p_meta.is_dir() {
                        return VaultSharedFileDigest::SymlinkOrBlocked;
                    }
                    let Some(plugins_dir) = resolve_contained_direct_subdir(
                        &settings_dir,
                        VAULT_SHARED_PLUGIN_SETTINGS_SUBDIRECTORY,
                    ) else {
                        return VaultSharedFileDigest::SymlinkOrBlocked;
                    };
                    let Ok(entries) = fs::read_dir(&plugins_dir) else {
                        return VaultSharedFileDigest::SymlinkOrBlocked;
                    };
                    let mut names: Vec<String> = Vec::new();
                    for entry in entries.flatten() {
                        if let Some(name) = entry.file_name().to_str() {
                            if Path::new(name)
                                .extension()
                                .is_some_and(|ext| ext.eq_ignore_ascii_case("nom"))
                                && !name.starts_with('.')
                            {
                                names.push(name.to_owned());
                            }
                        }
                    }
                    names.sort();
                    for file_name in names.into_iter().take(MAX_SETTINGS_SCOPES) {
                        match probe_single_shared_file_digest(&plugins_dir, &file_name) {
                            VaultSharedFileDigest::Absent => {}
                            VaultSharedFileDigest::Oversized => {
                                return VaultSharedFileDigest::Oversized;
                            }
                            VaultSharedFileDigest::SymlinkOrBlocked => {
                                return VaultSharedFileDigest::SymlinkOrBlocked;
                            }
                            VaultSharedFileDigest::Present(file_hash) => {
                                found_any = true;
                                combined.update(b"plugin:");
                                combined.update(file_name.as_bytes());
                                combined.update(b":");
                                combined.update(&file_hash);
                            }
                        }
                    }
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(_) => return VaultSharedFileDigest::SymlinkOrBlocked,
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => return VaultSharedFileDigest::SymlinkOrBlocked,
    }

    if found_any {
        VaultSharedFileDigest::Present(combined.finalize())
    } else {
        VaultSharedFileDigest::Absent
    }
}

/// Probes one direct non-symlink regular file beneath `parent_dir` with bounded SHA-256 hashing.
fn probe_single_shared_file_digest(parent_dir: &Path, file_name: &str) -> VaultSharedFileDigest {
    let file_candidate = parent_dir.join(file_name);
    let pre_meta = match fs::symlink_metadata(&file_candidate) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return VaultSharedFileDigest::Absent;
        }
        Err(_) => return VaultSharedFileDigest::SymlinkOrBlocked,
    };
    if is_symlink_or_reparse_point(&pre_meta) || !pre_meta.is_file() {
        return VaultSharedFileDigest::SymlinkOrBlocked;
    }
    let max_bytes = u64::try_from(MAX_SYNCED_SETTINGS_FILE_BYTES).unwrap_or(u64::MAX);
    if pre_meta.len() > max_bytes {
        return VaultSharedFileDigest::Oversized;
    }

    let Ok(canonical_file) = fs::canonicalize(&file_candidate) else {
        return VaultSharedFileDigest::SymlinkOrBlocked;
    };
    if !is_direct_child_name(parent_dir, &canonical_file, file_name) {
        return VaultSharedFileDigest::SymlinkOrBlocked;
    }
    let Ok(canonical_meta) = fs::symlink_metadata(&canonical_file) else {
        return VaultSharedFileDigest::SymlinkOrBlocked;
    };
    if is_symlink_or_reparse_point(&canonical_meta) || !canonical_meta.is_file() {
        return VaultSharedFileDigest::SymlinkOrBlocked;
    }

    let mut open_options = OpenOptions::new();
    open_options.read(true);
    apply_nofollow_nonblock_open_flags(&mut open_options);
    let Ok(file) = open_options.open(&canonical_file) else {
        return VaultSharedFileDigest::SymlinkOrBlocked;
    };
    let Ok(post_meta) = file.metadata() else {
        return VaultSharedFileDigest::SymlinkOrBlocked;
    };
    if is_symlink_or_reparse_point(&post_meta) || !post_meta.is_file() {
        return VaultSharedFileDigest::SymlinkOrBlocked;
    }
    #[cfg(unix)]
    if pre_meta.dev() != post_meta.dev() || pre_meta.ino() != post_meta.ino() {
        return VaultSharedFileDigest::SymlinkOrBlocked;
    }
    if post_meta.len() > max_bytes {
        return VaultSharedFileDigest::Oversized;
    }

    let mut reader = file.take(max_bytes.saturating_add(1));
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 8 * 1024];
    let mut total_read = 0u64;
    loop {
        let Ok(read_bytes) = reader.read(&mut buffer) else {
            return VaultSharedFileDigest::SymlinkOrBlocked;
        };
        if read_bytes == 0 {
            break;
        }
        total_read = total_read.saturating_add(u64::try_from(read_bytes).unwrap_or(u64::MAX));
        if total_read > max_bytes {
            return VaultSharedFileDigest::Oversized;
        }
        hasher.update(&buffer[..read_bytes]);
    }
    VaultSharedFileDigest::Present(hasher.finalize())
}

/// Resolves all existing verified non-symlink directories in the shared settings chain:
/// `.stratomicon`, `.stratomicon/settings`, and `.stratomicon/settings/plugins`.
#[cfg(not(windows))]
pub(super) fn resolve_contained_vault_shared_dirs_no_symlinks(
    canonical_root: &Path,
) -> BTreeSet<PathBuf> {
    let mut dirs = BTreeSet::new();
    let Some(dot_dir) = resolve_contained_dot_stratomicon_dir_no_symlinks(canonical_root) else {
        return dirs;
    };
    dirs.insert(dot_dir.clone());
    let Some(settings_dir) =
        resolve_contained_direct_subdir(&dot_dir, VAULT_SHARED_SETTINGS_SUBDIRECTORY)
    else {
        return dirs;
    };
    dirs.insert(settings_dir.clone());
    if let Some(plugins_dir) =
        resolve_contained_direct_subdir(&settings_dir, VAULT_SHARED_PLUGIN_SETTINGS_SUBDIRECTORY)
    {
        dirs.insert(plugins_dir);
    }
    dirs
}

/// Resolves one verified non-symlink direct child directory beneath `canonical_parent`.
fn resolve_contained_direct_subdir(canonical_parent: &Path, segment: &str) -> Option<PathBuf> {
    let candidate = canonical_parent.join(segment);
    let meta = fs::symlink_metadata(&candidate).ok()?;
    if is_symlink_or_reparse_point(&meta) || !meta.is_dir() {
        return None;
    }
    let canonical_dir = fs::canonicalize(&candidate).ok()?;
    if !is_direct_child_name(canonical_parent, &canonical_dir, segment) {
        return None;
    }
    let canonical_meta = fs::symlink_metadata(&canonical_dir).ok()?;
    if is_symlink_or_reparse_point(&canonical_meta) || !canonical_meta.is_dir() {
        return None;
    }
    Some(canonical_dir)
}

/// Resolves `<canonical_root>/.stratomicon` when it exists as a verified non-symlink directory
/// directly beneath `canonical_root`.
pub(super) fn resolve_contained_dot_stratomicon_dir_no_symlinks(
    canonical_root: &Path,
) -> Option<PathBuf> {
    resolve_contained_direct_subdir(canonical_root, ".stratomicon")
}

/// Resolves a contained non-symlink directory under `canonical_root` after rejecting any
/// symlink/reparse ancestor or escape/redirect inside or outside `canonical_root`.
pub(super) fn resolve_contained_directory_no_symlinks(
    canonical_root: &Path,
    relative_folder: &str,
) -> Option<PathBuf> {
    let (candidate, leaf_meta) = walk_non_symlink_path(canonical_root, relative_folder)?;
    if !leaf_meta.is_dir() {
        return None;
    }
    let canonical_dir = fs::canonicalize(&candidate).ok()?;
    if !canonical_matches_walked_relative(canonical_root, &canonical_dir, relative_folder) {
        return None;
    }
    let canonical_meta = fs::symlink_metadata(&canonical_dir).ok()?;
    if is_symlink_or_reparse_point(&canonical_meta) || !canonical_meta.is_dir() {
        return None;
    }
    Some(canonical_dir)
}

/// Walks a newly discovered directory subtree bounded by [`MAX_EXTERNAL_INCREMENTAL_BATCH_PATHS`],
/// invoking `on_dir` before reading each directory so Linux watches attach before child scanning.
pub(super) fn scan_new_directory_subtree(
    target: &VaultWatchTarget,
    directory_path: &Path,
    relative_folder: &str,
    mut on_dir: impl FnMut(&Path, &str),
) -> SubtreeScanResult {
    let mut stack = vec![(directory_path.to_path_buf(), relative_folder.to_owned())];
    let mut created_folders: Vec<String> = Vec::new();
    let mut discovered_files: Vec<String> = Vec::new();
    let mut known_folders: Vec<String> = Vec::new();
    let mut visited_dirs = 0usize;
    let mut overflowed = false;

    while let Some((current_abs, current_rel)) = stack.pop() {
        visited_dirs = visited_dirs.saturating_add(1);
        if visited_dirs > MAX_EXTERNAL_INCREMENTAL_BATCH_PATHS {
            overflowed = true;
            break;
        }
        known_folders.push(current_rel.clone());
        on_dir(&current_abs, &current_rel);

        let Ok(entries) = fs::read_dir(&current_abs) else {
            continue;
        };
        for entry_result in entries {
            let Ok(entry) = entry_result else {
                continue;
            };
            let name_os = entry.file_name();
            let Some(name_str) = name_os.to_str() else {
                continue;
            };
            if name_str.is_empty() || name_str.starts_with('.') {
                continue;
            }
            let child_abs = entry.path();
            let Ok(child_meta) = fs::symlink_metadata(&child_abs) else {
                continue;
            };
            if is_symlink_or_reparse_point(&child_meta) {
                continue;
            }
            let child_rel = join_vault_relative(&current_rel, name_str);
            if child_meta.is_dir() {
                if !target.exclusions.is_dir_excluded(&child_rel) {
                    created_folders.push(child_rel.clone());
                    stack.push((child_abs, child_rel));
                }
            } else if child_meta.is_file() && !target.exclusions.is_file_excluded(&child_rel) {
                discovered_files.push(child_rel);
                if discovered_files.len() > MAX_EXTERNAL_INCREMENTAL_BATCH_PATHS {
                    overflowed = true;
                    break;
                }
            }
        }
    }

    SubtreeScanResult {
        created_folders,
        discovered_files,
        known_folders,
        overflowed,
    }
}

/// Returns true when `canonical_child` is a direct single-segment child named `expected_name`
/// under `canonical_parent`.
fn is_direct_child_name(
    canonical_parent: &Path,
    canonical_child: &Path,
    expected_name: &str,
) -> bool {
    let Ok(stripped) = canonical_child.strip_prefix(canonical_parent) else {
        return false;
    };
    let mut components = stripped.components();
    let Some(Component::Normal(actual_os)) = components.next() else {
        return false;
    };
    if components.next().is_some() {
        return false;
    }
    actual_os.to_str().is_some_and(|actual| {
        if cfg!(windows) {
            actual.eq_ignore_ascii_case(expected_name)
        } else {
            actual == expected_name
        }
    })
}

/// Joins a vault-relative parent prefix and child segment with exact pre-allocated capacity.
fn join_vault_relative(parent: &str, child: &str) -> String {
    if parent.is_empty() {
        return child.to_owned();
    }
    let mut joined =
        String::with_capacity(parent.len().saturating_add(child.len()).saturating_add(1));
    joined.push_str(parent);
    joined.push('/');
    joined.push_str(child);
    joined
}

/// Verifies `canonical_target` stays strictly under `canonical_root` with the exact walked
/// non-hidden relative segments (rejecting internal redirects to `.stratomicon` or excluded dirs).
fn canonical_matches_walked_relative(
    canonical_root: &Path,
    canonical_target: &Path,
    relative_path: &str,
) -> bool {
    let Ok(stripped) = canonical_target.strip_prefix(canonical_root) else {
        return false;
    };
    let mut actual_components = stripped.components();
    for expected_segment in relative_path.split('/') {
        let Some(Component::Normal(actual_os)) = actual_components.next() else {
            return false;
        };
        let Some(actual_segment) = actual_os.to_str() else {
            return false;
        };
        if actual_segment.is_empty() || actual_segment.starts_with('.') {
            return false;
        }
        let matches = if cfg!(windows) {
            actual_segment.eq_ignore_ascii_case(expected_segment)
                || actual_segment.to_lowercase() == expected_segment.to_lowercase()
        } else {
            actual_segment == expected_segment
        };
        if !matches {
            return false;
        }
    }
    actual_components.next().is_none()
}

/// Resolves a contained regular file under `canonical_root` after rejecting any symlink/reparse
/// ancestor or leaf and verifying post-canonical containment at the exact walked relative path.
fn resolve_contained_regular_file_no_symlinks(
    canonical_root: &Path,
    relative_path: &str,
) -> Option<PathBuf> {
    let (candidate, leaf_meta) = walk_non_symlink_path(canonical_root, relative_path)?;
    if !leaf_meta.is_file() {
        return None;
    }
    let canonical_file = fs::canonicalize(&candidate).ok()?;
    if !canonical_matches_walked_relative(canonical_root, &canonical_file, relative_path) {
        return None;
    }
    let canonical_meta = fs::symlink_metadata(&canonical_file).ok()?;
    if is_symlink_or_reparse_point(&canonical_meta) || !canonical_meta.is_file() {
        return None;
    }
    Some(canonical_file)
}

/// Walks every forward-slash segment of `relative_path` under `canonical_root`, rejecting
/// empty, traversal, dot-prefixed, or symlink/reparse segments.
fn walk_non_symlink_path(
    canonical_root: &Path,
    relative_path: &str,
) -> Option<(PathBuf, Metadata)> {
    let mut current = canonical_root.to_path_buf();
    let mut last_meta = None;
    for segment in relative_path.split('/') {
        if segment.is_empty() || segment == "." || segment == ".." || segment.starts_with('.') {
            return None;
        }
        current.push(segment);
        let meta = fs::symlink_metadata(&current).ok()?;
        if is_symlink_or_reparse_point(&meta) {
            return None;
        }
        last_meta = Some(meta);
    }
    last_meta.map(|meta| (current, meta))
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    use super::*;

    static PLATFORM_TEST_SEQ: AtomicU64 = AtomicU64::new(0);

    fn temp_workspace(label: &str) -> Result<PathBuf, std::io::Error> {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let sequence = PLATFORM_TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "stratomicon-watch-platform-{label}-{}-{nanos}-{sequence}",
            std::process::id()
        ));
        fs::create_dir_all(&dir)?;
        Ok(dir)
    }

    #[test]
    fn hash_regular_file_if_bounded_hashes_contained_files_and_rejects_symlink_ancestors() {
        let workspace = temp_workspace("hash-contain").expect("create workspace");
        let vault = workspace.join("vault");
        let outside = workspace.join("outside");
        fs::create_dir_all(vault.join("notes")).expect("create vault notes");
        fs::create_dir_all(&outside).expect("create outside dir");
        fs::write(vault.join("notes/ok.nom"), "hello").expect("write contained file");
        fs::write(outside.join("secret.nom"), "secret").expect("write outside file");

        let canonical_vault = fs::canonicalize(&vault).expect("canonicalize vault");
        let digest = hash_regular_file_if_bounded(&canonical_vault, "notes/ok.nom");
        assert!(
            digest
                .as_deref()
                .is_some_and(|value| value.starts_with("sha256:") && value.len() == 71),
            "contained regular file must produce canonical sha256 revision"
        );
        assert!(
            hash_regular_file_if_bounded(&canonical_vault, "../outside/secret.nom").is_none(),
            "parent traversal must be rejected"
        );

        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&outside, vault.join("linked_dir"))
                .expect("create symlinked ancestor directory");
            assert!(
                hash_regular_file_if_bounded(&canonical_vault, "linked_dir/secret.nom").is_none(),
                "file reached through symlinked ancestor directory must never be hashed"
            );
            assert!(
                !has_contained_non_symlink_entry(&canonical_vault, "linked_dir/secret.nom"),
                "symlinked ancestor must fail containment check"
            );
        }

        let _ = fs::remove_dir_all(&workspace);
    }

    #[cfg(not(windows))]
    #[test]
    fn classify_linux_watch_error_stops_only_on_max_files_watch_and_ignores_path_not_found() {
        assert_eq!(
            classify_linux_watch_error(&notify::Error::new(notify::ErrorKind::MaxFilesWatch)),
            LinuxWatchErrorAction {
                marks_degraded: true,
                stop_loop: true,
            }
        );
        assert_eq!(
            classify_linux_watch_error(&notify::Error::new(notify::ErrorKind::PathNotFound)),
            LinuxWatchErrorAction {
                marks_degraded: false,
                stop_loop: false,
            }
        );
        assert_eq!(
            classify_linux_watch_error(&notify::Error::io(std::io::Error::from(
                std::io::ErrorKind::NotFound
            ))),
            LinuxWatchErrorAction {
                marks_degraded: false,
                stop_loop: false,
            }
        );
        assert_eq!(
            classify_linux_watch_error(&notify::Error::io(std::io::Error::from(
                std::io::ErrorKind::PermissionDenied
            ))),
            LinuxWatchErrorAction {
                marks_degraded: true,
                stop_loop: false,
            }
        );
    }

    #[test]
    fn canonical_matches_walked_relative_rejects_internal_hidden_and_sibling_redirects() {
        let root = Path::new("/tmp/vault-root");
        assert!(canonical_matches_walked_relative(
            root,
            &root.join("Notes").join("Sub"),
            "Notes/Sub",
        ));
        assert!(
            !canonical_matches_walked_relative(
                root,
                &root.join(".stratomicon").join("history"),
                "Notes/Sub",
            ),
            "internal redirect to hidden .stratomicon must be rejected"
        );
        assert!(
            !canonical_matches_walked_relative(
                root,
                &root.join("Excluded").join("Sub"),
                "Notes/Sub",
            ),
            "internal redirect to another vault folder must be rejected"
        );
    }

    #[test]
    fn probe_vault_shared_config_digest_tracks_absent_present_oversized_and_rejects_symlinks() {
        let workspace = temp_workspace("vault-shared-digest").expect("create workspace");
        let vault = workspace.join("vault");
        let outside = workspace.join("outside");
        fs::create_dir_all(&vault).expect("create vault");
        fs::create_dir_all(&outside).expect("create outside");
        let canonical_vault = fs::canonicalize(&vault).expect("canonicalize vault");

        assert_eq!(
            probe_vault_shared_config_digest(&canonical_vault),
            VaultSharedFileDigest::Absent
        );

        let dot_dir = vault.join(".stratomicon");
        fs::create_dir_all(&dot_dir).expect("create .stratomicon");
        assert_eq!(
            probe_vault_shared_config_digest(&canonical_vault),
            VaultSharedFileDigest::Absent
        );

        let settings_file = dot_dir.join(VAULT_SHARED_SETTINGS_FILE_NAME);
        fs::write(&settings_file, "NOM 1.0.0\n").expect("write settings.nom");
        let first = probe_vault_shared_config_digest(&canonical_vault);
        assert!(matches!(first, VaultSharedFileDigest::Present(_)));

        fs::write(&settings_file, "NOM 1.0.0\n# updated\n").expect("update settings.nom");
        let second = probe_vault_shared_config_digest(&canonical_vault);
        assert!(matches!(second, VaultSharedFileDigest::Present(_)));
        assert_ne!(first, second);

        let plugins_dir = dot_dir.join("settings").join("plugins");
        fs::create_dir_all(&plugins_dir).expect("create settings/plugins");
        let plugin_file = plugins_dir.join("app-docs.nom");
        fs::write(&plugin_file, "NOM 1.0.0\n").expect("write plugin settings.nom");
        let third = probe_vault_shared_config_digest(&canonical_vault);
        assert!(matches!(third, VaultSharedFileDigest::Present(_)));
        assert_ne!(second, third);

        let oversized = vec![b'a'; MAX_SYNCED_SETTINGS_FILE_BYTES + 1];
        fs::write(&plugin_file, &oversized).expect("write oversized plugin settings");
        assert_eq!(
            probe_vault_shared_config_digest(&canonical_vault),
            VaultSharedFileDigest::Oversized
        );
        fs::remove_file(&plugin_file).expect("remove oversized plugin settings");

        fs::write(&settings_file, &oversized).expect("write oversized settings.nom");
        assert_eq!(
            probe_vault_shared_config_digest(&canonical_vault),
            VaultSharedFileDigest::Oversized
        );

        #[cfg(unix)]
        {
            let target_file = outside.join("external.nom");
            fs::write(&target_file, "NOM 1.0.0\n").expect("write external target");
            fs::remove_file(&settings_file).expect("remove regular settings.nom");
            std::os::unix::fs::symlink(&target_file, &settings_file).expect("symlink settings.nom");
            assert_eq!(
                probe_vault_shared_config_digest(&canonical_vault),
                VaultSharedFileDigest::SymlinkOrBlocked
            );

            fs::remove_file(&settings_file).expect("remove symlink settings.nom");
            std::os::unix::fs::symlink(&target_file, &plugin_file)
                .expect("symlink plugin settings");
            assert_eq!(
                probe_vault_shared_config_digest(&canonical_vault),
                VaultSharedFileDigest::SymlinkOrBlocked
            );

            fs::remove_dir_all(&dot_dir).expect("remove .stratomicon");
            std::os::unix::fs::symlink(&outside, &dot_dir).expect("symlink .stratomicon dir");
            assert_eq!(
                probe_vault_shared_config_digest(&canonical_vault),
                VaultSharedFileDigest::SymlinkOrBlocked
            );
        }

        let _ = fs::remove_dir_all(&workspace);
    }
}
