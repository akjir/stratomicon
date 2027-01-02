// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure leaf helpers, validators, protected-target guards, deterministic snapshot diffing,
//! Windows JSON parsers, and bounded OS subprocess execution shared across `system_fs` device
//! backends (`system_fs:read`, `system_devices:*`).

use std::collections::BTreeMap;
use std::io::Read;
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use stratomicon_library::is_forbidden_control_or_bidi;
#[cfg(any(target_os = "linux", test))]
use stratomicon_library::{encode_hex_lower, Sha256};

use crate::error::IpcError;

use super::dto::SystemDeviceEntryDto;
#[cfg(any(target_os = "windows", test))]
use super::dto::SystemDiskSpaceDto;

/// Maximum duration permitted for a device mount, unmount, or eject action (`15 seconds`).
pub(super) const DEVICE_ACTION_TIMEOUT: Duration = Duration::from_secs(15);

/// Maximum UTF-8 byte length permitted for a host device identifier.
pub(super) const MAX_DEVICE_ID_BYTES: usize = 256;

/// Maximum stdout bytes buffered from a bounded disk-space or device-inventory subprocess (`256 KiB`).
pub(super) const MAX_SUBPROCESS_STDOUT_BYTES: usize = 256 * 1024;

/// Maximum storage or removable device entries returned by `listDevices`.
pub(super) const MAX_SYSTEM_DEVICES: usize = 256;

/// Maximum duration permitted for a read-only Linux disk-space or device-inventory probe (`3 seconds`).
#[cfg(target_os = "linux")]
pub(super) const SUBPROCESS_TIMEOUT: Duration = Duration::from_secs(3);

/// Maximum stderr bytes drained from a bounded subprocess to prevent pipe blocking (`8 KiB`).
const MAX_SUBPROCESS_STDERR_BYTES: usize = 8 * 1024;

/// Maximum sanitized UTF-8 characters retained from a failed Windows PowerShell stderr excerpt.
#[cfg(any(target_os = "windows", test))]
const MAX_POWERSHELL_STDERR_DIAGNOSTIC_CHARS: usize = 200;

/// Polling slice while waiting for a bounded OS subprocess to finish.
const SUBPROCESS_POLL_INTERVAL: Duration = Duration::from_millis(15);

/// Domain separation prefix for deterministic Linux mount place identifiers.
#[cfg(any(target_os = "linux", test))]
const MOUNT_PLACE_ID_DOMAIN: &[u8] = b"stratomicon-mount-place:";

/// Pure device transition emitted by [`diff_device_snapshots`] for active device watchers.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) struct DeviceDiffNotice {
    /// Transport bus classification (`"usb"`, `"nvme"`, `"sata"`, `"sd"`, `"network"`, `"virtual"`, or `"unknown"`).
    pub(super) bus_type: String,
    /// Lowercase inventory transition (`"added"`, `"mounted"`, `"unmounted"`, `"removed"`, or `"changed"`).
    pub(super) change_kind: &'static str,
    /// Stable host-generated device identifier.
    pub(super) device_id: String,
    /// Filesystem type identifier when mounted or probed.
    pub(super) fs_type: Option<String>,
    /// True when the volume is currently mounted at `mount_path`.
    pub(super) is_mounted: bool,
    /// True when the host classifies the device or media as removable.
    pub(super) is_removable: bool,
    /// Human-readable device or volume display label.
    pub(super) label: String,
    /// Canonical mount point path when mounted.
    pub(super) mount_path: Option<String>,
}

/// Decodes standard octal escapes (`\040`, `\011`, `\012`, `\134`) in `/proc/mounts` in one pass.
#[cfg(target_os = "linux")]
#[must_use]
pub(super) fn decode_proc_mount_path(raw: &str) -> String {
    if !raw.contains('\\') {
        return raw.to_owned();
    }
    let bytes = raw.as_bytes();
    let mut decoded = String::with_capacity(raw.len());
    let mut index = 0_usize;
    while index < bytes.len() {
        if let Some(replacement) = match_proc_mount_escape(bytes, index) {
            decoded.push(replacement);
            index += 4;
            continue;
        }
        let Some(rest) = raw.get(index..) else {
            break;
        };
        let Some(character) = rest.chars().next() else {
            break;
        };
        decoded.push(character);
        index += character.len_utf8();
    }
    decoded
}

