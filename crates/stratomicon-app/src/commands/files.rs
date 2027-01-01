// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Vault file routing, file handler preferences, raw-text, binary, and sync-rule IPC commands.

use std::fs::{self, File, OpenOptions};
use std::io::ErrorKind;
#[cfg(unix)]
use std::os::unix::fs::MetadataExt;
#[cfg(windows)]
use std::path::Prefix;
use std::path::{Component, Path, PathBuf};

use stratomicon_core::{
    CoreError, PluginPermission, VaultContainmentCheck, MAX_VAULT_STREAM_IMPORT_BYTES,
};
use stratomicon_library::is_forbidden_control_or_bidi;
use stratomicon_protocol::{CoreBridgeError, VaultFileEntryDto};
use tauri::ipc::Response;
use tauri::State;

use crate::commands;
use crate::dto::{VaultFileFilterDto, VaultFileTagFilterDto};
use crate::fs_open_flags::{
    apply_nofollow_nonblock_open_flags, is_symlink_open_error, is_symlink_or_reparse_point,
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
) -> Result<Response, IpcError> {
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
) -> Result<Response, IpcError> {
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
) -> Result<Response, IpcError> {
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
) -> Result<Response, IpcError> {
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
) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "sync",
        "Handled get_sync_rules_for IPC request.",
        move |app_state| app_state.core().get_sync_rules_for(&relative_path),
    )
    .await
}

/// Handles the `batch_update_vault_file_tags` IPC command.
#[tauri::command]
pub(crate) async fn batch_update_vault_file_tags(
    relative_paths: Vec<String>,
    add_tags: Vec<String>,
    remove_tags: Vec<String>,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "vault",
        "Handled batch_update_vault_file_tags IPC request.",
        move |app_state| {
            app_state
                .core()
                .batch_update_vault_file_tags(&relative_paths, &add_tags, &remove_tags)
        },
    )
    .await
}

/// Handles the `get_vault_file_tags` IPC command.
#[tauri::command]
pub(crate) async fn get_vault_file_tags(
    relative_path: String,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "vault",
        "Handled get_vault_file_tags IPC request.",
        move |app_state| app_state.core().get_vault_file_tags(&relative_path),
    )
    .await
}

/// Handles the `list_vault_file_tags` IPC command.
#[tauri::command]
pub(crate) async fn list_vault_file_tags(
    filter: Option<VaultFileTagFilterDto>,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    let resolved = filter.unwrap_or_default();
    commands::run_blocking_ipc(
        state.inner(),
        "vault",
        "Handled list_vault_file_tags IPC request.",
        move |app_state| app_state.core().list_vault_file_tags(&resolved),
    )
    .await
}

/// Handles the `set_vault_file_tags` IPC command.
#[tauri::command]
pub(crate) async fn set_vault_file_tags(
    relative_path: String,
    tags: Vec<String>,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "vault",
        "Handled set_vault_file_tags IPC request.",
        move |app_state| app_state.core().set_vault_file_tags(&relative_path, &tags),
    )
    .await
}

/// Handles the `plugin_batch_update_vault_file_tags` IPC command.
#[tauri::command]
pub(crate) async fn plugin_batch_update_vault_file_tags(
    plugin_id: String,
    relative_paths: Vec<String>,
    add_tags: Vec<String>,
    remove_tags: Vec<String>,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "plugin",
        "Handled plugin_batch_update_vault_file_tags IPC request.",
        move |app_state| {
            app_state.core().plugin_batch_update_vault_file_tags(
                &plugin_id,
                &relative_paths,
                &add_tags,
                &remove_tags,
            )
        },
    )
    .await
}

/// Handles the `plugin_get_vault_file_tags` IPC command.
#[tauri::command]
pub(crate) async fn plugin_get_vault_file_tags(
    plugin_id: String,
    relative_path: String,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "plugin",
        "Handled plugin_get_vault_file_tags IPC request.",
        move |app_state| {
            app_state
                .core()
                .plugin_get_vault_file_tags(&plugin_id, &relative_path)
        },
    )
    .await
}

