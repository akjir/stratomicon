// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Vault file routing, file handler preferences, raw-text, binary, and sync-rule IPC commands.

use stratomicon_core::ResolvedSyncRules;
use tauri::State;

use crate::commands;
use crate::dto::{
    FileHandlerPreferenceDto, IndexStatsDto, MovedVaultFileDto, OpenedVaultFileDto,
    RawTextFileDetailDto, VaultBinaryFileDto, VaultFileEntryDto,
};
use crate::ipc::{AppState, IpcError};

/// Handles the `copy_vault_file` IPC command for both `.nom` and non-`.nom` files.
#[tauri::command]
pub(crate) async fn copy_vault_file(
    source_relative_path: String,
    target_relative_path: String,
    state: State<'_, AppState>,
) -> Result<VaultFileEntryDto, IpcError> {
    let app_state = state.inner().clone();
    let response = tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .copy_vault_file(&source_relative_path, &target_relative_path)
            .map_err(IpcError::from)
    })
    .await
    .map_err(|_| IpcError::StateUnavailable)??;
    commands::log_debug("vault", "Handled copy_vault_file IPC request.");
    Ok(response)
}

/// Handles the `delete_vault_file` IPC command for both `.nom` and non-`.nom` files.
#[tauri::command]
pub(crate) async fn delete_vault_file(
    relative_path: String,
    state: State<'_, AppState>,
) -> Result<IndexStatsDto, IpcError> {
    let app_state = state.inner().clone();
    let response = tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .delete_vault_file(&relative_path)
            .map_err(IpcError::from)
    })
    .await
    .map_err(|_| IpcError::StateUnavailable)??;
    commands::log_debug("vault", "Handled delete_vault_file IPC request.");
    Ok(response)
}

/// Handles the `get_sync_rules_for` IPC command.
#[tauri::command]
pub(crate) async fn get_sync_rules_for(
    relative_path: String,
    state: State<'_, AppState>,
) -> Result<ResolvedSyncRules, IpcError> {
    let app_state = state.inner().clone();
    let response = tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .get_sync_rules_for(&relative_path)
            .map_err(IpcError::from)
    })
    .await
    .map_err(|_| IpcError::StateUnavailable)??;
    commands::log_debug("sync", "Handled get_sync_rules_for IPC request.");
    Ok(response)
}

/// Handles the `list_file_handlers` IPC command.
#[tauri::command]
pub(crate) async fn list_file_handlers(
    state: State<'_, AppState>,
) -> Result<Vec<FileHandlerPreferenceDto>, IpcError> {
    let app_state = state.inner().clone();
    let response = tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .list_file_handlers()
            .map_err(IpcError::from)
    })
    .await
    .map_err(|_| IpcError::StateUnavailable)??;
    commands::log_debug("core", "Handled list_file_handlers IPC request.");
    Ok(response)
}

/// Handles the `list_vault_files` IPC command.
#[tauri::command]
pub(crate) async fn list_vault_files(
    state: State<'_, AppState>,
) -> Result<Vec<VaultFileEntryDto>, IpcError> {
    let app_state = state.inner().clone();
    let response = tauri::async_runtime::spawn_blocking(move || {
        app_state.core().list_vault_files().map_err(IpcError::from)
    })
    .await
    .map_err(|_| IpcError::StateUnavailable)??;
    commands::log_debug("vault", "Handled list_vault_files IPC request.");
    Ok(response)
}

/// Handles the `move_vault_file` IPC command for both `.nom` and non-`.nom` files.
#[tauri::command]
pub(crate) async fn move_vault_file(
    old_relative_path: String,
    new_relative_path: String,
    state: State<'_, AppState>,
) -> Result<MovedVaultFileDto, IpcError> {
    let app_state = state.inner().clone();
    let response = tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .move_vault_file(&old_relative_path, &new_relative_path)
            .map_err(IpcError::from)
    })
    .await
    .map_err(|_| IpcError::StateUnavailable)??;
    commands::log_debug("vault", "Handled move_vault_file IPC request.");
    Ok(response)
}

/// Handles the `open_vault_file` IPC command applying four-way file classification.
#[tauri::command]
pub(crate) async fn open_vault_file(
    relative_path: String,
    mime_type: Option<String>,
    state: State<'_, AppState>,
) -> Result<OpenedVaultFileDto, IpcError> {
    let app_state = state.inner().clone();
    let response = tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .open_vault_file(&relative_path, mime_type.as_deref())
            .map_err(IpcError::from)
    })
    .await
    .map_err(|_| IpcError::StateUnavailable)??;
    commands::log_debug("vault", "Handled open_vault_file IPC request.");
    Ok(response)
}

/// Handles the `plugin_copy_vault_file` IPC command enforcing plugin `file:write` permission.
#[tauri::command]
pub(crate) async fn plugin_copy_vault_file(
    plugin_id: String,
    source_relative_path: String,
    target_relative_path: String,
    state: State<'_, AppState>,
) -> Result<VaultFileEntryDto, IpcError> {
    let app_state = state.inner().clone();
    let response = tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .plugin_copy_vault_file(&plugin_id, &source_relative_path, &target_relative_path)
            .map_err(IpcError::from)
    })
    .await
    .map_err(|_| IpcError::StateUnavailable)??;
    commands::log_debug("vault", "Handled plugin_copy_vault_file IPC request.");
    Ok(response)
}