/// Computes a deterministic place identifier (`mount-<12-hex>`) from an absolute mount path.
#[cfg(any(target_os = "linux", test))]
#[must_use]
pub(super) fn deterministic_mount_place_id(mount_path: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(MOUNT_PLACE_ID_DOMAIN);
    hasher.update(mount_path.as_bytes());
    let hex = encode_hex_lower(&hasher.finalize());
    let short = hex.get(..12).unwrap_or(&hex);
    format!("mount-{short}")
}

/// Computes deterministic device inventory transitions between two [`SystemDeviceEntryDto`] snapshots.
///
/// Intentionally ignores fluctuating `free_bytes` and `available_bytes` fields so normal file I/O
/// on mounted volumes does not trigger spurious hotplug notifications.
#[must_use]
pub(super) fn diff_device_snapshots(
    previous: &[SystemDeviceEntryDto],
    current: &[SystemDeviceEntryDto],
) -> Vec<DeviceDiffNotice> {
    let previous_by_id: BTreeMap<&str, &SystemDeviceEntryDto> = previous
        .iter()
        .map(|entry| (entry.device_id.as_str(), entry))
        .collect();
    let current_by_id: BTreeMap<&str, &SystemDeviceEntryDto> = current
        .iter()
        .map(|entry| (entry.device_id.as_str(), entry))
        .collect();

    let mut notices = Vec::new();
    for (device_id, current_entry) in &current_by_id {
        match previous_by_id.get(device_id) {
            None => notices.push(device_notice_from_entry(current_entry, "added")),
            Some(previous_entry) => {
                if !previous_entry.is_mounted && current_entry.is_mounted {
                    notices.push(device_notice_from_entry(current_entry, "mounted"));
                } else if previous_entry.is_mounted && !current_entry.is_mounted {
                    notices.push(device_notice_from_entry(current_entry, "unmounted"));
                } else if device_metadata_changed(previous_entry, current_entry) {
                    notices.push(device_notice_from_entry(current_entry, "changed"));
                }
            }
        }
    }
    for (device_id, previous_entry) in &previous_by_id {
        if !current_by_id.contains_key(device_id) {
            notices.push(device_notice_from_entry(previous_entry, "removed"));
        }
    }
    notices
}

/// Returns true when `mount_path` is a protected Linux OS mount that must never be unmounted or ejected.
#[cfg(any(target_os = "linux", test))]
#[must_use]
pub(super) fn is_protected_linux_mount(mount_path: &str) -> bool {
    let trimmed = mount_path.trim_end_matches('/');
    let normalized = if trimmed.is_empty() { "/" } else { trimmed };
    if matches!(
        normalized,
        "/" | "/boot"
            | "/boot/efi"
            | "/dev"
            | "/efi"
            | "/etc"
            | "/home"
            | "/nix"
            | "/opt"
            | "/proc"
            | "/root"
            | "/run"
            | "/snap"
            | "/sys"
            | "/tmp"
            | "/usr"
            | "/var"
    ) {
        return true;
    }
    normalized.starts_with("/boot/")
        || normalized.starts_with("/dev/")
        || normalized.starts_with("/efi/")
        || normalized.starts_with("/etc/")
        || normalized.starts_with("/proc/")
        || normalized.starts_with("/sys/")
        || normalized.starts_with("/usr/")
}

/// Returns true when `drive_letter` is invalid or matches the protected Windows system drive.
#[cfg(any(target_os = "windows", test))]
#[must_use]
pub(super) fn is_protected_windows_drive(drive_letter: char, system_drive: Option<char>) -> bool {
    if !drive_letter.is_ascii_alphabetic() {
        return true;
    }
    let normalized_target = drive_letter.to_ascii_uppercase();
    let protected_system = system_drive
        .filter(char::is_ascii_alphabetic)
        .map_or('C', |letter| letter.to_ascii_uppercase());
    normalized_target == protected_system
}

/// Returns true when a `symlink_metadata` error indicates a Windows drive root is genuinely
/// absent or unready rather than transiently locked by antivirus (`ERROR_ACCESS_DENIED`).
#[cfg(any(target_os = "windows", test))]
#[must_use]
pub(super) fn is_windows_drive_detach_error(error: &std::io::Error) -> bool {
    error.kind() == std::io::ErrorKind::NotFound
        || matches!(error.raw_os_error(), Some(2 | 3 | 15 | 21))
}

