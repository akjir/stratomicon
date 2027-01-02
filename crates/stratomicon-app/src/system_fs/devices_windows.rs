// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Windows disk capacity, removable drive inventory, and Shell COM eject helpers using bounded
//! `CREATE_NO_WINDOW` PowerShell probes with zero `unsafe` and zero external Cargo dependencies.

use std::collections::BTreeMap;
use std::env;
use std::fs;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::thread;
use std::time::{Duration, Instant};

use stratomicon_core::{LogLevel, LogSubsystem};
use stratomicon_protocol::CoreBridge;

use crate::error::IpcError;

use super::devices_common::{
    is_protected_windows_drive, is_windows_drive_detach_error, normalize_windows_probe_path,
    parse_windows_devices_json, parse_windows_disk_space_json, parse_windows_drive_device_id,
    run_command_bounded_stdout, sanitize_powershell_stderr_diagnostic, DEVICE_ACTION_TIMEOUT,
    MAX_SUBPROCESS_STDOUT_BYTES,
};
use super::dto::{SystemDeviceEntryDto, SystemDiskSpaceDto};
use super::shared::validate_system_path;

/// Win32 `CREATE_NO_WINDOW` flag preventing console window flashes.
const WINDOWS_CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Static PowerShell script returning JSON capacity metadata for `$env:STRATOMICON_TARGET_PATH`.
const WINDOWS_DISK_SPACE_SCRIPT: &str = r"
$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) } catch {}
$root = [System.IO.Path]::GetPathRoot($env:STRATOMICON_TARGET_PATH)
if ([string]::IsNullOrWhiteSpace($root)) { exit 1 }
$drive = New-Object System.IO.DriveInfo($root)
$isReady = [bool]$drive.IsReady
$totalBytes = [uint64]0
$freeBytes = [uint64]0
$availableBytes = [uint64]0
$fsType = ''
if ($isReady) {
    $totalBytes = [uint64]$drive.TotalSize
    $freeBytes = [uint64]$drive.TotalFreeSpace
    $availableBytes = [uint64]$drive.AvailableFreeSpace
    $fsType = [string]$drive.DriveFormat
}
$result = [ordered]@{
    isReady = $isReady
    totalBytes = $totalBytes
    freeBytes = $freeBytes
    availableBytes = $availableBytes
    fsType = $fsType
    isReadOnly = ($drive.DriveType -eq [System.IO.DriveType]::CDRom)
}
$result | ConvertTo-Json -Compress
";

/// Static PowerShell script invoking Shell COM `Eject` on `$env:STRATOMICON_DRIVE_LETTER`.
const WINDOWS_EJECT_DRIVE_SCRIPT: &str = r"
$ErrorActionPreference = 'Stop'
$letter = $env:STRATOMICON_DRIVE_LETTER
if ($letter -notmatch '^[A-Z]$') { exit 2 }
$shell = New-Object -ComObject Shell.Application
$driveItem = $shell.NameSpace(17).ParseName($letter + ':')
if ($null -eq $driveItem) { exit 3 }
$driveItem.InvokeVerb('Eject')
";

/// Polling interval while confirming a removable drive became unready after eject.
const WINDOWS_EJECT_VERIFY_POLL: Duration = Duration::from_millis(150);

/// Maximum poll window verifying a removable drive detached after Shell COM `Eject`.
const WINDOWS_EJECT_VERIFY_TIMEOUT: Duration = Duration::from_millis(1_500);

/// Static PowerShell script returning compact JSON inventory for all mounted/attached drives.
const WINDOWS_LIST_DEVICES_SCRIPT: &str = r"
$ErrorActionPreference = 'SilentlyContinue'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) } catch {}
$diskMeta = @{}
try {
    $partitions = Get-CimInstance -ClassName Win32_LogicalDiskToPartition
    $diskToPart = Get-CimInstance -ClassName Win32_DiskDriveToDiskPartition
    $disks = @{}
    foreach ($disk in (Get-CimInstance -ClassName Win32_DiskDrive)) {
        $disks[$disk.DeviceID] = $disk
    }
    $partToDisk = @{}
    foreach ($link in $diskToPart) {
        if ($link.Antecedent -and $link.Dependent) {
            $partToDisk[$link.Dependent.DeviceID] = $link.Antecedent.DeviceID
        }
    }
    foreach ($link in $partitions) {
        if ($link.Antecedent -and $link.Dependent) {
            $driveId = $link.Dependent.DeviceID
            $diskId = $partToDisk[$link.Antecedent.DeviceID]
            if ($diskId -and $disks.ContainsKey($diskId)) {
                $disk = $disks[$diskId]
                $diskMeta[$driveId] = @{
                    busType = [string]$disk.InterfaceType
                    model = [string]$disk.Model
                }
            }
        }
    }
} catch {}
$entries = @()
foreach ($drive in [System.IO.DriveInfo]::GetDrives()) {
    $name = [string]$drive.Name
    if ($name.Length -lt 1) { continue }
    $letter = $name.Substring(0, 1).ToUpperInvariant()
    $key = $letter + ':'
    $meta = $diskMeta[$key]
    $isReady = [bool]$drive.IsReady
    $label = ''
    $fsType = ''
    $totalBytes = $null
    $freeBytes = $null
    $availableBytes = $null
    if ($isReady) {
        try {
            $label = [string]$drive.VolumeLabel
            $fsType = [string]$drive.DriveFormat
            $totalBytes = [uint64]$drive.TotalSize
            $freeBytes = [uint64]$drive.TotalFreeSpace
            $availableBytes = [uint64]$drive.AvailableFreeSpace
        } catch {
            $isReady = $false
        }
    }
    $busType = ''
    $model = ''
    if ($meta) {
        $busType = [string]$meta.busType
        $model = [string]$meta.model
    }
    $entries += [ordered]@{
        letter = $letter
        label = $label
        fsType = $fsType
        totalBytes = $totalBytes
        freeBytes = $freeBytes
        availableBytes = $availableBytes
        driveType = [string]$drive.DriveType
        busType = $busType
        model = $model
        isReady = $isReady
        isReadOnly = ($drive.DriveType -eq [System.IO.DriveType]::CDRom)
    }
}
ConvertTo-Json -InputObject $entries -Compress
";

