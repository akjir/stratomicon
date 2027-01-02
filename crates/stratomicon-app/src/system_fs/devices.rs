// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Platform dispatcher for desktop disk space, removable storage inventory, and mount/unmount/eject
//! operations (`system_fs:read`, `system_devices:*`).

use std::collections::BTreeMap;
use std::path::PathBuf;

use stratomicon_protocol::CoreBridge;

use crate::error::IpcError;

use super::devices_common::validate_device_id;
#[cfg(target_os = "linux")]
use super::devices_linux;
#[cfg(target_os = "windows")]
use super::devices_windows;
use super::dto::{SystemDeviceEntryDto, SystemDiskSpaceDto};

#[cfg(target_os = "linux")]
pub(super) use super::devices_common::deterministic_mount_place_id;
pub(super) use super::devices_common::{diff_device_snapshots, DeviceDiffNotice};

/// Queries disk capacity metadata for multiple paths in one batched OS operation for `listPlaces`,
/// reusing already-fetched `devices` on Windows to avoid spawning a redundant PowerShell probe.
#[must_use]
pub(super) fn batch_disk_space_for_paths_with_devices(
    paths: &[PathBuf],
    devices: &[SystemDeviceEntryDto],
) -> BTreeMap<String, SystemDiskSpaceDto> {
    if paths.is_empty() {
        return BTreeMap::new();
    }
    #[cfg(target_os = "linux")]
    {
        let _ = devices;
        devices_linux::batch_disk_space_for_paths(paths)
    }
    #[cfg(target_os = "windows")]
    {
        devices_windows::batch_disk_space_for_paths_with_devices(paths, devices)
    }
    #[cfg(not(any(target_os = "linux", target_os = "windows")))]
    {
        let _ = (paths, devices);
        BTreeMap::new()
    }
}

/// Safely unmounts and ejects or powers off a removable desktop storage device.
///
/// # Errors
///
/// Returns [`IpcError`] when `device_id` is invalid, missing, protected, busy, or eject fails.
pub(super) fn eject_device(
    raw_device_id: &str,
    log_bridge: Option<&CoreBridge>,
) -> Result<(), IpcError> {
    let device_id = validate_device_id(raw_device_id)?;
    #[cfg(target_os = "linux")]
    {
        let _ = log_bridge;
        devices_linux::eject_device(device_id)
    }
    #[cfg(target_os = "windows")]
    {
        devices_windows::eject_device(device_id, log_bridge)
    }
    #[cfg(not(any(target_os = "linux", target_os = "windows")))]
    {
        let _ = (device_id, log_bridge);
        Err(IpcError::SystemFsUnsupported)
    }
}

/// Queries total, free, and available disk space plus filesystem metadata for `raw_path`.
///
/// # Errors
///
/// Returns [`IpcError`] when `raw_path` is invalid, missing, or the OS query fails.
pub(super) fn get_disk_space(
    raw_path: &str,
    log_bridge: Option<&CoreBridge>,
) -> Result<SystemDiskSpaceDto, IpcError> {
    #[cfg(target_os = "linux")]
    {
        let _ = log_bridge;
        devices_linux::get_disk_space(raw_path)
    }
    #[cfg(target_os = "windows")]
    {
        devices_windows::get_disk_space(raw_path, log_bridge)
    }
    #[cfg(not(any(target_os = "linux", target_os = "windows")))]
    {
        let _ = (raw_path, log_bridge);
        Err(IpcError::SystemFsUnsupported)
    }
}

/// Lists attached desktop storage and removable devices bounded to `MAX_SYSTEM_DEVICES`.
///
/// # Errors
///
/// Returns [`IpcError`] when the platform is unsupported or device enumeration fails.
pub(super) fn list_devices(
    log_bridge: Option<&CoreBridge>,
) -> Result<Vec<SystemDeviceEntryDto>, IpcError> {
    #[cfg(target_os = "linux")]
    {
        devices_linux::list_devices(log_bridge)
    }
    #[cfg(target_os = "windows")]
    {
        devices_windows::list_devices(log_bridge)
    }
    #[cfg(not(any(target_os = "linux", target_os = "windows")))]
    {
        let _ = log_bridge;
        Err(IpcError::SystemFsUnsupported)
    }
}

/// Best-effort non-throwing storage device listing used internally to enrich `listPlaces()`.
#[must_use]
pub(super) fn list_devices_for_places() -> Vec<SystemDeviceEntryDto> {
    list_devices(None).unwrap_or_default()
}

/// Mounts an unmounted removable desktop storage device and returns its updated descriptor.
///
/// # Errors
///
/// Returns [`IpcError`] when `device_id` is invalid, missing, unsupported on this OS, or mount fails.
pub(super) fn mount_device(raw_device_id: &str) -> Result<SystemDeviceEntryDto, IpcError> {
    let device_id = validate_device_id(raw_device_id)?;
    #[cfg(target_os = "linux")]
    {
        devices_linux::mount_device(device_id)
    }
    #[cfg(target_os = "windows")]
    {
        let _ = device_id;
        Err(IpcError::SystemFsUnsupported)
    }
    #[cfg(not(any(target_os = "linux", target_os = "windows")))]
    {
        let _ = device_id;
        Err(IpcError::SystemFsUnsupported)
    }
}

/// Unmounts a currently mounted non-system desktop storage device.
///
/// # Errors
///
/// Returns [`IpcError`] when `device_id` is invalid, missing, protected, busy, or unmount fails.
pub(super) fn unmount_device(
    raw_device_id: &str,
    log_bridge: Option<&CoreBridge>,
) -> Result<(), IpcError> {
    let device_id = validate_device_id(raw_device_id)?;
    #[cfg(target_os = "linux")]
    {
        let _ = log_bridge;
        devices_linux::unmount_device(device_id)
    }
    #[cfg(target_os = "windows")]
    {
        devices_windows::unmount_device(device_id, log_bridge)
    }
    #[cfg(not(any(target_os = "linux", target_os = "windows")))]
    {
        let _ = (device_id, log_bridge);
        Err(IpcError::SystemFsUnsupported)
    }
}