/// Normalizes an OS bus identifier into Stratomicon's closed lowercase bus taxonomy.
#[must_use]
pub(super) fn normalize_bus_type(raw: &str) -> &'static str {
    let trimmed = raw.trim();
    if trimmed.eq_ignore_ascii_case("usb") {
        return "usb";
    }
    if trimmed.eq_ignore_ascii_case("nvme") {
        return "nvme";
    }
    if trimmed.eq_ignore_ascii_case("sata")
        || trimmed.eq_ignore_ascii_case("ata")
        || trimmed.eq_ignore_ascii_case("scsi")
        || trimmed.eq_ignore_ascii_case("sas")
    {
        return "sata";
    }
    if trimmed.eq_ignore_ascii_case("sd")
        || trimmed.eq_ignore_ascii_case("sdio")
        || trimmed.eq_ignore_ascii_case("mmc")
    {
        return "sd";
    }
    if trimmed.eq_ignore_ascii_case("network")
        || trimmed.eq_ignore_ascii_case("smb")
        || trimmed.eq_ignore_ascii_case("nfs")
    {
        return "network";
    }
    if trimmed.eq_ignore_ascii_case("virtual")
        || trimmed.eq_ignore_ascii_case("loop")
        || trimmed.eq_ignore_ascii_case("virtio")
        || trimmed.eq_ignore_ascii_case("filebackedvirtual")
    {
        return "virtual";
    }
    "unknown"
}