/// Maximum duration permitted for read-only Windows PowerShell capacity and device probes (`12 seconds`).
const WINDOWS_PROBE_TIMEOUT: Duration = Duration::from_secs(12);

/// Maps disk space for multiple Windows paths directly from a pre-fetched device slice,
/// avoiding a redundant second PowerShell spawn during `listPlaces`.
#[must_use]
pub(super) fn batch_disk_space_for_paths_with_devices(
    paths: &[PathBuf],
    devices: &[SystemDeviceEntryDto],
) -> BTreeMap<String, SystemDiskSpaceDto> {
    let mut results = BTreeMap::new();
    let by_letter: BTreeMap<char, &SystemDeviceEntryDto> = devices
        .iter()
        .filter_map(|device| {
            let letter = parse_windows_drive_device_id(&device.device_id).ok()?;
            Some((letter, device))
        })
        .collect();

    for path in paths {
        let Some(letter) = extract_windows_drive_letter(path) else {
            continue;
        };
        let Some(device) = by_letter.get(&letter) else {
            continue;
        };
        let (Some(total_bytes), Some(free_bytes)) = (device.total_bytes, device.free_bytes) else {
            continue;
        };
        let key = path.to_string_lossy().into_owned();
        results.insert(
            key.clone(),
            SystemDiskSpaceDto {
                available_bytes: device.available_bytes.unwrap_or(free_bytes),
                free_bytes,
                fs_type: device.fs_type.clone(),
                is_read_only: device.is_read_only,
                path: key,
                total_bytes,
            },
        );
    }
    results
}

/// Safely ejects a validated removable Windows drive via Shell COM `Eject`.
///
/// # Errors
///
/// Returns [`IpcError`] on invalid, protected, non-removable, missing, or busy drive.
pub(super) fn eject_device(
    device_id: &str,
    log_bridge: Option<&CoreBridge>,
) -> Result<(), IpcError> {
    let letter = parse_windows_drive_device_id(device_id)?;
    let system_drive = current_windows_system_drive();
    if is_protected_windows_drive(letter, system_drive) {
        return Err(IpcError::SystemFsInvalidPath);
    }

    let devices = list_devices(log_bridge)?;
    let target = devices
        .iter()
        .find(|entry| entry.device_id == device_id)
        .ok_or(IpcError::SystemFsNotFound)?;
    if !target.is_removable || !target.can_eject || !target.is_mounted {
        return Err(IpcError::SystemFsInvalidPath);
    }

    let mut command = build_powershell_command(WINDOWS_EJECT_DRIVE_SCRIPT);
    command.env("STRATOMICON_DRIVE_LETTER", letter.to_string());
    let (success, _stdout, stderr) =
        run_command_bounded_stdout(&mut command, DEVICE_ACTION_TIMEOUT, 4_096)?;
    if !success {
        log_windows_powershell_failure(log_bridge, "eject_device", &stderr);
        return Err(IpcError::SystemFsOperationFailed);
    }

    let drive_root = PathBuf::from(format!("{letter}:\\"));
    let deadline = Instant::now() + WINDOWS_EJECT_VERIFY_TIMEOUT;
    while Instant::now() < deadline {
        if is_windows_drive_detached(&drive_root) {
            return Ok(());
        }
        thread::sleep(WINDOWS_EJECT_VERIFY_POLL);
    }
    if !is_windows_drive_detached(&drive_root) {
        return Err(IpcError::SystemFsDeviceBusy);
    }
    Ok(())
}

