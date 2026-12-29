// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! OS-specific directory traversal, watch attachment, symlink/reparse checks, and ancestor-safe
//! bounded file hashing for the desktop live vault filesystem watcher.

#[cfg(not(windows))]
use std::collections::BTreeMap;
use std::collections::BTreeSet;
use std::fs::{self, File, Metadata};
use std::io::Read;
#[cfg(windows)]
use std::os::windows::fs::MetadataExt;
use std::path::{Path, PathBuf};

use notify::{RecommendedWatcher, RecursiveMode, Watcher};
use stratomicon_core::{VaultWatchTarget, MAX_EXTERNAL_INCREMENTAL_BATCH_PATHS};
use stratomicon_library::{encode_hex_lower, PathExclusionSet, Sha256};

/// Maximum file bytes hashed off-lock when verifying a self-echo revision against live disk bytes.
pub(super) const MAX_ECHO_HASH_BYTES: u64 = 16 * 1024 * 1024;

/// Maximum subdirectories scanned when seeding known folders off-lock.
pub(super) const MAX_SUBTREE_SCAN_DIRS: usize = 50_000;

/// Maximum non-recursive `inotify` directory watches attached on Linux per open vault.
#[cfg(not(windows))]
pub(super) const MAX_VAULT_WATCH_DIRS: usize = 8_192;

/// Windows `FILE_ATTRIBUTE_REPARSE_POINT` bit identifying symbolic links and NTFS junctions.
#[cfg(windows)]
const WINDOWS_FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;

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
            if is_symlink_or_reparse_point_local(&meta) || !meta.is_dir() {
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
            if is_symlink_or_reparse_point_local(&meta) || !meta.is_dir() {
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
    pub(super) watched_dirs: BTreeMap<PathBuf, String>,
}

/// Discovered folders and files returned by [`scan_new_directory_subtree`].
pub(super) struct SubtreeScanResult {
    pub(super) created_folders: Vec<String>,
    pub(super) discovered_files: Vec<String>,
    pub(super) known_folders: Vec<String>,
    pub(super) overflowed: bool,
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
        let mut attach_failed = false;
        for (abs_dir, rel_folder) in desired_dirs {
            if driver.watch(&abs_dir, RecursiveMode::NonRecursive).is_ok() {
                watched_dirs.insert(abs_dir, rel_folder);
            } else {
                attach_failed = true;
                break;
            }
        }
        ConfiguredWatches {
            attached_count: watched_dirs.len(),
            degraded: truncated || attach_failed,
            known_folders,
            watched_dirs,
        }
    }
}

/// Computes `sha256:<64-hex>` for a contained regular non-symlink file beneath `canonical_root`
/// up to [`MAX_ECHO_HASH_BYTES`], rejecting any symlink/reparse ancestor or escape outside root.
pub(super) fn hash_regular_file_if_bounded(
    canonical_root: &Path,
    relative_path: &str,
) -> Option<String> {
    let canonical_file = resolve_contained_regular_file_no_symlinks(canonical_root, relative_path)?;
    let meta = fs::symlink_metadata(&canonical_file).ok()?;
    if is_symlink_or_reparse_point_local(&meta)
        || !meta.is_file()
        || meta.len() > MAX_ECHO_HASH_BYTES
    {
        return None;
    }
    let file = File::open(&canonical_file).ok()?;
    let post_meta = file.metadata().ok()?;
    if !post_meta.is_file() || post_meta.len() > MAX_ECHO_HASH_BYTES {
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

/// Returns true when `metadata` represents a symbolic link or Windows reparse point.
pub(super) fn is_symlink_or_reparse_point_local(metadata: &Metadata) -> bool {
    #[cfg(windows)]
    {
        metadata.file_type().is_symlink()
            || (metadata.file_attributes() & WINDOWS_FILE_ATTRIBUTE_REPARSE_POINT) != 0
    }
    #[cfg(not(windows))]
    {
        metadata.file_type().is_symlink()
    }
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
            if is_symlink_or_reparse_point_local(&child_meta) {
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

/// Resolves a contained regular file under `canonical_root` after rejecting any symlink/reparse
/// ancestor or leaf and verifying post-canonical containment inside `canonical_root`.
fn resolve_contained_regular_file_no_symlinks(
    canonical_root: &Path,
    relative_path: &str,
) -> Option<PathBuf> {
    let (candidate, leaf_meta) = walk_non_symlink_path(canonical_root, relative_path)?;
    if !leaf_meta.is_file() {
        return None;
    }
    let canonical_file = fs::canonicalize(&candidate).ok()?;
    if !canonical_file.starts_with(canonical_root) {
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
        if is_symlink_or_reparse_point_local(&meta) {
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
}
