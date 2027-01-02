// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Desktop entrypoints routing `context.systemFs` calls to OS operation modules.

use std::sync::atomic::AtomicBool;

use stratomicon_protocol::CoreBridge;
use tauri::AppHandle;

use crate::error::IpcError;

use super::dto::{
    SystemAppInfoDto, SystemDefaultAppDto, SystemDeviceEntryDto, SystemDirListingDto,
    SystemDirectorySizeDto, SystemDiskSpaceDto, SystemFsBatchOutcomeDto,
    SystemFsCompressOptionsDto, SystemFsCreateSymlinkOptionsDto, SystemFsEntryDto,
    SystemFsExtractOptionsDto, SystemFsExtractResultDto, SystemFsPermissionsOptionsDto,
    SystemFsSearchOptionsDto, SystemFsTransferOptionsDto, SystemPlaceEntryDto, SystemTrashEntryDto,
};
use super::jobs::JobProgress;
use super::{
    archive_extract, archive_ops, devices, launch_ops, places_recents, read_ops, shared,
    transfer_ops, trash_ops, write_ops,
};

/// Compresses selected OS entries into a `.zip` or `.tar.gz` archive on desktop targets.
///
/// # Errors
///
/// Returns [`IpcError`] on validation, cancellation, or I/O failure.
pub(crate) fn compress_entries(
    paths: &[String],
    target_archive_path: &str,
    options: &SystemFsCompressOptionsDto,
    cancel_flag: &AtomicBool,
    progress: &mut JobProgress,
) -> Result<SystemFsEntryDto, IpcError> {
    archive_ops::compress_entries(
        paths,
        target_archive_path,
        options.format.as_deref(),
        cancel_flag,
        progress,
    )
}

/// Recursively copies OS files and directories into `target_dir` without following symlinks.
///
/// # Errors
///
/// Returns [`IpcError`] when validation, policy parsing, cancellation, or I/O fails.
pub(crate) fn copy_entries(
    source_paths: &[String],
    target_dir: &str,
    options: &SystemFsTransferOptionsDto,
    cancel_flag: &AtomicBool,
    progress: &mut JobProgress,
) -> Result<Vec<SystemFsBatchOutcomeDto>, IpcError> {
    let policy = shared::ConflictPolicy::parse(options.conflict_policy.as_deref())?;
    transfer_ops::copy_entries(source_paths, target_dir, policy, cancel_flag, progress)
}

/// Creates a new child directory under `parent_path`.
///
/// # Errors
///
/// Returns [`IpcError`] on invalid arguments, collision, or I/O failure.
pub(crate) fn create_directory(
    parent_path: &str,
    name: &str,
) -> Result<SystemFsEntryDto, IpcError> {
    write_ops::create_directory(parent_path, name)
}

/// Creates a new empty file under `parent_path` without overwriting existing entries.
///
/// # Errors
///
/// Returns [`IpcError`] on invalid arguments, collision, or I/O failure.
pub(crate) fn create_file(parent_path: &str, name: &str) -> Result<SystemFsEntryDto, IpcError> {
    write_ops::create_file(parent_path, name)
}

/// Creates a new symbolic link under `parent_path` without overwriting existing entries.
///
/// # Errors
///
/// Returns [`IpcError`] on invalid arguments, collision, or I/O failure.
pub(crate) fn create_symlink(
    parent_path: &str,
    name: &str,
    target_path: &str,
    options: &SystemFsCreateSymlinkOptionsDto,
) -> Result<SystemFsEntryDto, IpcError> {
    write_ops::create_symlink(parent_path, name, target_path, options)
}

/// Permanently deletes OS files, symlinks, and directory trees without following symlinks.
///
/// # Errors
///
/// Returns [`IpcError`] on invalid/root paths, cancellation, or I/O failure.
pub(crate) fn delete_permanently(
    paths: &[String],
    cancel_flag: &AtomicBool,
    progress: &mut JobProgress,
) -> Result<(), IpcError> {
    write_ops::delete_permanently(paths, cancel_flag, progress)
}

/// Safely unmounts and ejects or powers off a removable desktop storage device.
///
/// # Errors
///
/// Returns [`IpcError`] on invalid, protected, missing, busy, or OS eject failure.
pub(crate) fn eject_device(
    device_id: &str,
    log_bridge: Option<&CoreBridge>,
) -> Result<(), IpcError> {
    devices::eject_device(device_id, log_bridge)
}

