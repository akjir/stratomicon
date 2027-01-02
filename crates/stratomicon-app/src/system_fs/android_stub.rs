// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Android mobile stubs for desktop-only `context.systemFs` host capability operations.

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

/// Mobile stub rejecting archive compression on Android.
///
/// # Errors
///
/// Always returns [`IpcError::SystemFsUnavailable`].
pub(crate) fn compress_entries(
    _paths: &[String],
    _target_archive_path: &str,
    _options: &SystemFsCompressOptionsDto,
    _cancel_flag: &AtomicBool,
    _progress: &mut JobProgress,
) -> Result<SystemFsEntryDto, IpcError> {
    Err(IpcError::SystemFsUnavailable)
}

/// Mobile stub rejecting system filesystem copy on Android.
///
/// # Errors
///
/// Always returns [`IpcError::SystemFsUnavailable`].
pub(crate) fn copy_entries(
    _source_paths: &[String],
    _target_dir: &str,
    _options: &SystemFsTransferOptionsDto,
    _cancel_flag: &AtomicBool,
    _progress: &mut JobProgress,
) -> Result<Vec<SystemFsBatchOutcomeDto>, IpcError> {
    Err(IpcError::SystemFsUnavailable)
}

/// Mobile stub rejecting system directory creation on Android.
///
/// # Errors
///
/// Always returns [`IpcError::SystemFsUnavailable`].
pub(crate) fn create_directory(
    _parent_path: &str,
    _name: &str,
) -> Result<SystemFsEntryDto, IpcError> {
    Err(IpcError::SystemFsUnavailable)
}

/// Mobile stub rejecting system file creation on Android.
///
/// # Errors
///
/// Always returns [`IpcError::SystemFsUnavailable`].
pub(crate) fn create_file(_parent_path: &str, _name: &str) -> Result<SystemFsEntryDto, IpcError> {
    Err(IpcError::SystemFsUnavailable)
}

/// Mobile stub rejecting system symlink creation on Android.
///
/// # Errors
///
/// Always returns [`IpcError::SystemFsUnavailable`].
pub(crate) fn create_symlink(
    _parent_path: &str,
    _name: &str,
    _target_path: &str,
    _options: &SystemFsCreateSymlinkOptionsDto,
) -> Result<SystemFsEntryDto, IpcError> {
    Err(IpcError::SystemFsUnavailable)
}

/// Mobile stub rejecting permanent system deletion on Android.
///
/// # Errors
///
/// Always returns [`IpcError::SystemFsUnavailable`].
pub(crate) fn delete_permanently(
    _paths: &[String],
    _cancel_flag: &AtomicBool,
    _progress: &mut JobProgress,
) -> Result<(), IpcError> {
    Err(IpcError::SystemFsUnavailable)
}

/// Mobile stub rejecting removable device eject on Android.
///
/// # Errors
///
/// Always returns [`IpcError::SystemFsUnavailable`].
pub(crate) fn eject_device(
    _device_id: &str,
    _log_bridge: Option<&CoreBridge>,
) -> Result<(), IpcError> {
    Err(IpcError::SystemFsUnavailable)
}

/// Mobile stub rejecting OS Trash empty on Android.
///
/// # Errors
///
/// Always returns [`IpcError::SystemFsUnavailable`].
pub(crate) fn empty_trash() -> Result<(), IpcError> {
    Err(IpcError::SystemFsUnavailable)
}

/// Mobile stub rejecting archive extraction on Android.
///
/// # Errors
///
/// Always returns [`IpcError::SystemFsUnavailable`].
pub(crate) fn extract_archive(
    _archive_path: &str,
    _target_dir: &str,
    _options: &SystemFsExtractOptionsDto,
    _cancel_flag: &AtomicBool,
) -> Result<SystemFsExtractResultDto, IpcError> {
    Err(IpcError::SystemFsUnavailable)
}

/// Mobile stub rejecting disk space inspection on Android.
///
/// # Errors
///
/// Always returns [`IpcError::SystemFsUnavailable`].
pub(crate) fn get_disk_space(
    _raw_path: &str,
    _log_bridge: Option<&CoreBridge>,
) -> Result<SystemDiskSpaceDto, IpcError> {
    Err(IpcError::SystemFsUnavailable)
}

/// Mobile stub rejecting storage device listing on Android.
///
/// # Errors
///
/// Always returns [`IpcError::SystemFsUnavailable`].
pub(crate) fn list_devices(
    _log_bridge: Option<&CoreBridge>,
) -> Result<Vec<SystemDeviceEntryDto>, IpcError> {
    Err(IpcError::SystemFsUnavailable)
}

/// Mobile stub rejecting system directory listing on Android.
///
/// # Errors
///
/// Always returns [`IpcError::SystemFsUnavailable`].
pub(crate) fn list_directory(
    _raw_path: &str,
    _include_hidden: bool,
) -> Result<SystemDirListingDto, IpcError> {
    Err(IpcError::SystemFsUnavailable)
}

/// Mobile stub rejecting OS app listing on Android.
///
/// # Errors
///
/// Always returns [`IpcError::SystemFsUnavailable`].
pub(crate) fn list_open_with_apps(_raw_path: &str) -> Result<Vec<SystemAppInfoDto>, IpcError> {
    Err(IpcError::SystemFsUnavailable)
}

/// Mobile stub rejecting system places listing on Android.
///
/// # Errors
///
/// Always returns [`IpcError::SystemFsUnavailable`].
pub(crate) fn list_places() -> Result<Vec<SystemPlaceEntryDto>, IpcError> {
    Err(IpcError::SystemFsUnavailable)
}

