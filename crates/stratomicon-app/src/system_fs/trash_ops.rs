// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Desktop OS Trash / Windows Recycle Bin operations (`system_fs:trash`) backed by the `trash` crate.

use std::cmp::Reverse;
use std::collections::BTreeSet;
use std::path::PathBuf;

use crate::dto::SystemTrashEntryDto;
use crate::error::IpcError;

use super::shared::{is_filesystem_root, validate_system_path, MAX_BATCH_PATHS};

/// Maximum OS Trash entries returned by `listTrash` to bound metadata queries and memory.
const MAX_TRASH_ENTRIES: usize = 2_000;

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

/// Moves validated paths to the native OS Trash / Windows Recycle Bin.
///
/// # Errors
///
/// Returns [`IpcError`] when any path is invalid, a filesystem root, missing, or moving to Trash fails.
pub(super) fn trash_entries(paths: &[String]) -> Result<(), IpcError> {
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
    trash::delete_all(validated).map_err(|error| map_trash_error(&error))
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
