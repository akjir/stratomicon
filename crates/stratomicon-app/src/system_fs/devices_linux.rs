// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Linux disk capacity (`stat -f`, `/proc/mounts`) and removable device inventory / control
//! backed by `org.freedesktop.UDisks2` over D-Bus with `/proc/mounts` + `/sys/block` fallback.

use std::collections::{BTreeMap, HashMap};
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use dbus::arg::{prop_cast, PropMap, RefArg};
use dbus::blocking::stdintf::org_freedesktop_dbus::ObjectManager;
use dbus::blocking::Connection;
use dbus::channel::MatchingReceiver;
use dbus::message::MatchRule;
use dbus::Path as DbusPath;
use stratomicon_core::{LogLevel, LogSubsystem};
use stratomicon_protocol::CoreBridge;

use crate::error::IpcError;

use super::devices_common::{
    decode_proc_mount_path, deterministic_mount_place_id, is_protected_linux_mount,
    normalize_bus_type, run_command_bounded_stdout, DEVICE_ACTION_TIMEOUT,
    MAX_SUBPROCESS_STDOUT_BYTES, MAX_SYSTEM_DEVICES, SUBPROCESS_TIMEOUT,
};
use super::dto::{SystemDeviceEntryDto, SystemDiskSpaceDto};
use super::shared::validate_system_path;

/// Maximum bytes read from `/proc/mounts` (8 MiB).
const MAX_PROC_MOUNTS_BYTES: u64 = 8 * 1024 * 1024;

/// Maximum bytes read from small `/sys/class/block/...` attribute files (4 KiB).
const MAX_SYSFS_ATTR_BYTES: u64 = 4_096;

/// `UDisks2` D-Bus block object path prefix.
const UDISKS2_BLOCK_PREFIX: &str = "/org/freedesktop/UDisks2/block_devices/";

/// Canonical `device_id` prefix for `UDisks2` block objects.
const UDISKS2_DEVICE_ID_PREFIX: &str = "udisks2:";

/// `UDisks2` D-Bus service destination name.
const UDISKS2_SERVICE: &str = "org.freedesktop.UDisks2";

/// `UDisks2` `ObjectManager` root object path.
const UDISKS2_ROOT_PATH: &str = "/org/freedesktop/UDisks2";

/// Maximum paths sent to one batched `stat -f` invocation.
const MAX_STAT_FS_BATCH_PATHS: usize = 64;

/// Parsed Linux `/proc/mounts` record for mount-point resolution and read-only detection.
#[derive(Clone, Debug, Eq, PartialEq)]
struct LinuxMountRecord {
    device: String,
    fs_type: String,
    is_read_only: bool,
    mount_path: String,
}

/// Extracted `org.freedesktop.UDisks2.Drive` properties indexed by D-Bus drive object path.
#[derive(Clone, Debug, Default)]
struct UDisks2DriveInfo {
    bus_type: String,
    can_power_off: bool,
    ejectable: bool,
    is_removable: bool,
    model: Option<String>,
}

/// Extracted `org.freedesktop.UDisks2.Block` + `Filesystem` snapshot for action validation.
#[derive(Clone, Debug)]
struct UDisks2BlockEntry {
    drive_path: Option<String>,
    dto: SystemDeviceEntryDto,
    hint_ignore: bool,
    hint_system: bool,
    mount_points: Vec<String>,
    object_path: String,
}

/// Queries disk capacity metadata for multiple paths in one batched `stat -f` invocation,
/// falling back to per-path probes only if a stale mount causes the batch to fail.
#[must_use]
pub(super) fn batch_disk_space_for_paths(
    paths: &[PathBuf],
) -> BTreeMap<String, SystemDiskSpaceDto> {
    let mut results = BTreeMap::new();
    let mounts = read_linux_mounts().unwrap_or_default();
    let unique_paths: Vec<PathBuf> = paths
        .iter()
        .take(MAX_STAT_FS_BATCH_PATHS)
        .cloned()
        .collect();
    if unique_paths.is_empty() {
        return results;
    }

    if let Some(batch_stats) = query_stat_fs_batch(&unique_paths) {
        for (path, maybe_stat) in unique_paths.iter().zip(batch_stats) {
            if let Some((total_bytes, free_bytes, available_bytes)) = maybe_stat {
                insert_disk_space_result(
                    &mut results,
                    path,
                    &mounts,
                    total_bytes,
                    free_bytes,
                    available_bytes,
                );
            }
        }
        return results;
    }

    // Partial failure fallback: probe healthy paths individually so one stale mount cannot hide others.
    for path in &unique_paths {
        if let Some((total_bytes, free_bytes, available_bytes)) = query_stat_fs_single(path) {
            insert_disk_space_result(
                &mut results,
                path,
                &mounts,
                total_bytes,
                free_bytes,
                available_bytes,
            );
        }
    }
    results
}

/// Unmounts every mounted partition on the target removable drive and calls `Drive.Eject` or `Drive.PowerOff`.
///
/// # Errors
///
/// Returns [`IpcError`] on invalid/missing/protected/non-removable target, busy mount, or D-Bus error.
pub(super) fn eject_device(device_id: &str) -> Result<(), IpcError> {
    let target_object_path = resolve_udisks2_block_object_path(device_id)?;
    let connection = Connection::new_system().map_err(|_| IpcError::SystemFsOperationFailed)?;
    let objects = fetch_udisks2_objects(&connection, SUBPROCESS_TIMEOUT)?;
    let (drives, blocks) = parse_udisks2_inventory(&objects, &BTreeMap::new());
    let target = blocks
        .iter()
        .find(|entry| entry.object_path == target_object_path)
        .ok_or(IpcError::SystemFsNotFound)?;

    if !target.dto.is_removable || !target.dto.can_eject {
        return Err(IpcError::SystemFsInvalidPath);
    }
    let Some(drive_path) = target.drive_path.as_deref() else {
        return Err(IpcError::SystemFsUnsupported);
    };
    let drive_info = drives.get(drive_path).ok_or(IpcError::SystemFsNotFound)?;

    // Reject eject if ANY partition on the physical drive hosts a protected OS mount.
    let sibling_blocks: Vec<&UDisks2BlockEntry> = blocks
        .iter()
        .filter(|entry| entry.drive_path.as_deref() == Some(drive_path))
        .collect();
    for block in &sibling_blocks {
        if block
            .mount_points
            .iter()
            .any(|mount| is_protected_linux_mount(mount))
        {
            return Err(IpcError::SystemFsInvalidPath);
        }
    }

    // Unmount all currently mounted filesystems on this physical drive before powering off.
    for block in &sibling_blocks {
        if !block.mount_points.is_empty() {
            call_udisks2_unmount(&connection, &block.object_path)?;
        }
    }

    let drive_proxy = connection.with_proxy(UDISKS2_SERVICE, drive_path, DEVICE_ACTION_TIMEOUT);
    let options: PropMap = PropMap::new();
    if drive_info.ejectable {
        let (): () = drive_proxy
            .method_call("org.freedesktop.UDisks2.Drive", "Eject", (options,))
            .map_err(|error| map_udisks2_dbus_error(&error))?;
        return Ok(());
    }
    if drive_info.can_power_off {
        let (): () = drive_proxy
            .method_call("org.freedesktop.UDisks2.Drive", "PowerOff", (options,))
            .map_err(|error| map_udisks2_dbus_error(&error))?;
        return Ok(());
    }
    Ok(())
}

