// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Vault file routing, file handler preferences, raw-text, binary, and sync-rule IPC commands.

use std::fs::{self, Metadata, OpenOptions};
use std::io::{Error as IoError, ErrorKind, Read};
#[cfg(unix)]
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
#[cfg(windows)]
use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
#[cfg(windows)]
use std::path::Prefix;
use std::path::{Component, Path};

use stratomicon_core::{CoreError, ResolvedSyncRules, MAX_VAULT_BINARY_BYTES};
use stratomicon_library::is_forbidden_control_or_bidi;
use tauri::State;

use crate::commands;
use crate::dto::{
    FileHandlerPreferenceDto, IndexStatsDto, LinkHandlerPreferenceDto, MovedVaultFileDto,
    OpenedVaultFileDto, RawTextFileDetailDto, VaultBinaryFileDto, VaultFileEntryDto,
    VaultFileFilterDto, VaultFilePageDto,
};
use crate::ipc::{AppState, IpcError};

/// Maximum permitted byte length for a host OS source path passed to `plugin_import_vault_file`.
const MAX_EXTERNAL_IMPORT_PATH_BYTES: usize = 4_096;

/// Linux/Android `ELOOP` errno returned when `O_NOFOLLOW` encounters a symbolic link.
#[cfg(any(target_os = "linux", target_os = "android"))]
const UNIX_ERRNO_ELOOP: i32 = 40;

/// Linux/Android `O_NOFOLLOW | O_NONBLOCK` flags for `arm`/`aarch64`.
#[cfg(all(
    any(target_os = "linux", target_os = "android"),
    any(target_arch = "arm", target_arch = "aarch64")
))]
const UNIX_OPEN_NOFOLLOW_NONBLOCK: i32 = 0x8000 | 0x800;

/// Linux/Android `O_NOFOLLOW | O_NONBLOCK` flags for `x86`/`x86_64`.
#[cfg(all(
    any(target_os = "linux", target_os = "android"),
    any(target_arch = "x86", target_arch = "x86_64")
))]
const UNIX_OPEN_NOFOLLOW_NONBLOCK: i32 = 0x2_0000 | 0x800;

/// Fallback Unix custom open flags when architecture-specific flag values are unknown.
#[cfg(all(
    unix,
    not(all(
        any(target_os = "linux", target_os = "android"),
        any(
            target_arch = "arm",
            target_arch = "aarch64",
            target_arch = "x86",
            target_arch = "x86_64"
        )
    ))
))]
const UNIX_OPEN_NOFOLLOW_NONBLOCK: i32 = 0;

/// Windows `FILE_ATTRIBUTE_REPARSE_POINT` bit identifying symbolic links and NTFS junctions.
#[cfg(windows)]
const WINDOWS_FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;

/// Windows `FILE_FLAG_OPEN_REPARSE_POINT` flag opening reparse points without dereferencing.
#[cfg(windows)]
const WINDOWS_FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;

/// Handles the `copy_vault_file` IPC command for both `.nom` and non-`.nom` files.
#[tauri::command]
pub(crate) async fn copy_vault_file(
    source_relative_path: String,
    target_relative_path: String,
    state: State<'_, AppState>,
) -> Result<VaultFileEntryDto, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "vault",
        "Handled copy_vault_file IPC request.",
        move |app_state| {
            app_state
                .core()
                .copy_vault_file(&source_relative_path, &target_relative_path)
        },
    )
    .await
}

/// Handles the `create_binary_vault_file` IPC command for creating new non-`.nom` binary files.
#[tauri::command]
pub(crate) async fn create_binary_vault_file(
    relative_path: String,
    bytes_base64: String,
    state: State<'_, AppState>,
) -> Result<VaultFileEntryDto, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "vault",
        "Handled create_binary_vault_file IPC request.",
        move |app_state| {
            app_state
                .core()
                .create_binary_vault_file(&relative_path, &bytes_base64)
        },
    )
    .await
}

