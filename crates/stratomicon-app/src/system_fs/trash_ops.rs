// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Desktop OS Trash / Windows Recycle Bin operations (`system_fs:trash`) backed by the `trash` crate.

use std::cmp::Reverse;
use std::collections::{BTreeSet, HashMap, HashSet};
use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};

use crate::error::IpcError;

use super::dto::SystemTrashEntryDto;
use super::shared::{is_filesystem_root, validate_system_path, MAX_BATCH_PATHS};

/// Maximum OS Trash entries returned by `listTrash` to bound metadata queries and memory.
const MAX_TRASH_ENTRIES: usize = 2_000;

/// Serializes `trash_entries` snapshot-delete-diff windows so concurrent IPC calls never
/// interleave pre- and post-deletion Trash inventories.
static TRASH_MUTATION_LOCK: Mutex<()> = Mutex::new(());

/// Platform-normalized original-path lookup key used to match newly created OS Trash entries
/// against caller-supplied source paths without dereferencing leaf symlinks.
#[derive(Clone, Debug, Eq, Hash, PartialEq)]
enum TrashPathKey {
    Exact(OsString),
    WindowsFolded(String),
}

/// Permanently empties all entries currently stored in the OS Trash / Recycle Bin.
///
/// # Errors
///
/// Returns [`IpcError::SystemFsOperationFailed`] when listing or purging the OS Trash fails.
pub(super) fn empty_trash() -> Result<(), IpcError> {
    let items = trash::os_limited::list().map_err(|error| map_trash_error(&error))?;
    if items.is_empty() {
        return Ok(());
    }
    trash::os_limited::purge_all(items).map_err(|error| map_trash_error(&error))
}

/// Selects newly created OS Trash entry IDs matching `expected_paths` in caller input order.
///
/// Pre-existing Trash items present in `before_ids` and concurrent unrelated Trash items whose
/// normalized original paths do not match `expected_paths` are excluded. Each matched ID is
/// consumed at most once, preferring the newest `time_deleted` (and lexicographically largest
/// `id` on timestamp ties) when multiple new items share the same original path.
#[must_use]
pub(super) fn extract_created_trash_ids(
    before_ids: &HashSet<OsString>,
    after_items: Vec<trash::TrashItem>,
    expected_paths: &[PathBuf],
) -> Vec<String> {
    if expected_paths.is_empty() {
        return Vec::new();
    }

    let expected_keys: Vec<TrashPathKey> = expected_paths
        .iter()
        .map(|path| build_trash_path_key(path))
        .collect();
    let expected_key_set: HashSet<&TrashPathKey> = expected_keys.iter().collect();

    let mut candidates_by_path: HashMap<TrashPathKey, Vec<(i64, String)>> =
        HashMap::with_capacity(expected_key_set.len());
    for item in after_items {
        if before_ids.contains(&item.id) {
            continue;
        }
        let original_key = build_trash_path_key(&item.original_path());
        if !expected_key_set.contains(&original_key) {
            continue;
        }
        let id = item.id.to_string_lossy().into_owned();
        if id.is_empty() {
            continue;
        }
        candidates_by_path
            .entry(original_key)
            .or_default()
            .push((item.time_deleted, id));
    }

    for candidates in candidates_by_path.values_mut() {
        if candidates.len() > 1 {
            // Sort ascending so `pop()` yields the newest entry (and highest ID on ties) in O(1).
            candidates.sort_unstable();
        }
    }

    let mut created_ids = Vec::with_capacity(expected_keys.len());
    for key in &expected_keys {
        if let Some(candidates) = candidates_by_path.get_mut(key) {
            if let Some((_, id)) = candidates.pop() {
                created_ids.push(id);
            }
        }
    }
    created_ids
}

/// Lists entries currently stored in the OS Trash / Recycle Bin, newest first, bounded by [`MAX_TRASH_ENTRIES`].
///
/// # Errors
///
/// Returns [`IpcError::SystemFsOperationFailed`] when querying the OS Trash fails.
pub(super) fn list_trash() -> Result<Vec<SystemTrashEntryDto>, IpcError> {
    let mut items = trash::os_limited::list().map_err(|error| map_trash_error(&error))?;
    items.sort_unstable_by_key(|item| Reverse(item.time_deleted));
    items.truncate(MAX_TRASH_ENTRIES);

    let mut entries = Vec::with_capacity(items.len());
    for item in &items {
        entries.push(build_trash_entry_dto(item));
    }
    Ok(entries)
}