/// Queries total, free, and available disk space plus mount metadata for one validated Linux path.
///
/// # Errors
///
/// Returns [`IpcError`] when `raw_path` is invalid, missing, or `stat -f` fails.
pub(super) fn get_disk_space(raw_path: &str) -> Result<SystemDiskSpaceDto, IpcError> {
    let validated = validate_system_path(raw_path)?;
    if !validated.exists() {
        return Err(IpcError::SystemFsNotFound);
    }
    let (total_bytes, free_bytes, available_bytes) =
        query_stat_fs_single(&validated).ok_or(IpcError::SystemFsOperationFailed)?;
    let mounts = read_linux_mounts().unwrap_or_default();
    let canonical = fs::canonicalize(&validated).unwrap_or_else(|_| validated.clone());
    let canonical_text = canonical.to_string_lossy();
    let mount_record = find_longest_mount_for_path(&mounts, &canonical_text);
    Ok(SystemDiskSpaceDto {
        available_bytes,
        free_bytes,
        fs_type: mount_record.map(|record| record.fs_type.clone()),
        is_read_only: mount_record.is_some_and(|record| record.is_read_only),
        path: validated.to_string_lossy().into_owned(),
        total_bytes,
    })
}

/// Lists attached Linux storage devices via `UDisks2` over D-Bus, logging fallback diagnostics
/// at `Debug` before falling back to `/proc/mounts` + `/sys/block`.
///
/// # Errors
///
/// Returns [`IpcError::SystemFsOperationFailed`] when both `UDisks2` and `/proc/mounts` fail.
pub(super) fn list_devices(
    log_bridge: Option<&CoreBridge>,
) -> Result<Vec<SystemDeviceEntryDto>, IpcError> {
    match list_devices_via_udisks2() {
        Ok(devices) => Ok(devices),
        Err(error) => {
            if let Some(bridge) = log_bridge {
                let error_code = error.code();
                let _ = bridge.log_event_lazy(
                    LogLevel::Debug,
                    LogSubsystem::Transport,
                    "system_fs.devices.udisks2_fallback",
                    None,
                    |fields| {
                        fields.insert("error_code".to_owned(), error_code.to_owned());
                        fields.insert("fallback".to_owned(), "proc_mounts".to_owned());
                    },
                );
            }
            list_devices_via_proc_mounts_fallback()
        }
    }
}

/// Mounts an unmounted `UDisks2` block filesystem and returns its refreshed [`SystemDeviceEntryDto`].
///
/// # Errors
///
/// Returns [`IpcError`] when `device_id` is invalid, missing, ignored, or `UDisks2` mount fails.
pub(super) fn mount_device(device_id: &str) -> Result<SystemDeviceEntryDto, IpcError> {
    let target_object_path = resolve_udisks2_block_object_path(device_id)?;
    let connection = Connection::new_system().map_err(|_| IpcError::SystemFsOperationFailed)?;
    let objects = fetch_udisks2_objects(&connection, SUBPROCESS_TIMEOUT)?;
    let (_, blocks) = parse_udisks2_inventory(&objects, &BTreeMap::new());
    let target = blocks
        .iter()
        .find(|entry| entry.object_path == target_object_path)
        .ok_or(IpcError::SystemFsNotFound)?;

    if target.hint_ignore || (target.hint_system && !target.dto.is_removable) {
        return Err(IpcError::SystemFsInvalidPath);
    }
    if target.dto.is_mounted {
        return Ok(enrich_single_device_with_disk_space(target.dto.clone()));
    }

    let proxy = connection.with_proxy(UDISKS2_SERVICE, &target_object_path, DEVICE_ACTION_TIMEOUT);
    let options: PropMap = PropMap::new();
    let (_mounted_path,): (String,) = proxy
        .method_call("org.freedesktop.UDisks2.Filesystem", "Mount", (options,))
        .map_err(|error| map_udisks2_dbus_error(&error))?;

    let refreshed_objects = fetch_udisks2_objects(&connection, SUBPROCESS_TIMEOUT)?;
    let (_, refreshed_blocks) = parse_udisks2_inventory(&refreshed_objects, &BTreeMap::new());
    let updated = refreshed_blocks
        .into_iter()
        .find(|entry| entry.object_path == target_object_path)
        .map(|entry| entry.dto)
        .ok_or(IpcError::SystemFsNotFound)?;
    Ok(enrich_single_device_with_disk_space(updated))
}