/// Handles the `create_raw_text_file` IPC command for creating new non-`.nom` text files.
#[tauri::command]
pub(crate) async fn create_raw_text_file(
    relative_path: String,
    content: String,
    state: State<'_, AppState>,
) -> Result<RawTextFileDetailDto, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "vault",
        "Handled create_raw_text_file IPC request.",
        move |app_state| {
            app_state
                .core()
                .create_raw_text_file(&relative_path, &content)
        },
    )
    .await
}

/// Handles the `delete_vault_file` IPC command for both `.nom` and non-`.nom` files.
#[tauri::command]
pub(crate) async fn delete_vault_file(
    relative_path: String,
    expected_revision: Option<String>,
    state: State<'_, AppState>,
) -> Result<IndexStatsDto, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "vault",
        "Handled delete_vault_file IPC request.",
        move |app_state| {
            app_state
                .core()
                .delete_vault_file(&relative_path, expected_revision.as_deref())
        },
    )
    .await
}

/// Handles the `get_sync_rules_for` IPC command.
#[tauri::command]
pub(crate) async fn get_sync_rules_for(
    relative_path: String,
    state: State<'_, AppState>,
) -> Result<ResolvedSyncRules, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "sync",
        "Handled get_sync_rules_for IPC request.",
        move |app_state| app_state.core().get_sync_rules_for(&relative_path),
    )
    .await
}

/// Handles the `list_file_handlers` IPC command.
#[tauri::command]
pub(crate) async fn list_file_handlers(
    state: State<'_, AppState>,
) -> Result<Vec<FileHandlerPreferenceDto>, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "core",
        "Handled list_file_handlers IPC request.",
        |app_state| app_state.core().list_file_handlers(),
    )
    .await
}

/// Handles the `list_link_handlers` IPC command.
#[tauri::command]
pub(crate) async fn list_link_handlers(
    state: State<'_, AppState>,
) -> Result<Vec<LinkHandlerPreferenceDto>, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "core",
        "Handled list_link_handlers IPC request.",
        |app_state| app_state.core().list_link_handlers(),
    )
    .await
}

/// Handles the `list_vault_files` IPC command.
#[tauri::command]
pub(crate) async fn list_vault_files(
    state: State<'_, AppState>,
) -> Result<Vec<VaultFileEntryDto>, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "vault",
        "Handled list_vault_files IPC request.",
        |app_state| app_state.core().list_vault_files(),
    )
    .await
}

/// Handles the `list_vault_files_page` IPC command returning paginated vault files and metadata.
#[tauri::command]
pub(crate) async fn list_vault_files_page(
    filter: Option<VaultFileFilterDto>,
    state: State<'_, AppState>,
) -> Result<VaultFilePageDto, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "vault",
        "Handled list_vault_files_page IPC request.",
        move |app_state| {
            app_state
                .core()
                .list_vault_files_page(filter.unwrap_or_default())
        },
    )
    .await
}

/// Handles the `move_vault_file` IPC command for both `.nom` and non-`.nom` files.
#[tauri::command]
pub(crate) async fn move_vault_file(
    old_relative_path: String,
    new_relative_path: String,
    expected_revision: Option<String>,
    state: State<'_, AppState>,
) -> Result<MovedVaultFileDto, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "vault",
        "Handled move_vault_file IPC request.",
        move |app_state| {
            app_state.core().move_vault_file(
                &old_relative_path,
                &new_relative_path,
                expected_revision.as_deref(),
            )
        },
    )
    .await
}

/// Handles the `open_vault_file` IPC command applying four-way file classification.
#[tauri::command]
pub(crate) async fn open_vault_file(
    relative_path: String,
    mime_type: Option<String>,
    state: State<'_, AppState>,
) -> Result<OpenedVaultFileDto, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "vault",
        "Handled open_vault_file IPC request.",
        move |app_state| {
            app_state
                .core()
                .open_vault_file(&relative_path, mime_type.as_deref())
        },
    )
    .await
}