/// Strips optional Windows verbatim prefixes (`\\?\UNC\` to `\\`, `\\?\` to empty) before passing
/// a validated path to `.NET` `Path.GetPathRoot` and `DriveInfo`.
#[cfg(any(target_os = "windows", test))]
#[must_use]
pub(super) fn normalize_windows_probe_path(raw_path: &str) -> String {
    if let Some(unc_tail) = raw_path
        .strip_prefix(r"\\?\UNC\")
        .or_else(|| raw_path.strip_prefix(r"\\?\unc\"))
    {
        return format!(r"\\{unc_tail}");
    }
    if let Some(verbatim_tail) = raw_path.strip_prefix(r"\\?\") {
        return verbatim_tail.to_owned();
    }
    raw_path.to_owned()
}

/// Parses a Windows `win-drive:<LETTER>` device identifier into an uppercase ASCII drive letter.
#[cfg(any(target_os = "windows", test))]
pub(super) fn parse_windows_drive_device_id(device_id: &str) -> Result<char, IpcError> {
    let Some(raw_letter) = device_id.strip_prefix("win-drive:") else {
        return Err(IpcError::SystemFsInvalidPath);
    };
    let mut chars = raw_letter.chars();
    let Some(letter) = chars.next() else {
        return Err(IpcError::SystemFsInvalidPath);
    };
    if chars.next().is_some() || !letter.is_ascii_alphabetic() {
        return Err(IpcError::SystemFsInvalidPath);
    }
    Ok(letter.to_ascii_uppercase())
}

/// Parses compact JSON produced by the Windows PowerShell device-enumeration probe into sorted DTOs.
#[cfg(any(target_os = "windows", test))]
pub(super) fn parse_windows_devices_json(
    stdout: &[u8],
    system_drive: Option<char>,
) -> Result<Vec<SystemDeviceEntryDto>, IpcError> {
    let trimmed = std::str::from_utf8(stdout)
        .map_err(|_| IpcError::SystemFsOperationFailed)?
        .trim_start_matches('\u{feff}')
        .trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }
    let parsed: serde_json::Value =
        serde_json::from_str(trimmed).map_err(|_| IpcError::SystemFsOperationFailed)?;
    let items: Vec<&serde_json::Value> = match &parsed {
        serde_json::Value::Array(list) => list.iter().collect(),
        serde_json::Value::Object(_) => vec![&parsed],
        _ => return Err(IpcError::SystemFsOperationFailed),
    };

    let mut devices = Vec::with_capacity(items.len().min(MAX_SYSTEM_DEVICES));
    for item in items.into_iter().take(MAX_SYSTEM_DEVICES) {
        if let Some(device) = parse_single_windows_device_json(item, system_drive) {
            devices.push(device);
        }
    }
    devices.sort_unstable_by(|left, right| left.device_id.cmp(&right.device_id));
    Ok(devices)
}

/// Parses compact JSON produced by the Windows PowerShell disk-space probe into [`SystemDiskSpaceDto`].
#[cfg(any(target_os = "windows", test))]
pub(super) fn parse_windows_disk_space_json(
    stdout: &[u8],
    queried_path: &str,
) -> Result<SystemDiskSpaceDto, IpcError> {
    let trimmed = std::str::from_utf8(stdout)
        .map_err(|_| IpcError::SystemFsOperationFailed)?
        .trim_start_matches('\u{feff}')
        .trim();
    let parsed: serde_json::Value =
        serde_json::from_str(trimmed).map_err(|_| IpcError::SystemFsOperationFailed)?;
    let Some(object) = parsed.as_object() else {
        return Err(IpcError::SystemFsOperationFailed);
    };
    let is_ready = object
        .get("isReady")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(false);
    if !is_ready {
        return Err(IpcError::SystemFsNotFound);
    }
    let total_bytes = object
        .get("totalBytes")
        .and_then(serde_json::Value::as_u64)
        .ok_or(IpcError::SystemFsOperationFailed)?;
    let free_bytes = object
        .get("freeBytes")
        .and_then(serde_json::Value::as_u64)
        .ok_or(IpcError::SystemFsOperationFailed)?;
    let available_bytes = object
        .get("availableBytes")
        .and_then(serde_json::Value::as_u64)
        .unwrap_or(free_bytes);
    let fs_type = object
        .get("fsType")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_ascii_lowercase);
    let is_read_only = object
        .get("isReadOnly")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(false);

    Ok(SystemDiskSpaceDto {
        available_bytes,
        free_bytes,
        fs_type,
        is_read_only,
        path: queried_path.to_owned(),
        total_bytes,
    })
}

/// Executes a child command with bounded `stdout`/`stderr` readers and a strict wall-clock timeout.
///
/// Kills the child process on timeout so reader threads always exit promptly without leaking.
///
/// # Errors
///
/// Returns [`IpcError::SystemFsOperationFailed`] on spawn failure, timeout, or oversized output.
pub(super) fn run_command_bounded_stdout(
    command: &mut Command,
    timeout: Duration,
    max_stdout_bytes: usize,
) -> Result<(bool, Vec<u8>, Vec<u8>), IpcError> {
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|_| IpcError::SystemFsOperationFailed)?;

    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let stdout_limit = u64::try_from(max_stdout_bytes.saturating_add(1)).unwrap_or(u64::MAX);
    let stderr_limit = u64::try_from(MAX_SUBPROCESS_STDERR_BYTES).unwrap_or(u64::MAX);

    let stdout_handle = thread::spawn(move || {
        let mut buffer = Vec::new();
        if let Some(pipe) = stdout_pipe {
            let _ = pipe.take(stdout_limit).read_to_end(&mut buffer);
        }
        buffer
    });
    let stderr_handle = thread::spawn(move || {
        let mut buffer = Vec::new();
        if let Some(pipe) = stderr_pipe {
            let _ = pipe.take(stderr_limit).read_to_end(&mut buffer);
        }
        buffer
    });

    let deadline = Instant::now() + timeout;
    let exit_status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    break None;
                }
                thread::sleep(SUBPROCESS_POLL_INTERVAL);
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
        }
    };

    let stdout = stdout_handle.join().unwrap_or_default();
    let stderr = stderr_handle.join().unwrap_or_default();

    let Some(status) = exit_status else {
        return Err(IpcError::SystemFsOperationFailed);
    };
    if stdout.len() > max_stdout_bytes {
        return Err(IpcError::SystemFsOperationFailed);
    }
    Ok((status.success(), stdout, stderr))
}