/// Runs the Linux `UDisks2` D-Bus signal monitor until `stop_flag` becomes true, invoking `on_signal`
/// whenever `UDisks2` emits `InterfacesAdded`, `InterfacesRemoved`, or `PropertiesChanged`, and
/// invoking `on_idle_tick` after each poll slice so pending permission revocations drain promptly.
///
/// Returns `Ok(())` on clean shutdown or `Err(())` when the D-Bus system bus is unavailable so
/// the caller can fall back to interruptible polling.
pub(super) fn run_udisks2_signal_monitor(
    stop_flag: &AtomicBool,
    mut on_signal: impl FnMut(),
    mut on_idle_tick: impl FnMut(),
) -> Result<(), ()> {
    let connection = Connection::new_system().map_err(|_| ())?;
    let dirty = Arc::new(AtomicBool::new(false));
    let rules = [
        MatchRule::new_signal("org.freedesktop.DBus.ObjectManager", "InterfacesAdded")
            .with_sender(UDISKS2_SERVICE),
        MatchRule::new_signal("org.freedesktop.DBus.ObjectManager", "InterfacesRemoved")
            .with_sender(UDISKS2_SERVICE),
        MatchRule::new_signal("org.freedesktop.DBus.Properties", "PropertiesChanged")
            .with_sender(UDISKS2_SERVICE),
    ];

    for rule in rules {
        connection
            .add_match_no_cb(&rule.match_str())
            .map_err(|_| ())?;
        let signal_dirty = Arc::clone(&dirty);
        connection.start_receive(
            rule,
            Box::new(move |_message, _conn| {
                signal_dirty.store(true, Ordering::Release);
                true
            }),
        );
    }

    while !stop_flag.load(Ordering::Acquire) {
        if connection.process(Duration::from_millis(200)).is_err() {
            return Err(());
        }
        on_idle_tick();
        if stop_flag.load(Ordering::Acquire) {
            break;
        }
        if dirty.swap(false, Ordering::AcqRel) {
            on_signal();
        }
    }
    Ok(())
}

/// Unmounts a currently mounted non-system `UDisks2` block filesystem.
///
/// # Errors
///
/// Returns [`IpcError`] on invalid, missing, protected, busy, or D-Bus failure.
pub(super) fn unmount_device(device_id: &str) -> Result<(), IpcError> {
    let target_object_path = resolve_udisks2_block_object_path(device_id)?;
    let connection = Connection::new_system().map_err(|_| IpcError::SystemFsOperationFailed)?;
    let objects = fetch_udisks2_objects(&connection, SUBPROCESS_TIMEOUT)?;
    let (_, blocks) = parse_udisks2_inventory(&objects, &BTreeMap::new());
    let target = blocks
        .iter()
        .find(|entry| entry.object_path == target_object_path)
        .ok_or(IpcError::SystemFsNotFound)?;

    if !target.dto.can_unmount
        || target.mount_points.is_empty()
        || (target.hint_system && !target.dto.is_removable)
        || target
            .mount_points
            .iter()
            .any(|mount| is_protected_linux_mount(mount))
    {
        return Err(IpcError::SystemFsInvalidPath);
    }

    call_udisks2_unmount(&connection, &target_object_path)
}

/// Invokes `org.freedesktop.UDisks2.Filesystem.Unmount({})` with sanitized error mapping.
fn call_udisks2_unmount(connection: &Connection, object_path: &str) -> Result<(), IpcError> {
    let proxy = connection.with_proxy(UDISKS2_SERVICE, object_path, DEVICE_ACTION_TIMEOUT);
    let options: PropMap = PropMap::new();
    let (): () = proxy
        .method_call("org.freedesktop.UDisks2.Filesystem", "Unmount", (options,))
        .map_err(|error| map_udisks2_dbus_error(&error))?;
    Ok(())
}

/// Populates disk-space fields on one mounted [`SystemDeviceEntryDto`] when mounted.
fn enrich_single_device_with_disk_space(mut device: SystemDeviceEntryDto) -> SystemDeviceEntryDto {
    if let Some(mount_path) = device.mount_path.as_deref() {
        if let Some((total_bytes, free_bytes, available_bytes)) =
            query_stat_fs_single(Path::new(mount_path))
        {
            device.total_bytes = Some(total_bytes);
            device.free_bytes = Some(free_bytes);
            device.available_bytes = Some(available_bytes);
        }
    }
    device
}

/// Extracts a D-Bus `aay` property (`MountPoints`) as UTF-8 strings with trailing NUL stripped.
fn extract_dbus_mount_points(props: &PropMap) -> Vec<String> {
    let Some(variant) = props.get("MountPoints") else {
        return Vec::new();
    };
    let Some(outer_iter) = variant.0.as_iter() else {
        return Vec::new();
    };
    let mut mounts = Vec::new();
    for entry in outer_iter {
        let Some(inner_iter) = entry.as_iter() else {
            continue;
        };
        let mut raw_bytes = Vec::new();
        for byte_arg in inner_iter {
            if let Some(value) = byte_arg.as_u64().and_then(|v| u8::try_from(v).ok()) {
                raw_bytes.push(value);
            }
        }
        while raw_bytes.last() == Some(&0) {
            let _ = raw_bytes.pop();
        }
        if let Ok(path_text) = String::from_utf8(raw_bytes) {
            if !path_text.is_empty() {
                mounts.push(path_text);
            }
        }
    }
    mounts
}

/// Extracts a non-empty string or object-path property from a D-Bus [`PropMap`].
fn extract_dbus_string(props: &PropMap, key: &str) -> Option<String> {
    props
        .get(key)
        .and_then(|variant| variant.0.as_str())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
}

/// Fetches all managed objects from `org.freedesktop.UDisks2`.
fn fetch_udisks2_objects(
    connection: &Connection,
    timeout: Duration,
) -> Result<HashMap<DbusPath<'static>, HashMap<String, PropMap>>, IpcError> {
    let proxy = connection.with_proxy(UDISKS2_SERVICE, UDISKS2_ROOT_PATH, timeout);
    proxy
        .get_managed_objects()
        .map_err(|_| IpcError::SystemFsOperationFailed)
}

/// Finds the longest mount-point prefix matching `target_path` inside `mounts`.
fn find_longest_mount_for_path<'a>(
    mounts: &'a [LinuxMountRecord],
    target_path: &str,
) -> Option<&'a LinuxMountRecord> {
    let mut best: Option<&LinuxMountRecord> = None;
    for record in mounts {
        let matches = if record.mount_path == "/" {
            target_path.starts_with('/')
        } else {
            target_path == record.mount_path
                || target_path
                    .strip_prefix(record.mount_path.as_str())
                    .is_some_and(|rest| rest.starts_with('/'))
        };
        if !matches {
            continue;
        }
        let is_longer =
            best.is_none_or(|current| record.mount_path.len() > current.mount_path.len());
        if is_longer {
            best = Some(record);
        }
    }
    best
}