/// Normalizes a Windows path string for case-insensitive Recycle Bin original-path matching.
///
/// Strips `\\?\` and `\\?\UNC\` verbatim prefixes, normalizes `/` to `\`, removes trailing
/// non-root separators, and folds case so canonicalized paths match `SCID_ORIGINAL_LOCATION`.
#[must_use]
pub(super) fn normalize_windows_trash_path_str(raw: &str) -> String {
    let mut normalized = if let Some(verbatim_tail) = raw.strip_prefix(r"\\?\") {
        if let Some(unc_body) = verbatim_tail
            .get(..4)
            .filter(|prefix| prefix.eq_ignore_ascii_case(r"UNC\"))
            .and_then(|_| verbatim_tail.get(4..))
        {
            let mut unc = String::with_capacity(unc_body.len().saturating_add(2));
            unc.push_str(r"\\");
            unc.push_str(unc_body);
            unc
        } else {
            verbatim_tail.to_owned()
        }
    } else {
        raw.to_owned()
    };

    if normalized.contains('/') {
        normalized = normalized.replace('/', r"\");
    }
    while normalized.ends_with('\\') && !is_windows_drive_root(&normalized) && normalized != r"\\" {
        normalized.pop();
    }
    normalized.to_lowercase()
}

/// Restores selected OS Trash entries matching `ids` back to their original paths.
///
/// # Errors
///
/// Returns [`IpcError::SystemFsInvalidPath`], [`IpcError::SystemFsNotFound`],
/// [`IpcError::SystemFsConflict`], or [`IpcError::SystemFsOperationFailed`].
pub(super) fn restore_trash_entries(ids: &[String]) -> Result<(), IpcError> {
    if ids.is_empty() || ids.len() > MAX_BATCH_PATHS {
        return Err(IpcError::SystemFsInvalidPath);
    }
    let requested: BTreeSet<&str> = ids.iter().map(String::as_str).collect();
    let current = trash::os_limited::list().map_err(|error| map_trash_error(&error))?;
    let selected: Vec<trash::TrashItem> = current
        .into_iter()
        .filter(|item| requested.contains(item.id.to_string_lossy().as_ref()))
        .collect();
    if selected.is_empty() {
        return Err(IpcError::SystemFsNotFound);
    }
    trash::os_limited::restore_all(selected).map_err(|error| map_trash_error(&error))
}

/// Moves validated paths to the native OS Trash / Windows Recycle Bin and returns the newly
/// created Trash entry IDs in input order for undo via [`restore_trash_entries`].
///
/// # Errors
///
/// Returns [`IpcError`] when any path is invalid, a filesystem root, missing, or moving to Trash fails.
pub(super) fn trash_entries(paths: &[String]) -> Result<Vec<String>, IpcError> {
    if paths.is_empty() || paths.len() > MAX_BATCH_PATHS {
        return Err(IpcError::SystemFsInvalidPath);
    }
    let mut validated: Vec<PathBuf> = Vec::with_capacity(paths.len());
    for raw_path in paths {
        let path = validate_system_path(raw_path)?;
        if is_filesystem_root(&path) {
            return Err(IpcError::SystemFsInvalidPath);
        }
        validated.push(path);
    }

    let mutation_guard = TRASH_MUTATION_LOCK
        .lock()
        .unwrap_or_else(PoisonError::into_inner);
    let expected_paths = resolve_expected_original_paths(&validated);
    let before_ids: Option<HashSet<OsString>> = trash::os_limited::list()
        .ok()
        .map(|items| items.into_iter().map(|item| item.id).collect());

    trash::delete_all(&validated).map_err(|error| map_trash_error(&error))?;

    let after_items = before_ids
        .as_ref()
        .and_then(|_| trash::os_limited::list().ok());
    drop(mutation_guard);

    let (Some(before_ids), Some(after_items)) = (before_ids, after_items) else {
        return Ok(Vec::new());
    };
    Ok(extract_created_trash_ids(
        &before_ids,
        after_items,
        &expected_paths,
    ))
}

/// Converts one `trash::TrashItem` into a normalized [`SystemTrashEntryDto`].
fn build_trash_entry_dto(item: &trash::TrashItem) -> SystemTrashEntryDto {
    let (is_dir, size_bytes) = match trash::os_limited::metadata(item) {
        Ok(metadata) => match metadata.size {
            trash::TrashItemSize::Bytes(bytes) => (false, bytes),
            trash::TrashItemSize::Entries(_) => (true, 0),
        },
        Err(_) => (false, 0),
    };
    let id = item.id.to_string_lossy().into_owned();
    let name = item.name.to_string_lossy().into_owned();
    let original_path = item.original_path().to_string_lossy().into_owned();
    let deleted_at_ms = if item.time_deleted >= 0 {
        item.time_deleted.checked_mul(1_000)
    } else {
        None
    };
    SystemTrashEntryDto {
        deleted_at_ms,
        id: id.clone(),
        is_dir,
        name,
        original_path,
        size_bytes,
        trash_path: id,
    }
}

#[must_use]
fn build_trash_path_key(path: &Path) -> TrashPathKey {
    if cfg!(windows) {
        TrashPathKey::WindowsFolded(normalize_windows_trash_path_str(&path.to_string_lossy()))
    } else {
        TrashPathKey::Exact(path.as_os_str().to_os_string())
    }
}

#[must_use]
fn is_windows_drive_root(path: &str) -> bool {
    matches!(
        path.as_bytes(),
        [drive, b':', b'\\'] if drive.is_ascii_alphabetic()
    )
}

/// Translates `trash::Error` into sanitized [`IpcError`] variants.
fn map_trash_error(error: &trash::Error) -> IpcError {
    match error {
        trash::Error::TargetedRoot | trash::Error::CanonicalizePath { .. } => {
            IpcError::SystemFsInvalidPath
        }
        trash::Error::CouldNotAccess { .. } => IpcError::SystemFsNotFound,
        trash::Error::RestoreCollision { .. } | trash::Error::RestoreTwins { .. } => {
            IpcError::SystemFsConflict
        }
        _ => IpcError::SystemFsOperationFailed,
    }
}

/// Resolves the expected original paths written into OS Trash metadata by canonicalizing each
/// distinct parent directory once (mirroring `trash::delete_all` without dereferencing leaf symlinks).
#[must_use]
fn resolve_expected_original_paths(validated: &[PathBuf]) -> Vec<PathBuf> {
    let mut canonical_parents: HashMap<&Path, Option<PathBuf>> = HashMap::new();
    let mut expected_paths = Vec::with_capacity(validated.len());
    for path in validated {
        let expected = match (path.parent(), path.file_name()) {
            (Some(parent), Some(file_name)) => {
                let canonical_parent = canonical_parents
                    .entry(parent)
                    .or_insert_with(|| fs::canonicalize(parent).ok());
                match canonical_parent {
                    Some(resolved_parent) => resolved_parent.join(file_name),
                    None => path.clone(),
                }
            }
            _ => path.clone(),
        };
        expected_paths.push(expected);
    }
    expected_paths
}
