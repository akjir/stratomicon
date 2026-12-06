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
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn copy_vault_file(
    source_relative_path: &str,
    target_relative_path: &str,
    state: State<'_, AppState>,
) -> Result<VaultFileEntryDto, IpcError> {
    let response = state
        .core()
        .copy_vault_file(source_relative_path, target_relative_path)?;
    commands::log_debug("vault", "Handled copy_vault_file IPC request.");
    Ok(response)
}

/// Handles the `delete_vault_file` IPC command for both `.nom` and non-`.nom` files.
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn delete_vault_file(
    relative_path: &str,
    state: State<'_, AppState>,
) -> Result<IndexStatsDto, IpcError> {
    let response = state.core().delete_vault_file(relative_path)?;
    commands::log_debug("vault", "Handled delete_vault_file IPC request.");
    Ok(response)
}

/// Handles the `get_sync_rules_for` IPC command.
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn get_sync_rules_for(
    relative_path: &str,
    state: State<'_, AppState>,
) -> Result<ResolvedSyncRules, IpcError> {
    let response = state.core().get_sync_rules_for(relative_path)?;
    commands::log_debug("sync", "Handled get_sync_rules_for IPC request.");
    Ok(response)
}

/// Handles the `list_file_handlers` IPC command.
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn list_file_handlers(
    state: State<'_, AppState>,
) -> Result<Vec<FileHandlerPreferenceDto>, IpcError> {
    let response = state.core().list_file_handlers()?;
    commands::log_debug("core", "Handled list_file_handlers IPC request.");
    Ok(response)
}

/// Handles the `list_vault_files` IPC command.
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn list_vault_files(
    state: State<'_, AppState>,
) -> Result<Vec<VaultFileEntryDto>, IpcError> {
    let response = state.core().list_vault_files()?;
    commands::log_debug("vault", "Handled list_vault_files IPC request.");
    Ok(response)
}

/// Handles the `move_vault_file` IPC command for both `.nom` and non-`.nom` files.
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn move_vault_file(
    old_relative_path: &str,
    new_relative_path: &str,
    state: State<'_, AppState>,
) -> Result<MovedVaultFileDto, IpcError> {
    let response = state
        .core()
        .move_vault_file(old_relative_path, new_relative_path)?;
    commands::log_debug("vault", "Handled move_vault_file IPC request.");
    Ok(response)
}

/// Handles the `open_vault_file` IPC command applying four-way file classification.
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn open_vault_file(
    relative_path: &str,
    mime_type: Option<String>,
    state: State<'_, AppState>,
) -> Result<OpenedVaultFileDto, IpcError> {
    let response = state
        .core()
        .open_vault_file(relative_path, mime_type.as_deref())?;
    commands::log_debug("vault", "Handled open_vault_file IPC request.");
    Ok(response)
}

/// Handles the `plugin_copy_vault_file` IPC command enforcing plugin `file:write` permission.
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn plugin_copy_vault_file(
    plugin_id: &str,
    source_relative_path: &str,
    target_relative_path: &str,
    state: State<'_, AppState>,
) -> Result<VaultFileEntryDto, IpcError> {
    let response = state.core().plugin_copy_vault_file(
        plugin_id,
        source_relative_path,
        target_relative_path,
    )?;
    commands::log_debug("vault", "Handled plugin_copy_vault_file IPC request.");
    Ok(response)
}

/// Handles the `plugin_delete_vault_file` IPC command enforcing plugin `file:write` permission.
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn plugin_delete_vault_file(
    plugin_id: &str,
    relative_path: &str,
    state: State<'_, AppState>,
) -> Result<IndexStatsDto, IpcError> {
    let response = state
        .core()
        .plugin_delete_vault_file(plugin_id, relative_path)?;
    commands::log_debug("vault", "Handled plugin_delete_vault_file IPC request.");
    Ok(response)
}

/// Handles the `plugin_get_sync_rules_for` IPC command enforcing plugin `sync:rules` permission.
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn plugin_get_sync_rules_for(
    plugin_id: &str,
    relative_path: &str,
    state: State<'_, AppState>,
) -> Result<ResolvedSyncRules, IpcError> {
    let response = state
        .core()
        .plugin_get_sync_rules_for(plugin_id, relative_path)?;
    commands::log_debug("sync", "Handled plugin_get_sync_rules_for IPC request.");
    Ok(response)
}

/// Handles the `plugin_move_vault_file` IPC command enforcing plugin `file:write` permission.
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn plugin_move_vault_file(
    plugin_id: &str,
    old_relative_path: &str,
    new_relative_path: &str,
    state: State<'_, AppState>,
) -> Result<MovedVaultFileDto, IpcError> {
    let response =
        state
            .core()
            .plugin_move_vault_file(plugin_id, old_relative_path, new_relative_path)?;
    commands::log_debug("vault", "Handled plugin_move_vault_file IPC request.");
    Ok(response)
}

/// Handles the `plugin_read_vault_file_base64` IPC command enforcing plugin `file:read` permission.
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn plugin_read_vault_file_base64(
    plugin_id: &str,
    relative_path: &str,
    state: State<'_, AppState>,
) -> Result<VaultBinaryFileDto, IpcError> {
    let response = state
        .core()
        .plugin_read_vault_file_base64(plugin_id, relative_path)?;
    commands::log_debug(
        "vault",
        "Handled plugin_read_vault_file_base64 IPC request.",
    );
    Ok(response)
}

/// Handles the `plugin_save_raw_text_file` IPC command enforcing plugin `file:write` permission.
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn plugin_save_raw_text_file(
    plugin_id: &str,
    relative_path: &str,
    content: &str,
    state: State<'_, AppState>,
) -> Result<RawTextFileDetailDto, IpcError> {
    let response = state
        .core()
        .plugin_save_raw_text_file(plugin_id, relative_path, content)?;
    commands::log_debug("vault", "Handled plugin_save_raw_text_file IPC request.");
    Ok(response)
}

/// Handles the `read_vault_file_base64` IPC command for plugin previews.
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn read_vault_file_base64(
    relative_path: &str,
    state: State<'_, AppState>,
) -> Result<VaultBinaryFileDto, IpcError> {
    let response = state.core().read_vault_file_base64(relative_path)?;
    commands::log_debug("vault", "Handled read_vault_file_base64 IPC request.");
    Ok(response)
}

/// Handles the `save_raw_text_file` IPC command.
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn save_raw_text_file(
    relative_path: &str,
    content: &str,
    state: State<'_, AppState>,
) -> Result<RawTextFileDetailDto, IpcError> {
    let response = state.core().save_raw_text_file(relative_path, content)?;
    commands::log_debug("vault", "Handled save_raw_text_file IPC request.");
    Ok(response)
}

/// Handles the `set_file_handler` IPC command.
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn set_file_handler(
    extension: &str,
    handler: &str,
    state: State<'_, AppState>,
) -> Result<Vec<FileHandlerPreferenceDto>, IpcError> {
    let response = state.core().set_file_handler(extension, handler)?;
    commands::log_debug("core", "Handled set_file_handler IPC request.");
    Ok(response)
}