/// Mobile stub rejecting recent files listing on Android.
///
/// # Errors
///
/// Always returns [`IpcError::SystemFsUnavailable`].
pub(crate) fn list_recents(_limit: Option<usize>) -> Result<Vec<SystemFsEntryDto>, IpcError> {
    Err(IpcError::SystemFsUnavailable)
}

/// Mobile stub rejecting OS Trash listing on Android.
///
/// # Errors
///
/// Always returns [`IpcError::SystemFsUnavailable`].
pub(crate) fn list_trash() -> Result<Vec<SystemTrashEntryDto>, IpcError> {
    Err(IpcError::SystemFsUnavailable)
}

/// Mobile stub rejecting recursive folder size measurement on Android.
///
/// # Errors
///
/// Always returns [`IpcError::SystemFsUnavailable`].
pub(crate) fn measure_directory_size(
    _raw_root: &str,
    _cancel_flag: &AtomicBool,
) -> Result<SystemDirectorySizeDto, IpcError> {
    Err(IpcError::SystemFsUnavailable)
}

/// Mobile stub rejecting removable device mount on Android.
///
/// # Errors
///
/// Always returns [`IpcError::SystemFsUnavailable`].
pub(crate) fn mount_device(_device_id: &str) -> Result<SystemDeviceEntryDto, IpcError> {
    Err(IpcError::SystemFsUnavailable)
}

/// Mobile stub rejecting system filesystem moves on Android.
///
/// # Errors
///
/// Always returns [`IpcError::SystemFsUnavailable`].
pub(crate) fn move_entries(
    _source_paths: &[String],
    _target_dir: &str,
    _options: &SystemFsTransferOptionsDto,
    _cancel_flag: &AtomicBool,
    _progress: &mut JobProgress,
) -> Result<Vec<SystemFsBatchOutcomeDto>, IpcError> {
    Err(IpcError::SystemFsUnavailable)
}

/// Mobile stub rejecting terminal launch on Android.
///
/// # Errors
///
/// Always returns [`IpcError::SystemFsUnavailable`].
pub(crate) fn open_terminal(_directory_path: &str) -> Result<(), IpcError> {
    Err(IpcError::SystemFsUnavailable)
}

/// Mobile stub rejecting explicit app launch on Android.
///
/// # Errors
///
/// Always returns [`IpcError::SystemFsUnavailable`].
pub(crate) fn open_with_app(
    _raw_path: &str,
    _app_id: Option<&str>,
    _app_handle: &AppHandle,
) -> Result<(), IpcError> {
    Err(IpcError::SystemFsUnavailable)
}

/// Mobile stub rejecting system rename on Android.
///
/// # Errors
///
/// Always returns [`IpcError::SystemFsUnavailable`].
pub(crate) fn rename_entry(_raw_path: &str, _new_name: &str) -> Result<SystemFsEntryDto, IpcError> {
    Err(IpcError::SystemFsUnavailable)
}

/// Mobile stub rejecting Trash restoration on Android.
///
/// # Errors
///
/// Always returns [`IpcError::SystemFsUnavailable`].
pub(crate) fn restore_trash_entries(_ids: &[String]) -> Result<(), IpcError> {
    Err(IpcError::SystemFsUnavailable)
}

/// Mobile stub rejecting system directory search on Android.
///
/// # Errors
///
/// Always returns [`IpcError::SystemFsUnavailable`].
pub(crate) fn search_directory(
    _raw_root: &str,
    _options: &SystemFsSearchOptionsDto,
    _cancel_flag: &AtomicBool,
    _progress: &mut JobProgress,
) -> Result<Vec<SystemFsEntryDto>, IpcError> {
    Err(IpcError::SystemFsUnavailable)
}

/// Mobile stub rejecting `setDefaultApp` on Android.
///
/// # Errors
///
/// Always returns [`IpcError::SystemFsUnavailable`].
pub(crate) fn set_default_app(
    _raw_path: &str,
    _app_id: &str,
) -> Result<SystemDefaultAppDto, IpcError> {
    Err(IpcError::SystemFsUnavailable)
}

/// Mobile stub rejecting `setExecutable` on Android.
///
/// # Errors
///
/// Always returns [`IpcError::SystemFsUnavailable`].
pub(crate) fn set_executable(
    _raw_path: &str,
    _executable: bool,
) -> Result<SystemFsEntryDto, IpcError> {
    Err(IpcError::SystemFsUnavailable)
}

/// Mobile stub rejecting `setPermissions` on Android.
///
/// # Errors
///
/// Always returns [`IpcError::SystemFsUnavailable`].
pub(crate) fn set_permissions(
    _raw_path: &str,
    _options: &SystemFsPermissionsOptionsDto,
    _cancel_flag: &AtomicBool,
) -> Result<SystemFsEntryDto, IpcError> {
    Err(IpcError::SystemFsUnavailable)
}

/// Mobile stub rejecting `statPath` on Android.
///
/// # Errors
///
/// Always returns [`IpcError::SystemFsUnavailable`].
pub(crate) fn stat_path(_raw_path: &str) -> Result<SystemFsEntryDto, IpcError> {
    Err(IpcError::SystemFsUnavailable)
}

/// Mobile stub rejecting OS Trash moves on Android.
///
/// # Errors
///
/// Always returns [`IpcError::SystemFsUnavailable`].
pub(crate) fn trash_entries(_paths: &[String]) -> Result<Vec<String>, IpcError> {
    Err(IpcError::SystemFsUnavailable)
}

/// Mobile stub rejecting removable device unmount on Android.
///
/// # Errors
///
/// Always returns [`IpcError::SystemFsUnavailable`].
pub(crate) fn unmount_device(
    _device_id: &str,
    _log_bridge: Option<&CoreBridge>,
) -> Result<(), IpcError> {
    Err(IpcError::SystemFsUnavailable)
}