/// Queries total, free, and available disk space for one validated Windows path.
///
/// # Errors
///
/// Returns [`IpcError`] when `raw_path` is invalid, missing, or PowerShell fails.
pub(super) fn get_disk_space(
    raw_path: &str,
    log_bridge: Option<&CoreBridge>,
) -> Result<SystemDiskSpaceDto, IpcError> {
    let validated = validate_system_path(raw_path)?;
    if !validated.exists() {
        return Err(IpcError::SystemFsNotFound);
    }
    let path_text = validated.to_string_lossy().into_owned();
    let probe_path = normalize_windows_probe_path(&path_text);
    let mut command = build_powershell_command(WINDOWS_DISK_SPACE_SCRIPT);
    command.env("STRATOMICON_TARGET_PATH", &probe_path);
    let (success, stdout, stderr) = run_command_bounded_stdout(
        &mut command,
        WINDOWS_PROBE_TIMEOUT,
        MAX_SUBPROCESS_STDOUT_BYTES,
    )?;
    if !success {
        log_windows_powershell_failure(log_bridge, "get_disk_space", &stderr);
        return Err(IpcError::SystemFsOperationFailed);
    }
    parse_windows_disk_space_json(&stdout, &path_text)
}

/// Enumerates attached Windows drives with capacity, filesystem, bus, and removable metadata.
///
/// # Errors
///
/// Returns [`IpcError::SystemFsOperationFailed`] when PowerShell enumeration fails.
pub(super) fn list_devices(
    log_bridge: Option<&CoreBridge>,
) -> Result<Vec<SystemDeviceEntryDto>, IpcError> {
    let mut command = build_powershell_command(WINDOWS_LIST_DEVICES_SCRIPT);
    let (success, stdout, stderr) = run_command_bounded_stdout(
        &mut command,
        WINDOWS_PROBE_TIMEOUT,
        MAX_SUBPROCESS_STDOUT_BYTES,
    )?;
    if !success {
        log_windows_powershell_failure(log_bridge, "list_devices", &stderr);
        return Err(IpcError::SystemFsOperationFailed);
    }
    parse_windows_devices_json(&stdout, current_windows_system_drive())
}

/// Unmounts a removable Windows drive by delegating to Shell COM safe eject.
///
/// # Errors
///
/// Returns [`IpcError`] on invalid, protected, non-removable, missing, or busy drive.
pub(super) fn unmount_device(
    device_id: &str,
    log_bridge: Option<&CoreBridge>,
) -> Result<(), IpcError> {
    eject_device(device_id, log_bridge)
}

/// Builds a hidden non-interactive `powershell.exe` command executing static `script`.
fn build_powershell_command(script: &str) -> Command {
    let mut command = Command::new(resolve_windows_powershell_path());
    command.creation_flags(WINDOWS_CREATE_NO_WINDOW).args([
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        script,
    ]);
    command
}

/// Resolves the active Windows `%SystemDrive%` letter (defaulting to `Some('C')`).
fn current_windows_system_drive() -> Option<char> {
    env::var("SystemDrive")
        .ok()
        .and_then(|value| value.trim().chars().next())
        .filter(char::is_ascii_alphabetic)
        .map(|letter| letter.to_ascii_uppercase())
}

/// Extracts an uppercase ASCII drive letter prefix (`C:\...` -> `Some('C')`) from `path`.
fn extract_windows_drive_letter(path: &Path) -> Option<char> {
    let text = path.to_string_lossy();
    let trimmed = text.strip_prefix(r"\\?\").unwrap_or(&text);
    let mut chars = trimmed.chars();
    let first = chars.next()?;
    if first.is_ascii_alphabetic() && chars.next() == Some(':') {
        Some(first.to_ascii_uppercase())
    } else {
        None
    }
}

/// Probes `drive_root` via `symlink_metadata` so transient antivirus access denials do not
/// falsely report a still-mounted removable drive as ejected.
fn is_windows_drive_detached(drive_root: &Path) -> bool {
    match fs::symlink_metadata(drive_root) {
        Ok(_) => false,
        Err(error) => is_windows_drive_detach_error(&error),
    }
}

/// Logs a sanitized `Warn` diagnostic when a Windows PowerShell device probe exits non-zero,
/// never exposing raw paths, secrets, or control/BiDi characters.
fn log_windows_powershell_failure(
    log_bridge: Option<&CoreBridge>,
    operation: &'static str,
    stderr: &[u8],
) {
    let Some(bridge) = log_bridge else {
        return;
    };
    let sanitized_stderr = sanitize_powershell_stderr_diagnostic(stderr);
    let _ = bridge.log_event_lazy(
        LogLevel::Warn,
        LogSubsystem::Transport,
        "system_fs.devices.windows_powershell_failed",
        None,
        |fields| {
            fields.insert("operation".to_owned(), operation.to_owned());
            if let Some(excerpt) = sanitized_stderr.as_deref() {
                fields.insert("stderr_excerpt".to_owned(), excerpt.to_owned());
            }
        },
    );
}

/// Resolves the canonical built-in Windows PowerShell 5.1 binary under `%SystemRoot%`, falling
/// back to `powershell.exe` if the expected path is absent.
fn resolve_windows_powershell_path() -> PathBuf {
    let system_root = env::var_os("SystemRoot")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
    let candidate = system_root
        .join("System32")
        .join("WindowsPowerShell")
        .join("v1.0")
        .join("powershell.exe");
    if candidate.is_file() {
        candidate
    } else {
        PathBuf::from("powershell.exe")
    }
}
