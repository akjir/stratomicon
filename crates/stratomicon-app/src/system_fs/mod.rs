// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Desktop-only `context.systemFs` host capability backend (`STRAT-PLUGIN 0.3.0`).
//!
//! All operations execute exclusively through Tauri desktop IPC after `CoreApi` verifies
//! hash-pinned plugin host-permission approvals. Android mobile targets compile cleanly via
//! explicit [`crate::error::IpcError::SystemFsUnavailable`] stubs in `android_stub`.

#[cfg(target_os = "android")]
mod android_stub;
#[cfg(not(target_os = "android"))]
mod archive_extract;
#[cfg(not(target_os = "android"))]
mod archive_ops;
#[cfg(not(target_os = "android"))]
mod archive_staging;
#[cfg(not(target_os = "android"))]
mod archive_tar;
#[cfg(not(target_os = "android"))]
mod archive_tar_extract;
#[cfg(not(target_os = "android"))]
mod archive_zip;
#[cfg(not(target_os = "android"))]
mod archive_zip_extract;
#[cfg(not(target_os = "android"))]
mod desktop;
#[cfg(not(target_os = "android"))]
mod device_watcher;
#[cfg(not(target_os = "android"))]
mod devices;
#[cfg(not(target_os = "android"))]
mod devices_common;
#[cfg(target_os = "linux")]
mod devices_linux;
#[cfg(target_os = "windows")]
mod devices_windows;
pub(crate) mod dto;
pub(crate) mod grants;
mod jobs;
#[cfg(not(target_os = "android"))]
mod launch_ops;
#[cfg(target_os = "linux")]
mod linux_desktop_apps;
#[cfg(not(target_os = "android"))]
mod places_recents;
#[cfg(not(target_os = "android"))]
mod read_ops;
mod runtime;
mod shared;
#[cfg(not(target_os = "android"))]
mod transfer_ops;
#[cfg(not(target_os = "android"))]
mod trash_ops;
#[cfg(not(target_os = "android"))]
mod watcher;
#[cfg(not(target_os = "android"))]
mod write_ops;

use std::collections::BTreeSet;

use stratomicon_core::PluginPermission;

use self::dto::SystemFsCapabilitiesDto;

#[cfg(target_os = "android")]
pub(crate) use android_stub::{
    compress_entries, copy_entries, create_directory, create_file, create_symlink,
    delete_permanently, eject_device, empty_trash, extract_archive, get_disk_space, list_devices,
    list_directory, list_open_with_apps, list_places, list_recents, list_trash,
    measure_directory_size, mount_device, move_entries, open_terminal, open_with_app, rename_entry,
    restore_trash_entries, search_directory, set_default_app, set_executable, set_permissions,
    stat_path, trash_entries, unmount_device,
};
#[cfg(not(target_os = "android"))]
pub(crate) use desktop::{
    compress_entries, copy_entries, create_directory, create_file, create_symlink,
    delete_permanently, eject_device, empty_trash, extract_archive, get_disk_space, list_devices,
    list_directory, list_open_with_apps, list_places, list_recents, list_trash,
    measure_directory_size, mount_device, move_entries, open_terminal, open_with_app, rename_entry,
    restore_trash_entries, search_directory, set_default_app, set_executable, set_permissions,
    stat_path, trash_entries, unmount_device,
};
pub(crate) use grants::is_valid_grant_token;
pub(crate) use jobs::{JobLease, JobProgress, JobProgressEmitter};
pub(crate) use runtime::SystemFsRuntime;
pub(crate) use shared::build_capabilities;

/// Returns capability flags reflecting OS support and currently approved plugin permissions.
#[must_use]
pub(crate) fn get_capabilities(approved: &BTreeSet<PluginPermission>) -> SystemFsCapabilitiesDto {
    build_capabilities(approved)
}