/// Sanitizes Windows PowerShell stderr bytes for diagnostic logging by stripping control/BiDi
/// characters, redacting path-like or secret-bearing tokens, collapsing whitespace, and bounding length.
#[cfg(any(target_os = "windows", test))]
#[must_use]
pub(super) fn sanitize_powershell_stderr_diagnostic(stderr: &[u8]) -> Option<String> {
    if stderr.is_empty() {
        return None;
    }
    let raw = String::from_utf8_lossy(stderr);
    let mut cleaned = String::with_capacity(raw.len().min(MAX_POWERSHELL_STDERR_DIAGNOSTIC_CHARS));
    for character in raw.chars() {
        if is_forbidden_control_or_bidi(character) {
            cleaned.push(' ');
        } else {
            cleaned.push(character);
        }
    }
    let mut sanitized = String::with_capacity(MAX_POWERSHELL_STDERR_DIAGNOSTIC_CHARS);
    let mut char_count = 0_usize;
    for token in cleaned.split_whitespace() {
        let replacement = if token_looks_sensitive_or_path(token) {
            "[redacted]"
        } else {
            token
        };
        if !sanitized.is_empty() {
            if char_count >= MAX_POWERSHELL_STDERR_DIAGNOSTIC_CHARS {
                break;
            }
            sanitized.push(' ');
            char_count += 1;
        }
        for ch in replacement.chars() {
            if char_count >= MAX_POWERSHELL_STDERR_DIAGNOSTIC_CHARS {
                break;
            }
            sanitized.push(ch);
            char_count += 1;
        }
        if char_count >= MAX_POWERSHELL_STDERR_DIAGNOSTIC_CHARS {
            break;
        }
    }
    let trimmed = sanitized.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_owned())
    }
}

/// Returns true when a PowerShell diagnostic token resembles a local/UNC/Unix path or secret field.
#[cfg(any(target_os = "windows", test))]
fn token_looks_sensitive_or_path(token: &str) -> bool {
    let bytes = token.as_bytes();
    let has_drive_prefix = bytes
        .windows(2)
        .any(|pair| pair[0].is_ascii_alphabetic() && pair[1] == b':');
    if has_drive_prefix || token.contains('\\') || token.contains('/') {
        return true;
    }
    let lower = token.to_ascii_lowercase();
    lower.contains("password")
        || lower.contains("passwd")
        || lower.contains("secret")
        || lower.contains("token")
        || lower.contains("bearer")
        || lower.contains("authorization")
        || lower.contains("apikey")
        || lower.contains("api_key")
}

/// Validates a host-issued device identifier against emptiness, bounds, control/BiDi, whitespace, and `..`.
///
/// # Errors
///
/// Returns [`IpcError::SystemFsInvalidPath`] if the identifier violates safety constraints.
pub(super) fn validate_device_id(raw_device_id: &str) -> Result<&str, IpcError> {
    let trimmed = raw_device_id.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_DEVICE_ID_BYTES
        || trimmed.contains("..")
        || trimmed
            .chars()
            .any(|ch| is_forbidden_control_or_bidi(ch) || ch.is_whitespace())
    {
        return Err(IpcError::SystemFsInvalidPath);
    }
    Ok(trimmed)
}

/// Returns true when non-capacity structural or mount metadata changed between snapshots.
fn device_metadata_changed(
    previous: &SystemDeviceEntryDto,
    current: &SystemDeviceEntryDto,
) -> bool {
    previous.bus_type != current.bus_type
        || previous.fs_type != current.fs_type
        || previous.is_read_only != current.is_read_only
        || previous.is_removable != current.is_removable
        || previous.label != current.label
        || previous.mount_path != current.mount_path
        || previous.volume_label != current.volume_label
}

/// Projects a [`SystemDeviceEntryDto`] into a [`DeviceDiffNotice`] tagged with `change_kind`.
fn device_notice_from_entry(
    entry: &SystemDeviceEntryDto,
    change_kind: &'static str,
) -> DeviceDiffNotice {
    DeviceDiffNotice {
        bus_type: entry.bus_type.clone(),
        change_kind,
        device_id: entry.device_id.clone(),
        fs_type: entry.fs_type.clone(),
        is_mounted: entry.is_mounted,
        is_removable: entry.is_removable,
        label: entry.label.clone(),
        mount_path: entry.mount_path.clone(),
    }
}

/// Matches a four-byte `/proc/mounts` octal escape sequence at `index`.
#[cfg(target_os = "linux")]
fn match_proc_mount_escape(bytes: &[u8], index: usize) -> Option<char> {
    match bytes.get(index..index + 4) {
        Some(b"\\040") => Some(' '),
        Some(b"\\011") => Some('\t'),
        Some(b"\\012") => Some('\n'),
        Some(b"\\134") => Some('\\'),
        _ => None,
    }
}