/// Handles the `plugin_list_vault_file_tags` IPC command.
#[tauri::command]
pub(crate) async fn plugin_list_vault_file_tags(
    plugin_id: String,
    filter: Option<VaultFileTagFilterDto>,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    let resolved = filter.unwrap_or_default();
    commands::run_blocking_ipc(
        state.inner(),
        "plugin",
        "Handled plugin_list_vault_file_tags IPC request.",
        move |app_state| {
            app_state
                .core()
                .plugin_list_vault_file_tags(&plugin_id, &resolved)
        },
    )
    .await
}

/// Handles the `plugin_set_vault_file_tags` IPC command.
#[tauri::command]
pub(crate) async fn plugin_set_vault_file_tags(
    plugin_id: String,
    relative_path: String,
    tags: Vec<String>,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "plugin",
        "Handled plugin_set_vault_file_tags IPC request.",
        move |app_state| {
            app_state
                .core()
                .plugin_set_vault_file_tags(&plugin_id, &relative_path, &tags)
        },
    )
    .await
}

/// Handles the `list_file_handlers` IPC command.
#[tauri::command]
pub(crate) async fn list_file_handlers(state: State<'_, AppState>) -> Result<Response, IpcError> {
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
pub(crate) async fn list_link_handlers(state: State<'_, AppState>) -> Result<Response, IpcError> {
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
pub(crate) async fn list_vault_files(state: State<'_, AppState>) -> Result<Response, IpcError> {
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
) -> Result<Response, IpcError> {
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
) -> Result<Response, IpcError> {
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
) -> Result<Response, IpcError> {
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
) -> Result<Response, IpcError> {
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
) -> Result<Response, IpcError> {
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
) -> Result<Response, IpcError> {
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
) -> Result<Response, IpcError> {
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
) -> Result<Response, IpcError> {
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
) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "vault",
        "Handled plugin_import_vault_file IPC request.",
        move |app_state| {
            import_vault_file_for_core_plugin(
                &app_state,
                &plugin_id,
                &source_path,
                &target_relative_path,
            )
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
) -> Result<Response, IpcError> {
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

/// Handles the `plugin_probe_vault_media` IPC command enforcing plugin `file:read` permission.
#[tauri::command]
pub(crate) async fn plugin_probe_vault_media(
    plugin_id: String,
    relative_path: String,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "vault",
        "Handled plugin_probe_vault_media IPC request.",
        move |app_state| {
            app_state
                .core()
                .plugin_probe_vault_media(&plugin_id, &relative_path)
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
) -> Result<Response, IpcError> {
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
) -> Result<Response, IpcError> {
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

/// Handles the `probe_vault_media` IPC command inspecting bounded media/image container headers.
#[tauri::command]
pub(crate) async fn probe_vault_media(
    relative_path: String,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "vault",
        "Handled probe_vault_media IPC request.",
        move |app_state| app_state.core().probe_vault_media(&relative_path),
    )
    .await
}

/// Handles the `read_vault_file_base64` IPC command for plugin previews.
#[tauri::command]
pub(crate) async fn read_vault_file_base64(
    relative_path: String,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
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
) -> Result<Response, IpcError> {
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
) -> Result<Response, IpcError> {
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
) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "core",
        "Handled set_link_handler IPC request.",
        move |app_state| app_state.core().set_link_handler(&target, &handler),
    )
    .await
}

/// Validates, containment-checks, and streams a regular non-symlink host file into the active
/// vault on behalf of an active verified Core plugin without buffering the full payload in RAM.
fn import_vault_file_for_core_plugin(
    app_state: &AppState,
    plugin_id: &str,
    source_path: &str,
    target_relative_path: &str,
) -> Result<VaultFileEntryDto, IpcError> {
    let expected_epoch = app_state
        .core()
        .preflight_core_plugin_binary_import(plugin_id, target_relative_path)?;
    let validated_path = validate_external_import_source_path(source_path)?;

    let pre_open_unsafe_symlink = match app_state
        .core()
        .inspect_system_path_in_vault(validated_path)
    {
        Ok(VaultContainmentCheck::InternalOrExcluded) => {
            return Err(IpcError::Core(CoreError::PathExcluded));
        }
        Ok(VaultContainmentCheck::UnsafeVaultSymlink) => true,
        Ok(VaultContainmentCheck::OutsideVault | VaultContainmentCheck::VaultFile { .. }) => false,
        Err(CoreBridgeError::Core(CoreError::FileNotFound)) => {
            return Err(IpcError::SystemFsNotFound);
        }
        Err(error) => return Err(IpcError::from(error)),
    };

    let (mut source_file, canonical_source) =
        open_verified_external_import_file(validated_path, MAX_VAULT_STREAM_IMPORT_BYTES)?;

    match app_state
        .core()
        .inspect_system_path_in_vault(&canonical_source)
    {
        Ok(VaultContainmentCheck::InternalOrExcluded) => {
            return Err(IpcError::Core(CoreError::PathExcluded));
        }
        Ok(VaultContainmentCheck::UnsafeVaultSymlink) => {
            return Err(IpcError::SystemFsInvalidPath);
        }
        Ok(VaultContainmentCheck::VaultFile { .. }) => {
            if pre_open_unsafe_symlink {
                return Err(IpcError::SystemFsInvalidPath);
            }
            let core = app_state.core().lock_core()?;
            core.require_core_plugin_permission(plugin_id, PluginPermission::FileRead)?;
        }
        Ok(VaultContainmentCheck::OutsideVault) => {
            if pre_open_unsafe_symlink {
                return Err(IpcError::SystemFsInvalidPath);
            }
        }
        Err(CoreBridgeError::Core(CoreError::FileNotFound)) => {
            return Err(IpcError::SystemFsNotFound);
        }
        Err(error) => return Err(IpcError::from(error)),
    }

    app_state
        .core()
        .plugin_import_regular_file_for_epoch(
            expected_epoch,
            plugin_id,
            true,
            target_relative_path,
            &mut source_file,
            MAX_VAULT_STREAM_IMPORT_BYTES,
        )
        .map_err(IpcError::from)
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

/// Opens an existing absolute regular non-symlink host OS file up to `max_bytes` and verifies
/// its canonical path matches the opened descriptor for streaming Core plugin import.
fn open_verified_external_import_file(
    path: &Path,
    max_bytes: u64,
) -> Result<(File, PathBuf), IpcError> {
    let link_metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == ErrorKind::NotFound => {
            return Err(IpcError::SystemFsNotFound);
        }
        Err(_) => return Err(IpcError::SystemFsOperationFailed),
    };
    if is_symlink_or_reparse_point(&link_metadata) || !link_metadata.file_type().is_file() {
        return Err(IpcError::SystemFsInvalidPath);
    }
    if link_metadata.len() > max_bytes {
        return Err(IpcError::Core(CoreError::BinaryFileTooLarge {
            length: usize::try_from(link_metadata.len()).unwrap_or(usize::MAX),
            max_length: usize::try_from(max_bytes).unwrap_or(usize::MAX),
        }));
    }

    let mut open_options = OpenOptions::new();
    open_options.read(true);
    apply_nofollow_nonblock_open_flags(&mut open_options);

    let file = match open_options.open(path) {
        Ok(handle) => handle,
        Err(error) if error.kind() == ErrorKind::NotFound => {
            return Err(IpcError::SystemFsNotFound);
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
    if open_metadata.len() > max_bytes {
        return Err(IpcError::Core(CoreError::BinaryFileTooLarge {
            length: usize::try_from(open_metadata.len()).unwrap_or(usize::MAX),
            max_length: usize::try_from(max_bytes).unwrap_or(usize::MAX),
        }));
    }

    let canonical_source = match fs::canonicalize(path) {
        Ok(resolved) => resolved,
        Err(error) if error.kind() == ErrorKind::NotFound => {
            return Err(IpcError::SystemFsNotFound);
        }
        Err(_) => return Err(IpcError::SystemFsOperationFailed),
    };
    let canonical_metadata = match fs::symlink_metadata(&canonical_source) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == ErrorKind::NotFound => {
            return Err(IpcError::SystemFsNotFound);
        }
        Err(_) => return Err(IpcError::SystemFsOperationFailed),
    };
    if is_symlink_or_reparse_point(&canonical_metadata) || !canonical_metadata.file_type().is_file()
    {
        return Err(IpcError::SystemFsInvalidPath);
    }
    #[cfg(unix)]
    if canonical_metadata.dev() != open_metadata.dev()
        || canonical_metadata.ino() != open_metadata.ino()
    {
        return Err(IpcError::SystemFsInvalidPath);
    }

    Ok((file, canonical_source))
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
    use std::io::{Read, Seek, SeekFrom, Write};
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    use stratomicon_core::{
        RuntimeMode, SettingsBucket, SettingsScope, SettingsValue, SettingsWriteOptions,
        LOCAL_SETTINGS_FILE_NAME, MAX_VAULT_BINARY_BYTES, VAULT_SHARED_SETTINGS_FILE_NAME,
    };

    use super::*;

    static TEMP_DIR_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    fn core_plugins_dir() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("plugins")
            .join("core")
    }

    fn open_verified_raw_source(raw: &str, max_bytes: u64) -> Result<(File, PathBuf), IpcError> {
        let validated = validate_external_import_source_path(raw)?;
        open_verified_external_import_file(validated, max_bytes)
    }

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
    fn open_verified_external_import_file_validates_bounds_paths_and_regular_files() {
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
                    open_verified_raw_source(invalid, 128),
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
                    open_verified_raw_source(windows_invalid, 128),
                    Err(IpcError::SystemFsInvalidPath)
                ),
                "expected Windows SystemFsInvalidPath for `{windows_invalid:?}`"
            );
        }

        let temp_dir = unique_temp_dir("bounds");
        fs::create_dir_all(&temp_dir).expect("create temp dir");

        let missing = temp_dir.join("missing.png");
        assert!(matches!(
            open_verified_raw_source(missing.to_str().expect("utf8"), 128),
            Err(IpcError::SystemFsNotFound)
        ));
        assert!(matches!(
            open_verified_raw_source(temp_dir.to_str().expect("utf8"), 128),
            Err(IpcError::SystemFsInvalidPath)
        ));

        let valid_file = temp_dir.join("sample.png");
        fs::write(&valid_file, b"\x89PNG\r\n\x1a\n").expect("write sample");
        // Whitespace-padded path must NOT be silently trimmed to resolve `sample.png`.
        let padded_path = format!(" {} ", valid_file.to_str().expect("utf8"));
        assert!(matches!(
            open_verified_raw_source(&padded_path, 128),
            Err(IpcError::SystemFsInvalidPath)
        ));
        let (mut opened, canonical) =
            open_verified_raw_source(valid_file.to_str().expect("utf8"), 128).expect("open sample");
        let mut bytes = Vec::new();
        opened.read_to_end(&mut bytes).expect("read sample");
        assert_eq!(bytes, b"\x89PNG\r\n\x1a\n");
        assert_eq!(canonical, fs::canonicalize(&valid_file).expect("canonical"));

        let oversized = open_verified_raw_source(valid_file.to_str().expect("utf8"), 4);
        assert!(matches!(
            oversized,
            Err(IpcError::Core(CoreError::BinaryFileTooLarge { .. }))
        ));

        let _ = fs::remove_dir_all(&temp_dir);
    }

    #[cfg(unix)]
    #[test]
    fn open_verified_external_import_file_must_not_hang_on_fifo_toctou_swap() {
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
                let _ = open_verified_raw_source(target_read.to_str().expect("utf8"), 128);
            }
            let _ = done_sender.send(());
        });

        let finished = done_receiver.recv_timeout(Duration::from_secs(2)).is_ok();
        stop.store(true, Ordering::Relaxed);
        let _ = swapper.join();
        let _ = fs::remove_dir_all(&temp_dir);
        assert!(
            finished,
            "open_verified_external_import_file hung indefinitely on FIFO swap"
        );
    }

    #[test]
    fn plugin_import_rejects_internal_excluded_and_symlinked_excluded_sources() {
        let workspace = unique_temp_dir("excluded-import");
        let vault_dir = workspace.join("vault");
        let private_dir = vault_dir.join("Private");
        let outside_dir = workspace.join("outside");
        fs::create_dir_all(&private_dir).expect("create Private dir");
        fs::create_dir_all(&outside_dir).expect("create outside dir");

        let state = AppState::new(RuntimeMode::LocalVault);
        state
            .core()
            .configure_settings_path(&workspace.join(LOCAL_SETTINGS_FILE_NAME))
            .expect("configure settings");
        state
            .core()
            .configure_core_plugins_dir(&core_plugins_dir())
            .expect("load core plugins");
        state
            .core()
            .open_vault(vault_dir.to_str().expect("utf8"), false)
            .expect("open vault");
        {
            let mut core = state.core().lock_core().expect("lock core");
            let _ = core
                .settings_set(
                    &SettingsScope::global("core").expect("core scope"),
                    "excluded_paths",
                    SettingsValue::StringList(vec!["Private/".to_owned()]),
                    SettingsWriteOptions::new(SettingsBucket::VaultShared),
                )
                .expect("configure excluded_paths");
        }

        let internal_config = vault_dir
            .join(".stratomicon")
            .join(VAULT_SHARED_SETTINGS_FILE_NAME);
        assert!(
            internal_config.is_file(),
            "vault_shared settings.nom must exist on disk"
        );
        let excluded_file = private_dir.join("secret.mp4");
        fs::write(&excluded_file, b"classified-media").expect("write excluded file");
        let outside_file = outside_dir.join("normal.mp4");
        fs::write(&outside_file, b"public-media").expect("write outside file");

        assert!(
            matches!(
                import_vault_file_for_core_plugin(
                    &state,
                    "app-gallery",
                    internal_config.to_str().expect("utf8"),
                    "Imports/stolen-config.txt",
                ),
                Err(IpcError::Core(CoreError::PathExcluded))
            ),
            "importing <vault>/.stratomicon/settings.nom must fail with PathExcluded"
        );

        assert!(
            matches!(
                import_vault_file_for_core_plugin(
                    &state,
                    "app-gallery",
                    excluded_file.to_str().expect("utf8"),
                    "Imports/stolen-secret.mp4",
                ),
                Err(IpcError::Core(CoreError::PathExcluded))
            ),
            "importing excluded vault file must fail with PathExcluded"
        );

        #[cfg(unix)]
        {
            let external_symlink_parent = workspace.join("link-to-private");
            std::os::unix::fs::symlink(&private_dir, &external_symlink_parent)
                .expect("create external symlink to Private");
            let via_external_link = external_symlink_parent.join("secret.mp4");
            assert!(
                matches!(
                    import_vault_file_for_core_plugin(
                        &state,
                        "app-gallery",
                        via_external_link.to_str().expect("utf8"),
                        "Imports/via-ext-link.mp4",
                    ),
                    Err(IpcError::Core(CoreError::PathExcluded))
                ),
                "importing through an external symlinked parent targeting excluded files must fail with PathExcluded"
            );

            let in_vault_symlink_private = vault_dir.join("AliasPrivate");
            std::os::unix::fs::symlink(&private_dir, &in_vault_symlink_private)
                .expect("create in-vault symlink to Private");
            let via_vault_link = in_vault_symlink_private.join("secret.mp4");
            assert!(
                matches!(
                    import_vault_file_for_core_plugin(
                        &state,
                        "app-gallery",
                        via_vault_link.to_str().expect("utf8"),
                        "Imports/via-vault-link.mp4",
                    ),
                    Err(IpcError::Core(CoreError::PathExcluded))
                ),
                "importing through an in-vault symlinked parent targeting excluded files must fail with PathExcluded"
            );

            let in_vault_symlink_outside = vault_dir.join("AliasOutside");
            std::os::unix::fs::symlink(&outside_dir, &in_vault_symlink_outside)
                .expect("create in-vault symlink to outside");
            let via_outside_link = in_vault_symlink_outside.join("normal.mp4");
            assert!(
                matches!(
                    import_vault_file_for_core_plugin(
                        &state,
                        "app-gallery",
                        via_outside_link.to_str().expect("utf8"),
                        "Imports/via-outside-link.mp4",
                    ),
                    Err(IpcError::SystemFsInvalidPath)
                ),
                "importing through an unsafe in-vault symlink escaping vault must fail with SystemFsInvalidPath"
            );
        }

        let _ = state.close_vault();
        let _ = fs::remove_dir_all(&workspace);
    }

    #[test]
    fn plugin_import_streams_sparse_video_larger_than_32_mib() {
        let workspace = unique_temp_dir("large-video-import");
        let vault_dir = workspace.join("vault");
        let source_dir = workspace.join("external-media");
        fs::create_dir_all(&vault_dir).expect("create vault dir");
        fs::create_dir_all(&source_dir).expect("create source dir");

        let large_size: u64 = u64::try_from(MAX_VAULT_BINARY_BYTES).expect("fits") + 1024 * 1024;
        let source_video = source_dir.join("demo-4k.mp4");
        {
            let mut file = File::create(&source_video).expect("create sparse source video");
            file.set_len(large_size)
                .expect("set sparse length > 32 MiB");
            file.seek(SeekFrom::Start(0)).expect("seek head");
            file.write_all(b"\x00\x00\x00\x18ftypmp42HEAD")
                .expect("write head");
            file.seek(SeekFrom::Start(large_size - 9))
                .expect("seek tail");
            file.write_all(b"VIDEOTAIL").expect("write tail");
        }

        let state = AppState::new(RuntimeMode::LocalVault);
        state
            .core()
            .configure_settings_path(&workspace.join(LOCAL_SETTINGS_FILE_NAME))
            .expect("configure settings");
        state
            .core()
            .configure_core_plugins_dir(&core_plugins_dir())
            .expect("load core plugins");
        state
            .core()
            .open_vault(vault_dir.to_str().expect("utf8"), false)
            .expect("open vault");

        let imported = import_vault_file_for_core_plugin(
            &state,
            "app-gallery",
            source_video.to_str().expect("utf8"),
            "Videos/demo-4k.mp4",
        )
        .expect("streaming import of >32 MiB video must succeed");
        assert_eq!(imported.relative_path, "Videos/demo-4k.mp4");
        assert_eq!(imported.size_bytes, large_size);
        assert_eq!(imported.mime_type, "video/mp4");

        let dest_path = vault_dir.join("Videos").join("demo-4k.mp4");
        let mut dest_file = File::open(&dest_path).expect("open imported video");
        assert_eq!(dest_file.metadata().expect("dest meta").len(), large_size);
        let mut head = [0_u8; 16];
        dest_file.read_exact(&mut head).expect("read head");
        assert_eq!(&head, b"\x00\x00\x00\x18ftypmp42HEAD");
        dest_file
            .seek(SeekFrom::Start(large_size - 9))
            .expect("seek dest tail");
        let mut tail = [0_u8; 9];
        dest_file.read_exact(&mut tail).expect("read tail");
        assert_eq!(&tail, b"VIDEOTAIL");

        let _ = state.close_vault();
        let _ = fs::remove_dir_all(&workspace);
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
