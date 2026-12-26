// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Vault file routing, file handler preferences, raw-text, binary, and sync-rule IPC commands.

use std::fs::{self, File};
use std::io::{ErrorKind, Read};
#[cfg(unix)]
use std::os::unix::fs::MetadataExt;
#[cfg(windows)]
use std::path::Prefix;
use std::path::{Component, Path};

use stratomicon_core::{CoreError, ResolvedSyncRules, MAX_VAULT_BINARY_BYTES};
use stratomicon_library::is_forbidden_control_or_bidi;
use tauri::State;

use crate::commands;
use crate::dto::{
    FileHandlerPreferenceDto, IndexStatsDto, MovedVaultFileDto, OpenedVaultFileDto,
    RawTextFileDetailDto, VaultBinaryFileDto, VaultFileEntryDto, VaultFileFilterDto,
    VaultFilePageDto,
};
use crate::ipc::{AppState, IpcError};

/// Maximum permitted byte length for a host OS source path passed to `plugin_import_vault_file`.
const MAX_EXTERNAL_IMPORT_PATH_BYTES: usize = 4_096;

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
    if link_metadata.file_type().is_symlink() || !link_metadata.file_type().is_file() {
        return Err(IpcError::SystemFsInvalidPath);
    }
    let pre_open_len = usize::try_from(link_metadata.len()).unwrap_or(usize::MAX);
    if pre_open_len > max_bytes {
        return Err(IpcError::Core(CoreError::BinaryFileTooLarge {
            length: pre_open_len,
            max_length: max_bytes,
        }));
    }

    let file = match File::open(path) {
        Ok(handle) => handle,
        Err(error) if error.kind() == ErrorKind::NotFound => {
            return Err(IpcError::SystemFsNotFound)
        }
        Err(_) => return Err(IpcError::SystemFsOperationFailed),
    };
    let open_metadata = file
        .metadata()
        .map_err(|_| IpcError::SystemFsOperationFailed)?;
    if !open_metadata.is_file() {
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
/// parent traversal, Windows UNC/device prefixes, and reserved DOS device segments.
fn validate_external_import_source_path(raw: &str) -> Result<&Path, IpcError> {
    if raw.is_empty()
        || raw.len() > MAX_EXTERNAL_IMPORT_PATH_BYTES
        || raw.contains('\0')
        || raw.chars().any(is_forbidden_control_or_bidi)
    {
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
                if matches!(
                    prefix.kind(),
                    Prefix::UNC(_, _) | Prefix::VerbatimUNC(_, _) | Prefix::DeviceNS(_)
                ) =>
            {
                return Err(IpcError::SystemFsInvalidPath);
            }
            #[cfg(windows)]
            Component::Normal(segment) => {
                if let Some(segment_text) = segment.to_str() {
                    let base = segment_text
                        .split('.')
                        .next()
                        .unwrap_or(segment_text)
                        .trim_end();
                    if base.eq_ignore_ascii_case("CON")
                        || base.eq_ignore_ascii_case("PRN")
                        || base.eq_ignore_ascii_case("AUX")
                        || base.eq_ignore_ascii_case("NUL")
                        || base.as_bytes().split_last().is_some_and(|(&last, prefix)| {
                            prefix.len() == 3
                                && matches!(last, b'1'..=b'9')
                                && (prefix.eq_ignore_ascii_case(b"COM")
                                    || prefix.eq_ignore_ascii_case(b"LPT"))
                        })
                    {
                        return Err(IpcError::SystemFsInvalidPath);
                    }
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
}