/// Handles the `plugin_delete_vault_file` IPC command enforcing plugin `file:write` permission.
#[tauri::command]
pub(crate) async fn plugin_delete_vault_file(
    plugin_id: String,
    relative_path: String,
    state: State<'_, AppState>,
) -> Result<IndexStatsDto, IpcError> {
    let app_state = state.inner().clone();
    let response = tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .plugin_delete_vault_file(&plugin_id, &relative_path)
            .map_err(IpcError::from)
    })
    .await
    .map_err(|_| IpcError::StateUnavailable)??;
    commands::log_debug("vault", "Handled plugin_delete_vault_file IPC request.");
    Ok(response)
}

/// Handles the `plugin_get_sync_rules_for` IPC command enforcing plugin `sync:rules` permission.
#[tauri::command]
pub(crate) async fn plugin_get_sync_rules_for(
    plugin_id: String,
    relative_path: String,
    state: State<'_, AppState>,
) -> Result<ResolvedSyncRules, IpcError> {
    let app_state = state.inner().clone();
    let response = tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .plugin_get_sync_rules_for(&plugin_id, &relative_path)
            .map_err(IpcError::from)
    })
    .await
    .map_err(|_| IpcError::StateUnavailable)??;
    commands::log_debug("sync", "Handled plugin_get_sync_rules_for IPC request.");
    Ok(response)
}

/// Handles the `plugin_move_vault_file` IPC command enforcing plugin `file:write` permission.
#[tauri::command]
pub(crate) async fn plugin_move_vault_file(
    plugin_id: String,
    old_relative_path: String,
    new_relative_path: String,
    state: State<'_, AppState>,
) -> Result<MovedVaultFileDto, IpcError> {
    let app_state = state.inner().clone();
    let response = tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .plugin_move_vault_file(&plugin_id, &old_relative_path, &new_relative_path)
            .map_err(IpcError::from)
    })
    .await
    .map_err(|_| IpcError::StateUnavailable)??;
    commands::log_debug("vault", "Handled plugin_move_vault_file IPC request.");
    Ok(response)
}

/// Handles the `plugin_read_vault_file_base64` IPC command enforcing plugin `file:read` permission.
#[tauri::command]
pub(crate) async fn plugin_read_vault_file_base64(
    plugin_id: String,
    relative_path: String,
    state: State<'_, AppState>,
) -> Result<VaultBinaryFileDto, IpcError> {
    let app_state = state.inner().clone();
    let response = tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .plugin_read_vault_file_base64(&plugin_id, &relative_path)
            .map_err(IpcError::from)
    })
    .await
    .map_err(|_| IpcError::StateUnavailable)??;
    commands::log_debug(
        "vault",
        "Handled plugin_read_vault_file_base64 IPC request.",
    );
    Ok(response)
}

/// Handles the `plugin_save_raw_text_file` IPC command enforcing plugin `file:write` permission.
#[tauri::command]
pub(crate) async fn plugin_save_raw_text_file(
    plugin_id: String,
    relative_path: String,
    content: String,
    state: State<'_, AppState>,
) -> Result<RawTextFileDetailDto, IpcError> {
    let app_state = state.inner().clone();
    let response = tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .plugin_save_raw_text_file(&plugin_id, &relative_path, &content)
            .map_err(IpcError::from)
    })
    .await
    .map_err(|_| IpcError::StateUnavailable)??;
    commands::log_debug("vault", "Handled plugin_save_raw_text_file IPC request.");
    Ok(response)
}

/// Handles the `read_vault_file_base64` IPC command for plugin previews.
#[tauri::command]
pub(crate) async fn read_vault_file_base64(
    relative_path: String,
    state: State<'_, AppState>,
) -> Result<VaultBinaryFileDto, IpcError> {
    let app_state = state.inner().clone();
    let response = tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .read_vault_file_base64(&relative_path)
            .map_err(IpcError::from)
    })
    .await
    .map_err(|_| IpcError::StateUnavailable)??;
    commands::log_debug("vault", "Handled read_vault_file_base64 IPC request.");
    Ok(response)
}

/// Handles the `save_raw_text_file` IPC command.
#[tauri::command]
pub(crate) async fn save_raw_text_file(
    relative_path: String,
    content: String,
    state: State<'_, AppState>,
) -> Result<RawTextFileDetailDto, IpcError> {
    let app_state = state.inner().clone();
    let response = tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .save_raw_text_file(&relative_path, &content)
            .map_err(IpcError::from)
    })
    .await
    .map_err(|_| IpcError::StateUnavailable)??;
    commands::log_debug("vault", "Handled save_raw_text_file IPC request.");
    Ok(response)
}

/// Handles the `set_file_handler` IPC command.
#[tauri::command]
pub(crate) async fn set_file_handler(
    extension: String,
    handler: String,
    state: State<'_, AppState>,
) -> Result<Vec<FileHandlerPreferenceDto>, IpcError> {
    let app_state = state.inner().clone();
    let response = tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .set_file_handler(&extension, &handler)
            .map_err(IpcError::from)
    })
    .await
    .map_err(|_| IpcError::StateUnavailable)??;
    commands::log_debug("core", "Handled set_file_handler IPC request.");
    Ok(response)
}