/// Handles the `plugin_copy_vault_file` IPC command enforcing plugin `file:write` permission.
#[tauri::command]
pub(crate) async fn plugin_copy_vault_file(
    plugin_id: String,
    source_relative_path: String,
    target_relative_path: String,
    state: State<'_, AppState>,
) -> Result<VaultFileEntryDto, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "vault",
        "Handled plugin_copy_vault_file IPC request.",
        move |app_state| {
            app_state.core().plugin_copy_vault_file(
                &plugin_id,
                &source_relative_path,
                &target_relative_path,
            )
        },
    )
    .await
}

/// Handles the `plugin_create_binary_vault_file` IPC command enforcing plugin `file:write` permission.
#[tauri::command]
pub(crate) async fn plugin_create_binary_vault_file(
    plugin_id: String,
    relative_path: String,
    bytes_base64: String,
    state: State<'_, AppState>,
) -> Result<VaultFileEntryDto, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "vault",
        "Handled plugin_create_binary_vault_file IPC request.",
        move |app_state| {
            app_state.core().plugin_create_binary_vault_file(
                &plugin_id,
                &relative_path,
                &bytes_base64,
            )
        },
    )
    .await
}

/// Handles the `plugin_create_raw_text_file` IPC command enforcing plugin `file:write` permission.
#[tauri::command]
pub(crate) async fn plugin_create_raw_text_file(
    plugin_id: String,
    relative_path: String,
    content: String,
    state: State<'_, AppState>,
) -> Result<RawTextFileDetailDto, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "vault",
        "Handled plugin_create_raw_text_file IPC request.",
        move |app_state| {
            app_state
                .core()
                .plugin_create_raw_text_file(&plugin_id, &relative_path, &content)
        },
    )
    .await
}

/// Handles the `plugin_delete_vault_file` IPC command enforcing plugin `file:write` permission.
#[tauri::command]
pub(crate) async fn plugin_delete_vault_file(
    plugin_id: String,
    relative_path: String,
    expected_revision: Option<String>,
    state: State<'_, AppState>,
) -> Result<IndexStatsDto, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "vault",
        "Handled plugin_delete_vault_file IPC request.",
        move |app_state| {
            app_state.core().plugin_delete_vault_file(
                &plugin_id,
                &relative_path,
                expected_revision.as_deref(),
            )
        },
    )
    .await
}

/// Handles the `plugin_get_sync_rules_for` IPC command enforcing plugin `sync:rules` permission.
#[tauri::command]
pub(crate) async fn plugin_get_sync_rules_for(
    plugin_id: String,
    relative_path: String,
    state: State<'_, AppState>,
) -> Result<ResolvedSyncRules, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "sync",
        "Handled plugin_get_sync_rules_for IPC request.",
        move |app_state| {
            app_state
                .core()
                .plugin_get_sync_rules_for(&plugin_id, &relative_path)
        },
    )
    .await
}

/// Handles the `plugin_import_vault_file` IPC command importing a verified regular host file into
/// the open vault on behalf of an active verified Core plugin holding `file:write`.
#[tauri::command]
pub(crate) async fn plugin_import_vault_file(
    plugin_id: String,
    source_path: String,
    target_relative_path: String,
    state: State<'_, AppState>,
) -> Result<VaultFileEntryDto, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "vault",
        "Handled plugin_import_vault_file IPC request.",
        move |app_state| {
            let expected_epoch = app_state
                .core()
                .preflight_core_plugin_binary_import(&plugin_id, &target_relative_path)?;
            let bytes = read_bounded_external_import_file(&source_path, MAX_VAULT_BINARY_BYTES)?;
            app_state
                .core()
                .plugin_create_binary_vault_file_bytes_for_epoch(
                    expected_epoch,
                    &plugin_id,
                    true,
                    &target_relative_path,
                    &bytes,
                )
                .map_err(IpcError::from)
        },
    )
    .await
}