/// Infers normalized bus taxonomy from a Linux `/sys/block/<dev>` canonical symlink target.
fn infer_linux_bus_from_sysfs_target(sysfs_target: &str) -> &'static str {
    let lower = sysfs_target.to_ascii_lowercase();
    if lower.contains("/usb") {
        return "usb";
    }
    if lower.contains("/nvme") {
        return "nvme";
    }
    if lower.contains("/mmc") {
        return "sd";
    }
    if lower.contains("/ata") || lower.contains("/sata") || lower.contains("/scsi") {
        return "sata";
    }
    if lower.contains("/virtual/") || lower.contains("/virtio") {
        return "virtual";
    }
    "unknown"
}

/// Inserts one resolved disk-space record keyed by `path.to_string_lossy()`.
fn insert_disk_space_result(
    results: &mut BTreeMap<String, SystemDiskSpaceDto>,
    path: &Path,
    mounts: &[LinuxMountRecord],
    total_bytes: u64,
    free_bytes: u64,
    available_bytes: u64,
) {
    let key = path.to_string_lossy().into_owned();
    let canonical = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let canonical_text = canonical.to_string_lossy();
    let mount_record = find_longest_mount_for_path(mounts, &canonical_text);
    results.insert(
        key.clone(),
        SystemDiskSpaceDto {
            available_bytes,
            free_bytes,
            fs_type: mount_record.map(|record| record.fs_type.clone()),
            is_read_only: mount_record.is_some_and(|record| record.is_read_only),
            path: key,
            total_bytes,
        },
    );
}

/// Returns true for pseudo filesystems omitted from the `/proc/mounts` device fallback.
fn is_pseudo_linux_fs(fs_type: &str) -> bool {
    matches!(
        fs_type,
        "autofs"
            | "binfmt_misc"
            | "bpf"
            | "cgroup"
            | "cgroup2"
            | "configfs"
            | "debugfs"
            | "devpts"
            | "devtmpfs"
            | "efivarfs"
            | "fusectl"
            | "hugetlbfs"
            | "mqueue"
            | "nsfs"
            | "overlay"
            | "proc"
            | "pstore"
            | "ramfs"
            | "rpc_pipefs"
            | "securityfs"
            | "selinuxfs"
            | "squashfs"
            | "sysfs"
            | "tracefs"
    )
}

/// Resolves the parent base block device name for a Linux partition (`sdb1 -> sdb`, `nvme0n1p1 -> nvme0n1`).
fn linux_block_base_name(block_name: &str) -> &str {
    if let Some((prefix, suffix)) = block_name.rsplit_once('p') {
        if !prefix.is_empty()
            && !suffix.is_empty()
            && suffix.bytes().all(|byte| byte.is_ascii_digit())
            && (prefix.starts_with("nvme")
                || prefix.starts_with("mmcblk")
                || prefix.starts_with("loop"))
        {
            return prefix;
        }
    }
    let trimmed = block_name.trim_end_matches(|ch: char| ch.is_ascii_digit());
    if trimmed.is_empty() {
        block_name
    } else {
        trimmed
    }
}

/// Lists mounted storage volumes via `/proc/mounts` + `/sys/block` when `UDisks2` is unavailable.
fn list_devices_via_proc_mounts_fallback() -> Result<Vec<SystemDeviceEntryDto>, IpcError> {
    let mounts = read_linux_mounts().ok_or(IpcError::SystemFsOperationFailed)?;
    let mut visible_mounts: Vec<&LinuxMountRecord> = Vec::new();
    for record in &mounts {
        let is_user_mount = record.mount_path.starts_with("/mnt/")
            || record.mount_path.starts_with("/media/")
            || record.mount_path.starts_with("/run/media/");
        if is_pseudo_linux_fs(&record.fs_type) {
            continue;
        }
        if record.fs_type == "tmpfs" && !is_user_mount {
            continue;
        }
        if !record.device.starts_with("/dev/") && !is_user_mount {
            continue;
        }
        visible_mounts.push(record);
        if visible_mounts.len() >= MAX_SYSTEM_DEVICES {
            break;
        }
    }

    let mount_paths: Vec<PathBuf> = visible_mounts
        .iter()
        .map(|record| PathBuf::from(&record.mount_path))
        .collect();
    let disk_spaces = batch_disk_space_for_paths(&mount_paths);

    let mut devices = Vec::with_capacity(visible_mounts.len());
    for record in visible_mounts {
        let block_name = record.device.strip_prefix("/dev/").unwrap_or("");
        let base_block = linux_block_base_name(block_name);
        let is_removable = read_sysfs_removable_flag(base_block);
        let bus_type = if record.fs_type == "cifs"
            || record.fs_type == "smb3"
            || record.fs_type == "nfs"
            || record.fs_type == "nfs4"
        {
            "network"
        } else {
            read_sysfs_bus_type(base_block)
        };
        let model = read_sysfs_device_model(base_block);
        let space = disk_spaces.get(&record.mount_path);
        let label = if record.mount_path == "/" {
            "Filesystem".to_owned()
        } else {
            Path::new(&record.mount_path).file_name().map_or_else(
                || record.mount_path.clone(),
                |name| name.to_string_lossy().into_owned(),
            )
        };
        let mount_id = deterministic_mount_place_id(&record.mount_path);
        let mut device_id = String::with_capacity("proc:".len() + mount_id.len());
        device_id.push_str("proc:");
        device_id.push_str(&mount_id);
        devices.push(SystemDeviceEntryDto {
            available_bytes: space.map(|entry| entry.available_bytes),
            bus_type: bus_type.to_owned(),
            can_eject: false,
            can_mount: false,
            can_unmount: false,
            device_id,
            free_bytes: space.map(|entry| entry.free_bytes),
            fs_type: Some(record.fs_type.clone()),
            is_mounted: true,
            is_read_only: record.is_read_only,
            is_removable,
            label,
            model,
            mount_path: Some(record.mount_path.clone()),
            total_bytes: space.map(|entry| entry.total_bytes),
            volume_label: None,
        });
    }
    devices.sort_unstable_by(|left, right| left.device_id.cmp(&right.device_id));
    Ok(devices)
}

