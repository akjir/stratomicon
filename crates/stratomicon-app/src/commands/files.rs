// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Vault file routing, file handler preferences, raw-text, binary, and sync-rule IPC commands.

use stratomicon_core::ResolvedSyncRules;
use tauri::State;

use crate::commands;
use crate::dto::{
    FileHandlerPreferenceDto, IndexStatsDto, MovedVaultFileDto, OpenedVaultFileDto,
    RawTextFileDetailDto, VaultBinaryFileDto, VaultFileEntryDto, VaultFileFilterDto,
    VaultFilePageDto,
};
use crate::ipc::{AppState, IpcError};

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