/// Handles the `plugin_move_vault_file` IPC command enforcing plugin `file:write` permission.
#[tauri::command]
pub(crate) async fn plugin_move_vault_file(
    plugin_id: String,
    old_relative_path: String,
    new_relative_path: String,
    expected_revision: Option<String>,
    state: State<'_, AppState>,
) -> Result<MovedVaultFileDto, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "vault",
        "Handled plugin_move_vault_file IPC request.",
        move |app_state| {
            app_state.core().plugin_move_vault_file(
                &plugin_id,
                &old_relative_path,
                &new_relative_path,
                expected_revision.as_deref(),
            )
        },
    )
    .await
}

/// Handles the `plugin_read_vault_file_base64` IPC command enforcing plugin `file:read` permission.
#[tauri::command]
pub(crate) async fn plugin_read_vault_file_base64(
    plugin_id: String,
    relative_path: String,
    state: State<'_, AppState>,
) -> Result<VaultBinaryFileDto, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "vault",
        "Handled plugin_read_vault_file_base64 IPC request.",
        move |app_state| {
            app_state
                .core()
                .plugin_read_vault_file_base64(&plugin_id, &relative_path)
        },
    )
    .await
}

/// Handles the `plugin_save_raw_text_file` IPC command enforcing plugin `file:write` permission.
#[tauri::command]
pub(crate) async fn plugin_save_raw_text_file(
    plugin_id: String,
    relative_path: String,
    content: String,
    expected_revision: String,
    state: State<'_, AppState>,
) -> Result<RawTextFileDetailDto, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "vault",
        "Handled plugin_save_raw_text_file IPC request.",
        move |app_state| {
            app_state.core().plugin_save_raw_text_file(
                &plugin_id,
                &relative_path,
                &content,
                &expected_revision,
            )
        },
    )
    .await
}

/// Handles the `read_vault_file_base64` IPC command for plugin previews.
#[tauri::command]
pub(crate) async fn read_vault_file_base64(
    relative_path: String,
    state: State<'_, AppState>,
) -> Result<VaultBinaryFileDto, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "vault",
        "Handled read_vault_file_base64 IPC request.",
        move |app_state| app_state.core().read_vault_file_base64(&relative_path),
    )
    .await
}

/// Handles the `save_raw_text_file` IPC command.
#[tauri::command]
pub(crate) async fn save_raw_text_file(
    relative_path: String,
    content: String,
    expected_revision: String,
    state: State<'_, AppState>,
) -> Result<RawTextFileDetailDto, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "vault",
        "Handled save_raw_text_file IPC request.",
        move |app_state| {
            app_state
                .core()
                .save_raw_text_file(&relative_path, &content, &expected_revision)
        },
    )
    .await
}

/// Handles the `set_file_handler` IPC command.
#[tauri::command]
pub(crate) async fn set_file_handler(
    extension: String,
    handler: String,
    state: State<'_, AppState>,
) -> Result<Vec<FileHandlerPreferenceDto>, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "core",
        "Handled set_file_handler IPC request.",
        move |app_state| app_state.core().set_file_handler(&extension, &handler),
    )
    .await
}

/// Handles the `set_link_handler` IPC command.
#[tauri::command]
pub(crate) async fn set_link_handler(
    target: String,
    handler: String,
    state: State<'_, AppState>,
) -> Result<Vec<LinkHandlerPreferenceDto>, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "core",
        "Handled set_link_handler IPC request.",
        move |app_state| app_state.core().set_link_handler(&target, &handler),
    )
    .await
}