/// Lists attached block filesystems via `org.freedesktop.UDisks2` and enriches mounted capacity
/// in a single parse pass bounded to [`MAX_SYSTEM_DEVICES`].
fn list_devices_via_udisks2() -> Result<Vec<SystemDeviceEntryDto>, IpcError> {
    let connection = Connection::new_system().map_err(|_| IpcError::SystemFsOperationFailed)?;
    let objects = fetch_udisks2_objects(&connection, SUBPROCESS_TIMEOUT)?;
    let (_, parsed_blocks) = parse_udisks2_inventory(&objects, &BTreeMap::new());
    let mut visible_devices: Vec<SystemDeviceEntryDto> = parsed_blocks
        .into_iter()
        .filter(|entry| !entry.hint_ignore)
        .take(MAX_SYSTEM_DEVICES)
        .map(|entry| entry.dto)
        .collect();
    let mount_paths: Vec<PathBuf> = visible_devices
        .iter()
        .filter_map(|device| device.mount_path.as_ref().map(PathBuf::from))
        .collect();
    let disk_spaces = batch_disk_space_for_paths(&mount_paths);
    for device in &mut visible_devices {
        if let Some(space) = device
            .mount_path
            .as_deref()
            .and_then(|mount| disk_spaces.get(mount))
        {
            device.available_bytes = Some(space.available_bytes);
            device.free_bytes = Some(space.free_bytes);
            device.total_bytes = Some(space.total_bytes);
            device.is_read_only = device.is_read_only || space.is_read_only;
            if device.fs_type.is_none() {
                device.fs_type.clone_from(&space.fs_type);
            }
        }
    }
    visible_devices.sort_unstable_by(|left, right| left.device_id.cmp(&right.device_id));
    Ok(visible_devices)
}

/// Maps `UDisks2` D-Bus errors to canonical sanitized [`IpcError`] variants.
fn map_udisks2_dbus_error(error: &dbus::Error) -> IpcError {
    map_udisks2_error_name(error.name())
}

/// Pure helper mapping a D-Bus error name to [`IpcError`].
fn map_udisks2_error_name(error_name: Option<&str>) -> IpcError {
    match error_name {
        Some("org.freedesktop.UDisks2.Error.DeviceBusy") => IpcError::SystemFsDeviceBusy,
        Some("org.freedesktop.DBus.Error.UnknownObject") => IpcError::SystemFsNotFound,
        _ => IpcError::SystemFsOperationFailed,
    }
}

/// Parses `/proc/mounts` lines into normalized [`LinuxMountRecord`] values.
fn parse_proc_mounts_lines(content: &str) -> Vec<LinuxMountRecord> {
    let mut records = Vec::new();
    for line in content.lines() {
        let mut fields = line.split_whitespace();
        let Some(device) = fields.next() else {
            continue;
        };
        let Some(raw_mount) = fields.next() else {
            continue;
        };
        let Some(fs_type) = fields.next() else {
            continue;
        };
        let options = fields.next().unwrap_or("");
        let is_read_only = options.split(',').any(|option| option == "ro");
        records.push(LinuxMountRecord {
            device: decode_proc_mount_path(device),
            fs_type: fs_type.to_owned(),
            is_read_only,
            mount_path: decode_proc_mount_path(raw_mount),
        });
    }
    records
}

/// Parses `stat -f --printf='%S %b %f %a\n'` lines into `(total, free, available)` byte tuples.
fn parse_stat_fs_output(
    output: &str,
    expected_count: usize,
) -> Option<Vec<Option<(u64, u64, u64)>>> {
    let lines: Vec<&str> = output.lines().collect();
    if lines.len() != expected_count {
        return None;
    }
    let mut parsed = Vec::with_capacity(expected_count);
    for line in lines {
        let mut fields = line.split_whitespace();
        let block_size = fields.next().and_then(|token| token.parse::<u64>().ok());
        let total_blocks = fields.next().and_then(|token| token.parse::<u64>().ok());
        let free_blocks = fields.next().and_then(|token| token.parse::<u64>().ok());
        let avail_blocks = fields.next().and_then(|token| token.parse::<u64>().ok());
        let entry = match (block_size, total_blocks, free_blocks, avail_blocks) {
            (Some(bsize), Some(total), Some(free), Some(avail)) => Some((
                bsize.saturating_mul(total),
                bsize.saturating_mul(free),
                bsize.saturating_mul(avail),
            )),
            _ => None,
        };
        parsed.push(entry);
    }
    Some(parsed)
}