/// Permanently empties the desktop OS Trash / Recycle Bin.
///
/// # Errors
///
/// Returns [`IpcError`] on Trash backend failure.
pub(crate) fn empty_trash() -> Result<(), IpcError> {
    trash_ops::empty_trash()
}

/// Extracts a `.zip`, `.tar.gz`/`.tgz`, or `.tar` archive into `target_dir` on desktop targets.
///
/// # Errors
///
/// Returns [`IpcError`] on validation, unsupported format, conflict, cancellation, or I/O failure.
pub(crate) fn extract_archive(
    archive_path: &str,
    target_dir: &str,
    options: &SystemFsExtractOptionsDto,
    cancel_flag: &AtomicBool,
) -> Result<SystemFsExtractResultDto, IpcError> {
    archive_extract::extract_archive(archive_path, target_dir, options, cancel_flag)
}

/// Queries total, free, and available disk space plus filesystem metadata for `raw_path`.
///
/// # Errors
///
/// Returns [`IpcError`] on invalid/missing path or OS query failure.
pub(crate) fn get_disk_space(
    raw_path: &str,
    log_bridge: Option<&CoreBridge>,
) -> Result<SystemDiskSpaceDto, IpcError> {
    devices::get_disk_space(raw_path, log_bridge)
}

/// Lists attached desktop storage and removable devices bounded to `MAX_SYSTEM_DEVICES`.
///
/// # Errors
///
/// Returns [`IpcError`] on unsupported platform or OS enumeration failure.
pub(crate) fn list_devices(
    log_bridge: Option<&CoreBridge>,
) -> Result<Vec<SystemDeviceEntryDto>, IpcError> {
    devices::list_devices(log_bridge)
}

/// Lists immediate children of an OS directory bounded by `MAX_DIR_ENTRIES`.
///
/// # Errors
///
/// Returns [`IpcError`] on invalid/missing path or I/O failure.
pub(crate) fn list_directory(
    raw_path: &str,
    include_hidden: bool,
) -> Result<SystemDirListingDto, IpcError> {
    read_ops::list_directory(raw_path, include_hidden)
}

/// Lists desktop applications registered to open `raw_path`.
///
/// # Errors
///
/// Returns [`IpcError`] on invalid or missing path.
pub(crate) fn list_open_with_apps(raw_path: &str) -> Result<Vec<SystemAppInfoDto>, IpcError> {
    launch_ops::list_open_with_apps(raw_path)
}

/// Lists desktop places (Home, Known Folders, drives, and mounts).
#[must_use]
pub(crate) fn list_places() -> Vec<SystemPlaceEntryDto> {
    places_recents::list_places()
}

/// Lists bounded OS recent files (`<= 200`).
#[must_use]
pub(crate) fn list_recents(limit: Option<usize>) -> Vec<SystemFsEntryDto> {
    places_recents::list_recents(limit)
}

/// Lists OS Trash / Recycle Bin entries.
///
/// # Errors
///
/// Returns [`IpcError`] on Trash backend failure.
pub(crate) fn list_trash() -> Result<Vec<SystemTrashEntryDto>, IpcError> {
    trash_ops::list_trash()
}

/// Recursively measures folder byte totals and item counts without following symlinks.
///
/// # Errors
///
/// Returns [`IpcError`] on invalid/missing/symlink root, unreadable root, or cancellation.
pub(crate) fn measure_directory_size(
    raw_root: &str,
    cancel_flag: &AtomicBool,
) -> Result<SystemDirectorySizeDto, IpcError> {
    read_ops::measure_directory_size(raw_root, cancel_flag)
}

/// Mounts an unmounted removable desktop storage device and returns its refreshed descriptor.
///
/// # Errors
///
/// Returns [`IpcError`] on invalid, missing, unsupported, or OS mount failure.
pub(crate) fn mount_device(device_id: &str) -> Result<SystemDeviceEntryDto, IpcError> {
    devices::mount_device(device_id)
}

/// Moves OS files and directories into `target_dir` with conflict policy handling.
///
/// # Errors
///
/// Returns [`IpcError`] when validation, policy parsing, cancellation, or I/O fails.
pub(crate) fn move_entries(
    source_paths: &[String],
    target_dir: &str,
    options: &SystemFsTransferOptionsDto,
    cancel_flag: &AtomicBool,
    progress: &mut JobProgress,
) -> Result<Vec<SystemFsBatchOutcomeDto>, IpcError> {
    let policy = shared::ConflictPolicy::parse(options.conflict_policy.as_deref())?;
    transfer_ops::move_entries(source_paths, target_dir, policy, cancel_flag, progress)
}