/// Returns true when a single path segment is forbidden on Windows (traversal, NTFS Alternate
/// Data Streams, invalid characters, trailing dots/spaces, or reserved DOS device names).
#[cfg(any(test, windows))]
fn is_forbidden_windows_import_segment(segment: &str) -> bool {
    if segment == "." || segment == ".." || segment.ends_with('.') || segment.ends_with(' ') {
        return true;
    }
    if segment.bytes().any(|byte| {
        matches!(
            byte,
            b'<' | b'>' | b':' | b'"' | b'/' | b'\\' | b'|' | b'?' | b'*'
        )
    }) {
        return true;
    }
    let base = segment
        .split(['.', ':'])
        .next()
        .unwrap_or(segment)
        .trim_end();
    base.eq_ignore_ascii_case("CON")
        || base.eq_ignore_ascii_case("PRN")
        || base.eq_ignore_ascii_case("AUX")
        || base.eq_ignore_ascii_case("NUL")
        || base.eq_ignore_ascii_case("CONIN$")
        || base.eq_ignore_ascii_case("CONOUT$")
        || base.get(..3).is_some_and(|prefix| {
            (prefix.eq_ignore_ascii_case("COM") || prefix.eq_ignore_ascii_case("LPT"))
                && matches!(
                    base.get(3..).unwrap_or_default(),
                    "1" | "2"
                        | "3"
                        | "4"
                        | "5"
                        | "6"
                        | "7"
                        | "8"
                        | "9"
                        | "\u{00B9}"
                        | "\u{00B2}"
                        | "\u{00B3}"
                )
        })
}

/// Returns true when `error` indicates `open` rejected a symbolic link via `O_NOFOLLOW`.
fn is_symlink_open_error(error: &IoError) -> bool {
    #[cfg(any(target_os = "linux", target_os = "android"))]
    {
        error.raw_os_error() == Some(UNIX_ERRNO_ELOOP)
    }
    #[cfg(not(any(target_os = "linux", target_os = "android")))]
    {
        let _ = error;
        false
    }
}

/// Returns true when `metadata` represents a symbolic link or Windows reparse point.
fn is_symlink_or_reparse_point(metadata: &Metadata) -> bool {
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

/// Reads an existing absolute regular non-symlink host OS file up to `max_bytes` for Core plugin import.
fn read_bounded_external_import_file(
    raw_source_path: &str,
    max_bytes: usize,
) -> Result<Vec<u8>, IpcError> {
    let path = validate_external_import_source_path(raw_source_path)?;

    let link_metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == ErrorKind::NotFound => {
            return Err(IpcError::SystemFsNotFound)
        }
        Err(_) => return Err(IpcError::SystemFsOperationFailed),
    };
    if is_symlink_or_reparse_point(&link_metadata) || !link_metadata.file_type().is_file() {
        return Err(IpcError::SystemFsInvalidPath);
    }
    let pre_open_len = usize::try_from(link_metadata.len()).unwrap_or(usize::MAX);
    if pre_open_len > max_bytes {
        return Err(IpcError::Core(CoreError::BinaryFileTooLarge {
            length: pre_open_len,
            max_length: max_bytes,
        }));
    }

    let mut open_options = OpenOptions::new();
    open_options.read(true);
    #[cfg(unix)]
    if UNIX_OPEN_NOFOLLOW_NONBLOCK != 0 {
        open_options.custom_flags(UNIX_OPEN_NOFOLLOW_NONBLOCK);
    }
    #[cfg(windows)]
    open_options.custom_flags(WINDOWS_FILE_FLAG_OPEN_REPARSE_POINT);

    let file = match open_options.open(path) {
        Ok(handle) => handle,
        Err(error) if error.kind() == ErrorKind::NotFound => {
            return Err(IpcError::SystemFsNotFound)
        }
        Err(error) if is_symlink_open_error(&error) => return Err(IpcError::SystemFsInvalidPath),
        Err(_) => return Err(IpcError::SystemFsOperationFailed),
    };
    let open_metadata = file
        .metadata()
        .map_err(|_| IpcError::SystemFsOperationFailed)?;
    if is_symlink_or_reparse_point(&open_metadata) || !open_metadata.is_file() {
        return Err(IpcError::SystemFsInvalidPath);
    }
    #[cfg(unix)]
    if link_metadata.dev() != open_metadata.dev() || link_metadata.ino() != open_metadata.ino() {
        return Err(IpcError::SystemFsInvalidPath);
    }
    let open_len = usize::try_from(open_metadata.len()).unwrap_or(usize::MAX);
    if open_len > max_bytes {
        return Err(IpcError::Core(CoreError::BinaryFileTooLarge {
            length: open_len,
            max_length: max_bytes,
        }));
    }

    let mut buffer = Vec::with_capacity(open_len);
    let read_limit = u64::try_from(max_bytes)
        .unwrap_or(u64::MAX)
        .saturating_add(1);
    file.take(read_limit)
        .read_to_end(&mut buffer)
        .map_err(|_| IpcError::SystemFsOperationFailed)?;
    if buffer.len() > max_bytes {
        return Err(IpcError::Core(CoreError::BinaryFileTooLarge {
            length: buffer.len(),
            max_length: max_bytes,
        }));
    }
    Ok(buffer)
}