/// Parses `UDisks2` `GetManagedObjects` maps into drive metadata and block filesystem entries.
fn parse_udisks2_inventory(
    objects: &HashMap<DbusPath<'static>, HashMap<String, PropMap>>,
    disk_spaces: &BTreeMap<String, SystemDiskSpaceDto>,
) -> (BTreeMap<String, UDisks2DriveInfo>, Vec<UDisks2BlockEntry>) {
    let mut drives = BTreeMap::new();
    for (object_path, interfaces) in objects {
        let Some(drive_props) = interfaces.get("org.freedesktop.UDisks2.Drive") else {
            continue;
        };
        let raw_bus = extract_dbus_string(drive_props, "ConnectionBus").unwrap_or_default();
        let vendor = extract_dbus_string(drive_props, "Vendor");
        let model = extract_dbus_string(drive_props, "Model");
        let combined_model = match (vendor, model) {
            (Some(v), Some(m)) if !m.starts_with(&v) => {
                let mut joined = String::with_capacity(v.len() + 1 + m.len());
                joined.push_str(&v);
                joined.push(' ');
                joined.push_str(&m);
                Some(joined)
            }
            (_, Some(m)) => Some(m),
            (Some(v), None) => Some(v),
            (None, None) => None,
        };
        let removable = prop_cast::<bool>(drive_props, "Removable")
            .copied()
            .unwrap_or(false)
            || prop_cast::<bool>(drive_props, "MediaRemovable")
                .copied()
                .unwrap_or(false);
        let ejectable = prop_cast::<bool>(drive_props, "Ejectable")
            .copied()
            .unwrap_or(false);
        let can_power_off = prop_cast::<bool>(drive_props, "CanPowerOff")
            .copied()
            .unwrap_or(false);
        drives.insert(
            object_path.to_string(),
            UDisks2DriveInfo {
                bus_type: normalize_bus_type(&raw_bus).to_owned(),
                can_power_off,
                ejectable,
                is_removable: removable,
                model: combined_model,
            },
        );
    }

    let mut blocks = Vec::new();
    for (object_path, interfaces) in objects {
        let object_path_str = object_path.to_string();
        let Some(suffix) = object_path_str.strip_prefix(UDISKS2_BLOCK_PREFIX) else {
            continue;
        };
        if !is_valid_udisks2_suffix(suffix) {
            continue;
        }
        let Some(block_props) = interfaces.get("org.freedesktop.UDisks2.Block") else {
            continue;
        };
        let Some(fs_props) = interfaces.get("org.freedesktop.UDisks2.Filesystem") else {
            continue;
        };

        let drive_path = extract_dbus_string(block_props, "Drive").filter(|path| path != "/");
        let drive_info = drive_path.as_deref().and_then(|path| drives.get(path));
        let hint_ignore = prop_cast::<bool>(block_props, "HintIgnore")
            .copied()
            .unwrap_or(false);
        let hint_system = prop_cast::<bool>(block_props, "HintSystem")
            .copied()
            .unwrap_or(false);
        let block_read_only = prop_cast::<bool>(block_props, "ReadOnly")
            .copied()
            .unwrap_or(false);
        let block_size = block_props
            .get("Size")
            .and_then(|variant| variant.0.as_u64())
            .filter(|&size| size > 0);
        let volume_label = extract_dbus_string(block_props, "IdLabel");
        let fs_type = extract_dbus_string(block_props, "IdType").map(|fs| fs.to_ascii_lowercase());
        let mount_points = extract_dbus_mount_points(fs_props);
        let primary_mount = mount_points.first().cloned();
        let is_mounted = primary_mount.is_some();

        let disk_space = primary_mount
            .as_deref()
            .and_then(|mount| disk_spaces.get(mount));
        let is_read_only = block_read_only || disk_space.is_some_and(|space| space.is_read_only);
        let is_removable = drive_info
            .is_some_and(|drive| drive.is_removable || (drive.bus_type == "usb" && !hint_system));
        let has_protected_mount = mount_points
            .iter()
            .any(|mount| is_protected_linux_mount(mount));
        let can_unmount = is_mounted && !has_protected_mount && (is_removable || !hint_system);
        let can_eject = is_removable
            && !has_protected_mount
            && drive_info.is_some_and(|drive| drive.ejectable || drive.can_power_off);
        let can_mount = !is_mounted && !hint_ignore && (is_removable || !hint_system);

        let bus_type = drive_info.map_or_else(
            || {
                if suffix.starts_with("nvme") {
                    "nvme".to_owned()
                } else if suffix.starts_with("loop") || suffix.starts_with("dm-") {
                    "virtual".to_owned()
                } else {
                    "unknown".to_owned()
                }
            },
            |drive| {
                if drive.bus_type == "unknown" && suffix.starts_with("nvme") {
                    "nvme".to_owned()
                } else {
                    drive.bus_type.clone()
                }
            },
        );
        let model = drive_info.and_then(|drive| drive.model.clone());
        let label = volume_label
            .clone()
            .or_else(|| {
                primary_mount.as_deref().and_then(|mount| {
                    if mount == "/" {
                        Some("Filesystem".to_owned())
                    } else {
                        Path::new(mount)
                            .file_name()
                            .map(|name| name.to_string_lossy().into_owned())
                    }
                })
            })
            .or_else(|| model.clone())
            .unwrap_or_else(|| suffix.to_owned());

        let mut device_id = String::with_capacity(UDISKS2_DEVICE_ID_PREFIX.len() + suffix.len());
        device_id.push_str(UDISKS2_DEVICE_ID_PREFIX);
        device_id.push_str(suffix);
        blocks.push(UDisks2BlockEntry {
            drive_path,
            dto: SystemDeviceEntryDto {
                available_bytes: disk_space.map(|space| space.available_bytes),
                bus_type,
                can_eject,
                can_mount,
                can_unmount,
                device_id,
                free_bytes: disk_space.map(|space| space.free_bytes),
                fs_type,
                is_mounted,
                is_read_only,
                is_removable,
                label,
                model,
                mount_path: primary_mount,
                total_bytes: disk_space.map(|space| space.total_bytes).or(block_size),
                volume_label,
            },
            hint_ignore,
            hint_system,
            mount_points,
            object_path: object_path_str,
        });
    }

    (drives, blocks)
}

/// Executes a batched `stat -f` call across `paths` with `--` flag injection guard.
fn query_stat_fs_batch(paths: &[PathBuf]) -> Option<Vec<Option<(u64, u64, u64)>>> {
    let mut command = Command::new("stat");
    command.args(["-f", "--printf=%S %b %f %a\n", "--"]);
    for path in paths {
        command.arg(path);
    }
    let (success, stdout, _stderr) = run_command_bounded_stdout(
        &mut command,
        SUBPROCESS_TIMEOUT,
        MAX_SUBPROCESS_STDOUT_BYTES,
    )
    .ok()?;
    if !success {
        return None;
    }
    let text = String::from_utf8(stdout).ok()?;
    parse_stat_fs_output(&text, paths.len())
}

/// Executes a single-path `stat -f` call with `--` flag injection guard.
fn query_stat_fs_single(path: &Path) -> Option<(u64, u64, u64)> {
    let mut command = Command::new("stat");
    command
        .args(["-f", "--printf=%S %b %f %a\n", "--"])
        .arg(path);
    let (success, stdout, _stderr) = run_command_bounded_stdout(
        &mut command,
        SUBPROCESS_TIMEOUT,
        MAX_SUBPROCESS_STDOUT_BYTES,
    )
    .ok()?;
    if !success {
        return None;
    }
    let text = String::from_utf8(stdout).ok()?;
    parse_stat_fs_output(&text, 1)?.into_iter().next().flatten()
}