/// Opens the user's preferred desktop terminal emulator in `directory_path`.
///
/// # Errors
///
/// Returns [`IpcError`] when path validation fails or terminal launch fails.
pub(crate) fn open_terminal(directory_path: &str) -> Result<(), IpcError> {
    launch_ops::open_terminal(directory_path)
}

/// Opens `raw_path` using the OS default app or an explicitly chosen desktop application.
///
/// # Errors
///
/// Returns [`IpcError`] when validation fails, the app is missing, or launch fails.
pub(crate) fn open_with_app(
    raw_path: &str,
    app_id: Option<&str>,
    app_handle: &AppHandle,
) -> Result<(), IpcError> {
    launch_ops::open_with_app(raw_path, app_id, app_handle)
}

/// Renames one OS entry in place without overwriting colliding siblings.
///
/// # Errors
///
/// Returns [`IpcError`] on invalid arguments, missing source, collision, or I/O failure.
pub(crate) fn rename_entry(raw_path: &str, new_name: &str) -> Result<SystemFsEntryDto, IpcError> {
    write_ops::rename_entry(raw_path, new_name)
}

/// Restores selected OS Trash entries back to their original paths.
///
/// # Errors
///
/// Returns [`IpcError`] on missing IDs, collision, or Trash failure.
pub(crate) fn restore_trash_entries(ids: &[String]) -> Result<(), IpcError> {
    trash_ops::restore_trash_entries(ids)
}

/// Runs a bounded, cancelable recursive search under `raw_root`.
///
/// # Errors
///
/// Returns [`IpcError`] on invalid/missing root or cancellation.
pub(crate) fn search_directory(
    raw_root: &str,
    options: &SystemFsSearchOptionsDto,
    cancel_flag: &AtomicBool,
    progress: &mut JobProgress,
) -> Result<Vec<SystemFsEntryDto>, IpcError> {
    read_ops::search_directory(raw_root, options, cancel_flag, progress)
}

/// Sets the OS default desktop application for the MIME type of `raw_path` (Linux only).
///
/// # Errors
///
/// Returns [`IpcError`] on unsupported OS, invalid/missing path or app, or XDG write failure.
pub(crate) fn set_default_app(
    raw_path: &str,
    app_id: &str,
) -> Result<SystemDefaultAppDto, IpcError> {
    launch_ops::set_default_app(raw_path, app_id)
}

/// Toggles POSIX executable bits on Linux (`IpcError::SystemFsUnsupported` on Windows).
///
/// # Errors
///
/// Returns [`IpcError`] on unsupported platform, invalid path, or permission failure.
pub(crate) fn set_executable(
    raw_path: &str,
    executable: bool,
) -> Result<SystemFsEntryDto, IpcError> {
    write_ops::set_executable(raw_path, executable)
}

/// Updates file or directory permissions (POSIX 9-bit modes on Linux, read-only on Windows).
///
/// # Errors
///
/// Returns [`IpcError`] on unsupported platform options, invalid/symlink path, cancellation, or I/O failure.
pub(crate) fn set_permissions(
    raw_path: &str,
    options: &SystemFsPermissionsOptionsDto,
    cancel_flag: &AtomicBool,
) -> Result<SystemFsEntryDto, IpcError> {
    write_ops::set_permissions(raw_path, options, cancel_flag)
}

/// Returns normalized metadata for one OS entry without following symlinks.
///
/// # Errors
///
/// Returns [`IpcError`] on invalid or missing path.
pub(crate) fn stat_path(raw_path: &str) -> Result<SystemFsEntryDto, IpcError> {
    read_ops::stat_path(raw_path)
}

/// Moves validated paths into the desktop OS Trash / Recycle Bin and returns the created Trash IDs.
///
/// # Errors
///
/// Returns [`IpcError`] on invalid/root paths, missing files, or Trash failure.
pub(crate) fn trash_entries(paths: &[String]) -> Result<Vec<String>, IpcError> {
    trash_ops::trash_entries(paths)
}

/// Unmounts a currently mounted non-system desktop storage device.
///
/// # Errors
///
/// Returns [`IpcError`] on invalid, protected, missing, busy, or OS unmount failure.
pub(crate) fn unmount_device(
    device_id: &str,
    log_bridge: Option<&CoreBridge>,
) -> Result<(), IpcError> {
    devices::unmount_device(device_id, log_bridge)
}

#[cfg(test)]
#[path = "desktop_tests.rs"]
mod tests;