/// Validates a raw host OS file path for Core plugin import against length, control/`BiDi`,
/// parent traversal, Windows UNC/device/verbatim prefixes, NTFS ADS, and reserved DOS device names.
fn validate_external_import_source_path(raw: &str) -> Result<&Path, IpcError> {
    if raw.is_empty()
        || raw.len() > MAX_EXTERNAL_IMPORT_PATH_BYTES
        || raw.contains('\0')
        || raw.chars().any(is_forbidden_control_or_bidi)
    {
        return Err(IpcError::SystemFsInvalidPath);
    }
    #[cfg(windows)]
    if raw.starts_with(r"\\?\") && raw.contains('/') {
        return Err(IpcError::SystemFsInvalidPath);
    }
    let path = Path::new(raw);
    if !path.is_absolute() {
        return Err(IpcError::SystemFsInvalidPath);
    }
    for component in path.components() {
        match component {
            Component::ParentDir => return Err(IpcError::SystemFsInvalidPath),
            #[cfg(windows)]
            Component::Prefix(prefix)
                if !matches!(prefix.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_)) =>
            {
                return Err(IpcError::SystemFsInvalidPath);
            }
            #[cfg(windows)]
            Component::Normal(segment) => {
                let Some(segment_text) = segment.to_str() else {
                    return Err(IpcError::SystemFsInvalidPath);
                };
                if is_forbidden_windows_import_segment(segment_text) {
                    return Err(IpcError::SystemFsInvalidPath);
                }
            }
            _ => {}
        }
    }
    Ok(path)
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    use super::*;

    static TEMP_DIR_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    fn unique_temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let sequence = TEMP_DIR_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        std::env::temp_dir().join(format!(
            "stratomicon-import-test-{label}-{}-{nanos}-{sequence}",
            std::process::id()
        ))
    }

    #[test]
    fn read_bounded_external_import_file_validates_bounds_paths_and_regular_files() {
        #[cfg(windows)]
        let (nul_path, traversal_path, bidi_path, newline_path, overly_long_path) = (
            "C:\\temp\\bad\0path.png",
            r"C:\temp\..\Windows\win.ini",
            "C:\\temp\\bad\u{202E}name.png",
            "C:\\temp\\bad\nname.png",
            format!(r"C:\{}", "a".repeat(MAX_EXTERNAL_IMPORT_PATH_BYTES + 8)),
        );
        #[cfg(not(windows))]
        let (nul_path, traversal_path, bidi_path, newline_path, overly_long_path) = (
            "/bad\0path.png",
            "/tmp/../etc/passwd",
            "/tmp/bad\u{202E}name.png",
            "/tmp/bad\nname.png",
            format!("/{}", "a".repeat(MAX_EXTERNAL_IMPORT_PATH_BYTES + 8)),
        );

        for invalid in [
            "",
            "relative/photo.png",
            nul_path,
            traversal_path,
            bidi_path,
            newline_path,
            overly_long_path.as_str(),
        ] {
            assert!(
                matches!(
                    read_bounded_external_import_file(invalid, 128),
                    Err(IpcError::SystemFsInvalidPath)
                ),
                "expected SystemFsInvalidPath for `{invalid:?}`"
            );
        }

        #[cfg(windows)]
        for windows_invalid in [
            r"\\server\share\photo.png",
            r"\\?\UNC\server\share\photo.png",
            r"\\.\pipe\test",
            r"C:\temp\CON.png",
            r"C:\temp\NUL .txt",
            r"C:\temp\COM1.jpg",
        ] {
            assert!(
                matches!(
                    read_bounded_external_import_file(windows_invalid, 128),
                    Err(IpcError::SystemFsInvalidPath)
                ),
                "expected Windows SystemFsInvalidPath for `{windows_invalid:?}`"
            );
        }

        let temp_dir = unique_temp_dir("bounds");
        fs::create_dir_all(&temp_dir).expect("create temp dir");

        let missing = temp_dir.join("missing.png");
        assert!(matches!(
            read_bounded_external_import_file(missing.to_str().expect("utf8"), 128),
            Err(IpcError::SystemFsNotFound)
        ));
        assert!(matches!(
            read_bounded_external_import_file(temp_dir.to_str().expect("utf8"), 128),
            Err(IpcError::SystemFsInvalidPath)
        ));

        let valid_file = temp_dir.join("sample.png");
        fs::write(&valid_file, b"\x89PNG\r\n\x1a\n").expect("write sample");
        // Whitespace-padded path must NOT be silently trimmed to resolve `sample.png`.
        let padded_path = format!(" {} ", valid_file.to_str().expect("utf8"));
        assert!(matches!(
            read_bounded_external_import_file(&padded_path, 128),
            Err(IpcError::SystemFsInvalidPath)
        ));
        let bytes = read_bounded_external_import_file(valid_file.to_str().expect("utf8"), 128)
            .expect("read sample");
        assert_eq!(bytes, b"\x89PNG\r\n\x1a\n");

        let oversized = read_bounded_external_import_file(valid_file.to_str().expect("utf8"), 4);
        assert!(matches!(
            oversized,
            Err(IpcError::Core(CoreError::BinaryFileTooLarge { .. }))
        ));

        let _ = fs::remove_dir_all(&temp_dir);
    }

    #[cfg(unix)]
    #[test]
    fn read_bounded_external_import_file_must_not_hang_on_fifo_toctou_swap() {
        use std::process::Command;
        use std::sync::atomic::AtomicBool;
        use std::sync::{mpsc, Arc};
        use std::thread;
        use std::time::Duration;

        let temp_dir = unique_temp_dir("fifo-toctou");
        fs::create_dir_all(&temp_dir).expect("create temp dir");
        let target = temp_dir.join("import.png");
        let regular = temp_dir.join("regular.png");
        let fifo = temp_dir.join("pipe.png");
        fs::write(&regular, b"\x89PNG\r\n\x1a\n").expect("write regular");
        assert!(
            Command::new("mkfifo")
                .arg(&fifo)
                .status()
                .expect("mkfifo")
                .success(),
            "mkfifo must succeed"
        );
        fs::hard_link(&regular, &target).expect("seed target");

        let stop = Arc::new(AtomicBool::new(false));
        let stop_swap = Arc::clone(&stop);
        let target_swap = target.clone();
        let regular_swap = regular.clone();
        let fifo_swap = fifo.clone();
        let swapper = thread::spawn(move || {
            let mut use_fifo = true;
            while !stop_swap.load(Ordering::Relaxed) {
                let swap_path = target_swap.with_extension("swap");
                let _ = fs::remove_file(&swap_path);
                let source = if use_fifo { &fifo_swap } else { &regular_swap };
                if fs::hard_link(source, &swap_path).is_ok() {
                    let _ = fs::rename(&swap_path, &target_swap);
                }
                use_fifo = !use_fifo;
            }
        });

        let (done_sender, done_receiver) = mpsc::channel();
        let target_read = target.clone();
        thread::spawn(move || {
            for _ in 0..2_000 {
                let _ = read_bounded_external_import_file(target_read.to_str().expect("utf8"), 128);
            }
            let _ = done_sender.send(());
        });

        let finished = done_receiver.recv_timeout(Duration::from_secs(2)).is_ok();
        stop.store(true, Ordering::Relaxed);
        let _ = swapper.join();
        let _ = fs::remove_dir_all(&temp_dir);
        assert!(
            finished,
            "read_bounded_external_import_file hung indefinitely on FIFO swap"
        );
    }

    #[test]
    fn windows_import_segment_validator_rejects_traversal_ads_and_reserved_devices() {
        for valid in [
            "photo.png",
            ".hidden.png",
            "Quarterly Report.pdf",
            "conduit.png",
        ] {
            assert!(
                !is_forbidden_windows_import_segment(valid),
                "valid Windows filename `{valid}` must be accepted"
            );
        }
        for forbidden in [
            ".",
            "..",
            "CON",
            "con.png",
            "CON:ads.png",
            "NUL:stream",
            "COM1:x",
            "LPT9.txt",
            "CONIN$",
            "CONOUT$",
            "conin$.png",
            "photo.png:Zone.Identifier",
            "trailing.",
            "trailing ",
            "bad/slash.png",
            "bad\\slash.png",
            "wild*card.png",
        ] {
            assert!(
                is_forbidden_windows_import_segment(forbidden),
                "forbidden Windows segment `{forbidden}` must be rejected"
            );
        }
    }

    #[test]
    fn windows_import_segment_validator_rejects_superscript_dos_devices() {
        for forbidden in [
            "COM\u{00B9}",
            "com\u{00B2}.png",
            "COM\u{00B3} .jpg",
            "LPT\u{00B9}",
            "lpt\u{00B2}.webp",
            "LPT\u{00B3} .png",
        ] {
            assert!(
                is_forbidden_windows_import_segment(forbidden),
                "Windows superscript DOS device segment `{forbidden}` must be rejected"
            );
        }

        #[cfg(windows)]
        for bypass in ["C:\\temp\\COM\u{00B9}.png", "C:\\temp\\LPT\u{00B2}.jpg"] {
            assert!(
                matches!(
                    validate_external_import_source_path(bypass),
                    Err(IpcError::SystemFsInvalidPath)
                ),
                "expected SystemFsInvalidPath for Windows superscript DOS device `{bypass}`"
            );
        }
    }

    #[cfg(windows)]
    #[test]
    fn validate_external_import_source_path_rejects_verbatim_devices_traversal_and_ads() {
        for bypass in [
            r"\\?\pipe\test",
            r"\\?\GLOBALROOT\Device\Mup\server\share\photo.png",
            r"\\?\Volume{01234567-89ab-cdef-0123-456789abcdef}\photo.png",
            r"\\?\C:\temp\..\Windows\win.ini",
            r"C:\temp\CON:ads.png",
            r"C:\temp\NUL:stream",
            r"C:\temp\COM1:x",
            r"C:\temp\CONIN$",
            r"C:\temp\CONOUT$",
            r"C:\temp\photo.png:Zone.Identifier",
        ] {
            assert!(
                matches!(
                    validate_external_import_source_path(bypass),
                    Err(IpcError::SystemFsInvalidPath)
                ),
                "expected SystemFsInvalidPath for Windows bypass `{bypass}`"
            );
        }
    }
}