/// Reads and parses `/proc/mounts` strictly bounded to [`MAX_PROC_MOUNTS_BYTES`].
fn read_linux_mounts() -> Option<Vec<LinuxMountRecord>> {
    let file = File::open("/proc/mounts").ok()?;
    let mut bytes = Vec::new();
    file.take(MAX_PROC_MOUNTS_BYTES.saturating_add(1))
        .read_to_end(&mut bytes)
        .ok()?;
    if u64::try_from(bytes.len()).unwrap_or(u64::MAX) > MAX_PROC_MOUNTS_BYTES {
        return None;
    }
    let content = String::from_utf8(bytes).ok()?;
    Some(parse_proc_mounts_lines(&content))
}

/// Reads a bounded UTF-8 sysfs attribute file trimmed of trailing whitespace.
fn read_sysfs_attr_trimmed(path: &Path) -> Option<String> {
    let file = File::open(path).ok()?;
    let mut bytes = Vec::new();
    file.take(MAX_SYSFS_ATTR_BYTES.saturating_add(1))
        .read_to_end(&mut bytes)
        .ok()?;
    if u64::try_from(bytes.len()).unwrap_or(u64::MAX) > MAX_SYSFS_ATTR_BYTES {
        return None;
    }
    let text = String::from_utf8(bytes).ok()?;
    let trimmed = text.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_owned())
    }
}

/// Reads bus classification from `/sys/block/<base_block>` canonical symlink path.
fn read_sysfs_bus_type(base_block: &str) -> &'static str {
    if !is_valid_udisks2_suffix(base_block) {
        return "unknown";
    }
    let sysfs_path = Path::new("/sys/block").join(base_block);
    let Ok(canonical) = fs::canonicalize(sysfs_path) else {
        return "unknown";
    };
    infer_linux_bus_from_sysfs_target(&canonical.to_string_lossy())
}

/// Reads optional hardware model text from `/sys/block/<base_block>/device/model`.
fn read_sysfs_device_model(base_block: &str) -> Option<String> {
    if !is_valid_udisks2_suffix(base_block) {
        return None;
    }
    let model_path = Path::new("/sys/block")
        .join(base_block)
        .join("device")
        .join("model");
    read_sysfs_attr_trimmed(&model_path)
}

/// Reads `/sys/block/<base_block>/removable` (`"1"` => true).
fn read_sysfs_removable_flag(base_block: &str) -> bool {
    if !is_valid_udisks2_suffix(base_block) {
        return false;
    }
    let removable_path = Path::new("/sys/block").join(base_block).join("removable");
    read_sysfs_attr_trimmed(&removable_path).is_some_and(|value| value == "1")
}

/// Validates and maps a `udisks2:<suffix>` identifier into its exact `UDisks2` block D-Bus object path.
fn resolve_udisks2_block_object_path(device_id: &str) -> Result<String, IpcError> {
    let Some(suffix) = device_id.strip_prefix(UDISKS2_DEVICE_ID_PREFIX) else {
        return Err(IpcError::SystemFsInvalidPath);
    };
    if !is_valid_udisks2_suffix(suffix) {
        return Err(IpcError::SystemFsInvalidPath);
    }
    Ok(format!("{UDISKS2_BLOCK_PREFIX}{suffix}"))
}