/// Parses one Windows PowerShell drive JSON object into a normalized [`SystemDeviceEntryDto`].
#[cfg(any(target_os = "windows", test))]
fn parse_single_windows_device_json(
    item: &serde_json::Value,
    system_drive: Option<char>,
) -> Option<SystemDeviceEntryDto> {
    let object = item.as_object()?;
    let raw_letter = object.get("letter")?.as_str()?.trim();
    let letter = raw_letter.chars().next()?.to_ascii_uppercase();
    if !letter.is_ascii_alphabetic() {
        return None;
    }
    let is_ready = object
        .get("isReady")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(false);
    let drive_type = object
        .get("driveType")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("");
    let raw_bus = object
        .get("busType")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("");
    let bus_type = if raw_bus.trim().is_empty() && drive_type.eq_ignore_ascii_case("Network") {
        "network"
    } else if raw_bus.trim().is_empty() && drive_type.eq_ignore_ascii_case("Removable") {
        "usb"
    } else {
        normalize_bus_type(raw_bus)
    };
    let is_removable = drive_type.eq_ignore_ascii_case("Removable")
        || drive_type.eq_ignore_ascii_case("CDRom")
        || bus_type == "usb";
    let is_protected = is_protected_windows_drive(letter, system_drive);
    let volume_label = object
        .get("label")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned);
    let label = match &volume_label {
        Some(vol) => format!("{vol} ({letter}:)"),
        None => format!("Drive ({letter}:)"),
    };
    let fs_type = object
        .get("fsType")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_ascii_lowercase);
    let model = object
        .get("model")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned);
    let total_bytes = object.get("totalBytes").and_then(serde_json::Value::as_u64);
    let free_bytes = object.get("freeBytes").and_then(serde_json::Value::as_u64);
    let available_bytes = object
        .get("availableBytes")
        .and_then(serde_json::Value::as_u64)
        .or(free_bytes);
    let is_read_only = object
        .get("isReadOnly")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or_else(|| drive_type.eq_ignore_ascii_case("CDRom"));

    let can_eject = is_removable && !is_protected && is_ready;
    Some(SystemDeviceEntryDto {
        available_bytes: if is_ready { available_bytes } else { None },
        bus_type: bus_type.to_owned(),
        can_eject,
        can_mount: false,
        can_unmount: can_eject,
        device_id: format!("win-drive:{letter}"),
        free_bytes: if is_ready { free_bytes } else { None },
        fs_type,
        is_mounted: is_ready,
        is_read_only,
        is_removable,
        label,
        model,
        mount_path: if is_ready {
            Some(format!("{letter}:\\"))
        } else {
            None
        },
        total_bytes,
        volume_label,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_device(
        device_id: &str,
        is_mounted: bool,
        mount_path: Option<&str>,
        free_bytes: Option<u64>,
    ) -> SystemDeviceEntryDto {
        SystemDeviceEntryDto {
            available_bytes: free_bytes,
            bus_type: "usb".to_owned(),
            can_eject: true,
            can_mount: !is_mounted,
            can_unmount: is_mounted,
            device_id: device_id.to_owned(),
            free_bytes,
            fs_type: Some("exfat".to_owned()),
            is_mounted,
            is_read_only: false,
            is_removable: true,
            label: "USB Stick".to_owned(),
            model: Some("Flash Drive".to_owned()),
            mount_path: mount_path.map(str::to_owned),
            total_bytes: Some(32_000_000_000),
            volume_label: Some("USB_STICK".to_owned()),
        }
    }

    #[test]
    fn validate_device_id_enforces_bounds_control_whitespace_and_traversal() {
        assert_eq!(
            validate_device_id("udisks2:sdb1").ok(),
            Some("udisks2:sdb1")
        );
        assert_eq!(validate_device_id("win-drive:E").ok(), Some("win-drive:E"));
        assert!(matches!(
            validate_device_id(""),
            Err(IpcError::SystemFsInvalidPath)
        ));
        assert!(matches!(
            validate_device_id("   "),
            Err(IpcError::SystemFsInvalidPath)
        ));
        assert!(matches!(
            validate_device_id("udisks2:../etc"),
            Err(IpcError::SystemFsInvalidPath)
        ));
        assert!(matches!(
            validate_device_id("udisks2:sdb 1"),
            Err(IpcError::SystemFsInvalidPath)
        ));
        assert!(matches!(
            validate_device_id("udisks2:sdb1\0"),
            Err(IpcError::SystemFsInvalidPath)
        ));
        let oversized = "a".repeat(MAX_DEVICE_ID_BYTES + 1);
        assert!(matches!(
            validate_device_id(&oversized),
            Err(IpcError::SystemFsInvalidPath)
        ));
    }

    #[test]
    fn protected_linux_mounts_and_windows_drives_block_system_targets_and_allow_removable() {
        for protected in [
            "/",
            "/boot",
            "/boot/efi",
            "/efi",
            "/home",
            "/usr",
            "/usr/local",
            "/var",
            "/etc",
            "/proc",
            "/proc/sys",
            "/sys",
            "/dev",
            "/dev/shm",
            "/run",
            "/tmp",
        ] {
            assert!(
                is_protected_linux_mount(protected),
                "system mount `{protected}` must be protected"
            );
        }
        for removable in ["/run/media/alice/USB", "/media/usb", "/mnt/backup"] {
            assert!(
                !is_protected_linux_mount(removable),
                "removable mount `{removable}` must not be marked protected"
            );
        }

        assert!(is_protected_windows_drive('C', Some('C')));
        assert!(is_protected_windows_drive('c', None));
        assert!(is_protected_windows_drive('D', Some('D')));
        assert!(!is_protected_windows_drive('E', Some('C')));
        assert!(is_protected_windows_drive('1', Some('C')));
    }

    #[test]
    fn diff_device_snapshots_classifies_lifecycle_transitions_and_ignores_free_space_churn() {
        let usb_unmounted = sample_device("udisks2:sdb1", false, None, None);
        let usb_mounted = sample_device(
            "udisks2:sdb1",
            true,
            Some("/run/media/user/USB"),
            Some(10_000),
        );
        let usb_mounted_written = sample_device(
            "udisks2:sdb1",
            true,
            Some("/run/media/user/USB"),
            Some(9_500),
        );

        let added = diff_device_snapshots(&[], std::slice::from_ref(&usb_unmounted));
        assert_eq!(added.len(), 1);
        assert_eq!(added[0].change_kind, "added");

        let mounted = diff_device_snapshots(
            std::slice::from_ref(&usb_unmounted),
            std::slice::from_ref(&usb_mounted),
        );
        assert_eq!(mounted.len(), 1);
        assert_eq!(mounted[0].change_kind, "mounted");
        assert_eq!(
            mounted[0].mount_path.as_deref(),
            Some("/run/media/user/USB")
        );

        let no_churn = diff_device_snapshots(
            std::slice::from_ref(&usb_mounted),
            std::slice::from_ref(&usb_mounted_written),
        );
        assert!(
            no_churn.is_empty(),
            "free/available byte churn must not emit spurious hotplug changes"
        );

        let unmounted = diff_device_snapshots(
            std::slice::from_ref(&usb_mounted),
            std::slice::from_ref(&usb_unmounted),
        );
        assert_eq!(unmounted.len(), 1);
        assert_eq!(unmounted[0].change_kind, "unmounted");

        let removed = diff_device_snapshots(std::slice::from_ref(&usb_unmounted), &[]);
        assert_eq!(removed.len(), 1);
        assert_eq!(removed[0].change_kind, "removed");
    }

    #[test]
    fn windows_device_and_disk_space_json_parsers_enforce_protection_and_bounds() {
        let json_payload = br#"[
            {"letter":"C","label":"System","fsType":"NTFS","totalBytes":500000,"freeBytes":100000,"availableBytes":95000,"driveType":"Fixed","busType":"NVMe","model":"SSD0","isReady":true},
            {"letter":"E","label":"Backup","fsType":"exFAT","totalBytes":64000,"freeBytes":32000,"availableBytes":32000,"driveType":"Removable","busType":"USB","model":"SanDisk","isReady":true}
        ]"#;
        let devices =
            parse_windows_devices_json(json_payload, Some('C')).expect("parse windows devices");
        assert_eq!(devices.len(), 2);
        assert_eq!(devices[0].device_id, "win-drive:C");
        assert!(!devices[0].can_eject);
        assert!(!devices[0].can_unmount);
        assert_eq!(devices[0].bus_type, "nvme");

        assert_eq!(devices[1].device_id, "win-drive:E");
        assert!(devices[1].is_removable);
        assert!(devices[1].can_eject);
        assert!(devices[1].can_unmount);
        assert!(!devices[1].can_mount);
        assert_eq!(devices[1].label, "Backup (E:)");
        assert_eq!(devices[1].fs_type.as_deref(), Some("exfat"));

        assert_eq!(parse_windows_drive_device_id("win-drive:e").ok(), Some('E'));
        assert!(matches!(
            parse_windows_drive_device_id("win-drive:EE"),
            Err(IpcError::SystemFsInvalidPath)
        ));

        let disk_json = "\u{feff}{\"isReady\":true,\"totalBytes\":500,\"freeBytes\":200,\"availableBytes\":180,\"fsType\":\"NTFS\",\"isReadOnly\":false}".as_bytes();
        let space =
            parse_windows_disk_space_json(disk_json, "C:\\Users").expect("parse disk space");
        assert_eq!(space.total_bytes, 500);
        assert_eq!(space.free_bytes, 200);
        assert_eq!(space.available_bytes, 180);
        assert_eq!(space.fs_type.as_deref(), Some("ntfs"));

        assert_eq!(
            normalize_windows_probe_path(r"\\?\C:\Users\runneradmin\Temp"),
            r"C:\Users\runneradmin\Temp"
        );
        assert_eq!(
            normalize_windows_probe_path(r"\\?\UNC\server\share\vault"),
            r"\\server\share\vault"
        );
        assert_eq!(
            normalize_windows_probe_path(r"C:\Users\runneradmin\Temp"),
            r"C:\Users\runneradmin\Temp"
        );
    }

    #[test]
    fn deterministic_mount_place_id_is_stable_and_distinct() {
        let first = deterministic_mount_place_id("/run/media/alice/USB");
        let repeat = deterministic_mount_place_id("/run/media/alice/USB");
        let second = deterministic_mount_place_id("/run/media/alice/OTHER");
        assert_eq!(first, repeat);
        assert_ne!(first, second);
        assert!(first.starts_with("mount-"));
        assert_eq!(first.len(), "mount-".len() + 12);
    }

    #[test]
    fn windows_drive_detach_error_rejects_transient_access_denied_as_still_mounted() {
        let not_found = std::io::Error::from(std::io::ErrorKind::NotFound);
        let denied = std::io::Error::from(std::io::ErrorKind::PermissionDenied);
        let not_ready = std::io::Error::from_raw_os_error(21);
        let invalid_drive = std::io::Error::from_raw_os_error(15);

        assert!(is_windows_drive_detach_error(&not_found));
        assert!(is_windows_drive_detach_error(&not_ready));
        assert!(is_windows_drive_detach_error(&invalid_drive));
        assert!(
            !is_windows_drive_detach_error(&denied),
            "transient access denied must not falsely indicate drive ejection"
        );
    }

    #[test]
    fn sanitize_powershell_stderr_diagnostic_strips_paths_secrets_and_control_chars() {
        assert_eq!(sanitize_powershell_stderr_diagnostic(b""), None);
        assert_eq!(sanitize_powershell_stderr_diagnostic(b"  \r\n\t\0  "), None);

        let raw = concat!(
            "Get-CimInstance : Access denied at C:\\Users\\alice\\AppData\\script.ps1\r\n",
            "UNC \\\\fileserver\\private\\share Unix /home/alice/vault\n",
            "Authorization=Bearer_xyz token=abc123 \u{202E}bidi"
        );
        let sanitized =
            sanitize_powershell_stderr_diagnostic(raw.as_bytes()).expect("sanitized excerpt");
        assert!(sanitized.contains("Get-CimInstance"));
        assert!(sanitized.contains("Access denied"));
        assert!(!sanitized.contains("alice"));
        assert!(!sanitized.contains("fileserver"));
        assert!(!sanitized.contains("Bearer_xyz"));
        assert!(!sanitized.contains("abc123"));
        assert!(!sanitized.contains('\u{202E}'));
        assert!(!sanitized.contains('\n'));
        assert!(!sanitized.contains('\r'));
        assert!(sanitized.contains("[redacted]"));

        let huge = "ErrorCategory ".repeat(64);
        let bounded =
            sanitize_powershell_stderr_diagnostic(huge.as_bytes()).expect("bounded excerpt");
        assert!(bounded.chars().count() <= MAX_POWERSHELL_STDERR_DIAGNOSTIC_CHARS);
    }
}
