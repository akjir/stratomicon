// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Plugin lifecycle, trust policy, WASM approval, and command invocation IPC commands.

use serde_json::Value as JsonValue;
use tauri::State;

use crate::commands;
use crate::dto::PluginDescriptorDto;
use crate::ipc::{AppState, IpcError};

/// Handles the `invoke_plugin_command` IPC command.
#[tauri::command]
pub(crate) async fn invoke_plugin_command(
    plugin_id: String,
    command: String,
    payload: Option<JsonValue>,
    state: State<'_, AppState>,
) -> Result<JsonValue, IpcError> {
    let app_state = state.inner().clone();
    let request_payload = payload.unwrap_or_else(|| JsonValue::Object(serde_json::Map::new()));
    let response = tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .invoke_plugin_command(&plugin_id, &command, &request_payload)
            .map_err(IpcError::from)
    })
    .await
    .map_err(|_| IpcError::StateUnavailable)??;
    commands::log_debug("plugin", "Handled invoke_plugin_command IPC request.");
    Ok(response)
}

/// Handles the `list_plugins` IPC command.
#[tauri::command]
pub(crate) async fn list_plugins(
    state: State<'_, AppState>,
) -> Result<Vec<PluginDescriptorDto>, IpcError> {
    let app_state = state.inner().clone();
    let response = tauri::async_runtime::spawn_blocking(move || {
        app_state.core().list_plugins().map_err(IpcError::from)
    })
    .await
    .map_err(|_| IpcError::StateUnavailable)??;
    commands::log_debug("plugin", "Handled list_plugins IPC request.");
    Ok(response)
}

/// Handles the `set_allow_external_plugins` IPC command.
#[tauri::command]
pub(crate) async fn set_allow_external_plugins(
    allowed: bool,
    state: State<'_, AppState>,
) -> Result<Vec<PluginDescriptorDto>, IpcError> {
    let app_state = state.inner().clone();
    let response =
        tauri::async_runtime::spawn_blocking(move || app_state.set_allow_external_plugins(allowed))
            .await
            .map_err(|_| IpcError::StateUnavailable)??;
    commands::log_debug("plugin", "Handled set_allow_external_plugins IPC request.");
    Ok(response)
}

/// Handles the `set_global_wasm_enabled` IPC command.
#[tauri::command]
pub(crate) async fn set_global_wasm_enabled(
    enabled: bool,
    state: State<'_, AppState>,
) -> Result<Vec<PluginDescriptorDto>, IpcError> {
    let app_state = state.inner().clone();
    let response = tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .set_global_wasm_enabled(enabled)
            .map_err(IpcError::from)
    })
    .await
    .map_err(|_| IpcError::StateUnavailable)??;
    commands::log_debug("plugin", "Handled set_global_wasm_enabled IPC request.");
    Ok(response)
}

/// Handles the `set_plugin_enabled` IPC command.
#[tauri::command]
pub(crate) async fn set_plugin_enabled(
    plugin_id: String,
    enabled: bool,
    state: State<'_, AppState>,
) -> Result<PluginDescriptorDto, IpcError> {
    let app_state = state.inner().clone();
    let response = tauri::async_runtime::spawn_blocking(move || {
        app_state.set_plugin_enabled(&plugin_id, enabled)
    })
    .await
    .map_err(|_| IpcError::StateUnavailable)??;
    commands::log_debug("plugin", "Handled set_plugin_enabled IPC request.");
    Ok(response)
}

/// Handles the `set_plugin_host_permissions` IPC command.
#[tauri::command]
pub(crate) async fn set_plugin_host_permissions(
    plugin_id: String,
    permissions: Vec<String>,
    state: State<'_, AppState>,
) -> Result<PluginDescriptorDto, IpcError> {
    let app_state = state.inner().clone();
    let response = tauri::async_runtime::spawn_blocking(move || {
        app_state.set_plugin_host_permissions(&plugin_id, &permissions)
    })
    .await
    .map_err(|_| IpcError::StateUnavailable)??;
    commands::log_debug("plugin", "Handled set_plugin_host_permissions IPC request.");
    Ok(response)
}

/// Handles the `set_plugin_wasm_approval` IPC command.
#[tauri::command]
pub(crate) async fn set_plugin_wasm_approval(
    plugin_id: String,
    approved: bool,
    state: State<'_, AppState>,
) -> Result<PluginDescriptorDto, IpcError> {
    let app_state = state.inner().clone();
    let response = tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .set_plugin_wasm_approval(&plugin_id, approved)
            .map_err(IpcError::from)
    })
    .await
    .map_err(|_| IpcError::StateUnavailable)??;
    commands::log_debug("plugin", "Handled set_plugin_wasm_approval IPC request.");
    Ok(response)
}