/// Returns true when `suffix` is a safe single block-device identifier (`[A-Za-z0-9._-]+`, no `..`).
fn is_valid_udisks2_suffix(suffix: &str) -> bool {
    !suffix.is_empty()
        && suffix.len() <= 128
        && !suffix.contains("..")
        && suffix
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_stat_fs_output_calculates_bytes_and_rejects_mismatched_line_counts() {
        let parsed = parse_stat_fs_output("4096 1000 400 350\n512 200 100 90\n", 2)
            .expect("valid stat -f batch output");
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0], Some((4_096_000, 1_638_400, 1_433_600)));
        assert_eq!(parsed[1], Some((102_400, 51_200, 46_080)));
        assert!(parse_stat_fs_output("4096 1000 400 350\n", 2).is_none());
    }

    #[test]
    fn parse_proc_mounts_and_longest_prefix_match_decode_escapes_and_ro_flag() {
        let sample = "\
/dev/nvme0n1p2 / ext4 rw,relatime 0 0
/dev/sdb1 /run/media/alice/My\\040USB exfat ro,nosuid,nodev 0 0
";
        let records = parse_proc_mounts_lines(sample);
        assert_eq!(records.len(), 2);
        assert_eq!(records[1].mount_path, "/run/media/alice/My USB");
        assert!(records[1].is_read_only);
        assert!(!records[0].is_read_only);

        let usb_match =
            find_longest_mount_for_path(&records, "/run/media/alice/My USB/Photos/a.jpg")
                .expect("usb mount match");
        assert_eq!(usb_match.fs_type, "exfat");
        assert!(usb_match.is_read_only);

        let root_match = find_longest_mount_for_path(&records, "/home/alice/notes.nom")
            .expect("root mount match");
        assert_eq!(root_match.mount_path, "/");
        assert_eq!(root_match.fs_type, "ext4");
    }

    #[test]
    fn udisks2_suffix_validation_blocks_object_path_injection_and_maps_busy_errors() {
        assert_eq!(
            resolve_udisks2_block_object_path("udisks2:sdb1")
                .ok()
                .as_deref(),
            Some("/org/freedesktop/UDisks2/block_devices/sdb1")
        );
        assert!(matches!(
            resolve_udisks2_block_object_path("udisks2:../Manager"),
            Err(IpcError::SystemFsInvalidPath)
        ));
        assert!(matches!(
            resolve_udisks2_block_object_path("udisks2:sdb1/extra"),
            Err(IpcError::SystemFsInvalidPath)
        ));
        assert!(matches!(
            resolve_udisks2_block_object_path("proc:mount-0123456789ab"),
            Err(IpcError::SystemFsInvalidPath)
        ));

        assert!(matches!(
            map_udisks2_error_name(Some("org.freedesktop.UDisks2.Error.DeviceBusy")),
            IpcError::SystemFsDeviceBusy
        ));
        assert!(matches!(
            map_udisks2_error_name(Some("org.freedesktop.DBus.Error.UnknownObject")),
            IpcError::SystemFsNotFound
        ));
        assert!(matches!(
            map_udisks2_error_name(Some("org.freedesktop.UDisks2.Error.NotAuthorized")),
            IpcError::SystemFsOperationFailed
        ));
    }

    #[test]
    fn linux_block_base_name_and_sysfs_bus_inference_cover_usb_nvme_and_sd() {
        assert_eq!(linux_block_base_name("sdb1"), "sdb");
        assert_eq!(linux_block_base_name("nvme0n1p2"), "nvme0n1");
        assert_eq!(linux_block_base_name("mmcblk0p1"), "mmcblk0");
        assert_eq!(linux_block_base_name("sda"), "sda");

        assert_eq!(
            infer_linux_bus_from_sysfs_target("/sys/devices/pci0000:00/usb2/2-1/block/sdb"),
            "usb"
        );
        assert_eq!(
            infer_linux_bus_from_sysfs_target("/sys/devices/pci0000:00/nvme/nvme0/nvme0n1"),
            "nvme"
        );
        assert_eq!(
            infer_linux_bus_from_sysfs_target("/sys/devices/platform/mmc_host/mmc0/block/mmcblk0"),
            "sd"
        );
    }

    #[test]
    fn udisks2_inventory_blocks_mounting_internal_system_partitions_and_recognizes_usb_drives() {
        use dbus::arg::Variant;

        let mut objects: HashMap<DbusPath<'static>, HashMap<String, PropMap>> = HashMap::new();

        // 1. Internal NVMe drive (not removable, system partition unmounted).
        let mut nvme_drive_props: PropMap = HashMap::new();
        nvme_drive_props.insert(
            "ConnectionBus".to_owned(),
            Variant(Box::new("nvme".to_owned())),
        );
        nvme_drive_props.insert("Removable".to_owned(), Variant(Box::new(false)));
        nvme_drive_props.insert("Ejectable".to_owned(), Variant(Box::new(false)));
        nvme_drive_props.insert("CanPowerOff".to_owned(), Variant(Box::new(false)));
        let mut nvme_drive_ifaces = HashMap::new();
        nvme_drive_ifaces.insert("org.freedesktop.UDisks2.Drive".to_owned(), nvme_drive_props);
        objects.insert(
            DbusPath::from("/org/freedesktop/UDisks2/drives/NVMe0"),
            nvme_drive_ifaces,
        );

        let mut efi_block_props: PropMap = HashMap::new();
        efi_block_props.insert(
            "Drive".to_owned(),
            Variant(Box::new(DbusPath::from(
                "/org/freedesktop/UDisks2/drives/NVMe0",
            ))),
        );
        efi_block_props.insert("HintSystem".to_owned(), Variant(Box::new(true)));
        efi_block_props.insert("HintIgnore".to_owned(), Variant(Box::new(false)));
        efi_block_props.insert("IdType".to_owned(), Variant(Box::new("vfat".to_owned())));
        let efi_fs_props: PropMap = HashMap::new();
        let mut efi_ifaces = HashMap::new();
        efi_ifaces.insert("org.freedesktop.UDisks2.Block".to_owned(), efi_block_props);
        efi_ifaces.insert(
            "org.freedesktop.UDisks2.Filesystem".to_owned(),
            efi_fs_props,
        );
        objects.insert(
            DbusPath::from("/org/freedesktop/UDisks2/block_devices/nvme0n1p1"),
            efi_ifaces,
        );

        // 2. External USB SSD (Removable=false on Linux, but ConnectionBus="usb", HintSystem=false, CanPowerOff=true).
        let mut usb_drive_props: PropMap = HashMap::new();
        usb_drive_props.insert(
            "ConnectionBus".to_owned(),
            Variant(Box::new("usb".to_owned())),
        );
        usb_drive_props.insert("Removable".to_owned(), Variant(Box::new(false)));
        usb_drive_props.insert("Ejectable".to_owned(), Variant(Box::new(false)));
        usb_drive_props.insert("CanPowerOff".to_owned(), Variant(Box::new(true)));
        let mut usb_drive_ifaces = HashMap::new();
        usb_drive_ifaces.insert("org.freedesktop.UDisks2.Drive".to_owned(), usb_drive_props);
        objects.insert(
            DbusPath::from("/org/freedesktop/UDisks2/drives/UsbSsd0"),
            usb_drive_ifaces,
        );

        let mut usb_block_props: PropMap = HashMap::new();
        usb_block_props.insert(
            "Drive".to_owned(),
            Variant(Box::new(DbusPath::from(
                "/org/freedesktop/UDisks2/drives/UsbSsd0",
            ))),
        );
        usb_block_props.insert("HintSystem".to_owned(), Variant(Box::new(false)));
        usb_block_props.insert("HintIgnore".to_owned(), Variant(Box::new(false)));
        usb_block_props.insert(
            "IdLabel".to_owned(),
            Variant(Box::new("BackupSSD".to_owned())),
        );
        usb_block_props.insert("IdType".to_owned(), Variant(Box::new("exfat".to_owned())));
        let usb_fs_props: PropMap = HashMap::new();
        let mut usb_ifaces = HashMap::new();
        usb_ifaces.insert("org.freedesktop.UDisks2.Block".to_owned(), usb_block_props);
        usb_ifaces.insert(
            "org.freedesktop.UDisks2.Filesystem".to_owned(),
            usb_fs_props,
        );
        objects.insert(
            DbusPath::from("/org/freedesktop/UDisks2/block_devices/sdb1"),
            usb_ifaces,
        );

        let (_, blocks) = parse_udisks2_inventory(&objects, &BTreeMap::new());
        let efi = blocks
            .iter()
            .find(|entry| entry.dto.device_id == "udisks2:nvme0n1p1")
            .expect("efi entry");
        assert!(
            !efi.dto.can_mount && !efi.dto.can_unmount && !efi.dto.can_eject,
            "unmounted internal system partition must not be mountable or ejectable"
        );

        let usb = blocks
            .iter()
            .find(|entry| entry.dto.device_id == "udisks2:sdb1")
            .expect("usb ssd entry");
        assert!(
            usb.dto.is_removable,
            "non-system USB drive must classify as removable"
        );
        assert!(usb.dto.can_mount, "unmounted USB drive must be mountable");
        assert!(
            usb.dto.can_eject,
            "power-off capable USB drive must be ejectable"
        );
        assert!(
            !usb.dto.can_unmount,
            "unmounted USB drive must not report can_unmount"
        );
    }
}
