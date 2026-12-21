// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Per-vault disposable workspace and plugin session state IPC commands.

use serde_json::Value as JsonValue;
use tauri::State;

use crate::commands;
use crate::dto::{
    WorkspaceStateBatchUpdateDto, WorkspaceStateEntryDto, WorkspaceStateMutationDto,
    WorkspaceStateSnapshotDto,
};
use crate::ipc::{AppState, IpcError};

/// Handles the `clear_workspace_state` IPC command.
#[tauri::command]
pub(crate) async fn clear_workspace_state(
    state: State<'_, AppState>,
) -> Result<WorkspaceStateMutationDto, IpcError> {
    let app_state = state.inner().clone();
    let response = tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .clear_workspace_state()
            .map_err(IpcError::from)
    })
    .await
    .map_err(|_| IpcError::StateUnavailable)??;
    commands::log_debug("core", "Handled clear_workspace_state IPC request.");
    Ok(response)
}

/// Handles the `get_workspace_state` IPC command.
#[tauri::command]
pub(crate) async fn get_workspace_state(
    state: State<'_, AppState>,
) -> Result<WorkspaceStateSnapshotDto, IpcError> {
    let app_state = state.inner().clone();
    let response = tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .get_workspace_state()
            .map_err(IpcError::from)
    })
    .await
    .map_err(|_| IpcError::StateUnavailable)??;
    commands::log_debug("core", "Handled get_workspace_state IPC request.");
    Ok(response)
}

/// Handles the `plugin_clear_workspace_state` IPC command.
#[tauri::command]
pub(crate) async fn plugin_clear_workspace_state(
    plugin_id: String,
    expected_vault_epoch: Option<u64>,
    state: State<'_, AppState>,
) -> Result<WorkspaceStateMutationDto, IpcError> {
    let app_state = state.inner().clone();
    let response = tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .plugin_clear_workspace_state(&plugin_id, expected_vault_epoch)
            .map_err(IpcError::from)
    })
    .await
    .map_err(|_| IpcError::StateUnavailable)??;
    commands::log_debug(
        "plugin",
        "Handled plugin_clear_workspace_state IPC request.",
    );
    Ok(response)
}

/// Handles the `plugin_get_workspace_state` IPC command.
#[tauri::command]
pub(crate) async fn plugin_get_workspace_state(
    plugin_id: String,
    state: State<'_, AppState>,
) -> Result<Option<WorkspaceStateEntryDto>, IpcError> {
    let app_state = state.inner().clone();
    let response = tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .plugin_get_workspace_state(&plugin_id)
            .map_err(IpcError::from)
    })
    .await
    .map_err(|_| IpcError::StateUnavailable)??;
    commands::log_debug("plugin", "Handled plugin_get_workspace_state IPC request.");
    Ok(response)
}

/// Handles the `plugin_save_workspace_state` IPC command.
#[tauri::command]
pub(crate) async fn plugin_save_workspace_state(
    plugin_id: String,
    version: u32,
    data: JsonValue,
    expected_vault_epoch: Option<u64>,
    state: State<'_, AppState>,
) -> Result<WorkspaceStateMutationDto, IpcError> {
    let app_state = state.inner().clone();
    let response = tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .plugin_save_workspace_state(&plugin_id, version, data, expected_vault_epoch)
            .map_err(IpcError::from)
    })
    .await
    .map_err(|_| IpcError::StateUnavailable)??;
    commands::log_debug("plugin", "Handled plugin_save_workspace_state IPC request.");
    Ok(response)
}

/// Handles the `save_shell_workspace_state` IPC command.
#[tauri::command]
pub(crate) async fn save_shell_workspace_state(
    version: u32,
    data: JsonValue,
    expected_vault_epoch: Option<u64>,
    state: State<'_, AppState>,
) -> Result<WorkspaceStateMutationDto, IpcError> {
    let app_state = state.inner().clone();
    let response = tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .save_shell_workspace_state(version, data, expected_vault_epoch)
            .map_err(IpcError::from)
    })
    .await
    .map_err(|_| IpcError::StateUnavailable)??;
    commands::log_debug("core", "Handled save_shell_workspace_state IPC request.");
    Ok(response)
}

/// Handles the `save_workspace_state_batch` IPC command.
#[tauri::command]
pub(crate) async fn save_workspace_state_batch(
    update: WorkspaceStateBatchUpdateDto,
    state: State<'_, AppState>,
) -> Result<WorkspaceStateMutationDto, IpcError> {
    let app_state = state.inner().clone();
    let response = tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .save_workspace_state_batch(update)
            .map_err(IpcError::from)
    })
    .await
    .map_err(|_| IpcError::StateUnavailable)??;
    commands::log_debug("core", "Handled save_workspace_state_batch IPC request.");
    Ok(response)
}
