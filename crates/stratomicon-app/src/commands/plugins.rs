// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Plugin lifecycle, trust policy, WASM approval, and command invocation IPC commands.

use serde_json::Value as JsonValue;
use tauri::ipc::Response;
use tauri::State;

use crate::commands;
use crate::ipc::{AppState, IpcError};

/// Handles the `invoke_plugin_command` IPC command.
#[tauri::command]
pub(crate) async fn invoke_plugin_command(
    plugin_id: String,
    command: String,
    payload: Option<JsonValue>,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    let request_payload = payload.unwrap_or_else(|| JsonValue::Object(serde_json::Map::new()));
    commands::run_blocking_ipc(
        state.inner(),
        "plugin",
        "Handled invoke_plugin_command IPC request.",
        move |app_state| {
            app_state
                .core()
                .invoke_plugin_command(&plugin_id, &command, &request_payload)
        },
    )
    .await
}

/// Handles the `list_plugins` IPC command.
#[tauri::command]
pub(crate) async fn list_plugins(state: State<'_, AppState>) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "plugin",
        "Handled list_plugins IPC request.",
        |app_state| app_state.core().list_plugins(),
    )
    .await
}

/// Handles the `reload_external_plugins` IPC command.
#[tauri::command]
pub(crate) async fn reload_external_plugins(
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "plugin",
        "Handled reload_external_plugins IPC request.",
        |app_state| app_state.reload_external_plugins(),
    )
    .await
}

/// Handles the `set_allow_external_plugins` IPC command.
#[tauri::command]
pub(crate) async fn set_allow_external_plugins(
    allowed: bool,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "plugin",
        "Handled set_allow_external_plugins IPC request.",
        move |app_state| app_state.set_allow_external_plugins(allowed),
    )
    .await
}

/// Handles the `set_global_wasm_enabled` IPC command.
#[tauri::command]
pub(crate) async fn set_global_wasm_enabled(
    enabled: bool,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "plugin",
        "Handled set_global_wasm_enabled IPC request.",
        move |app_state| app_state.core().set_global_wasm_enabled(enabled),
    )
    .await
}

/// Handles the `set_plugin_enabled` IPC command.
#[tauri::command]
pub(crate) async fn set_plugin_enabled(
    plugin_id: String,
    enabled: bool,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "plugin",
        "Handled set_plugin_enabled IPC request.",
        move |app_state| app_state.set_plugin_enabled(&plugin_id, enabled),
    )
    .await
}

/// Handles the `set_plugin_host_permissions` IPC command.
#[tauri::command]
pub(crate) async fn set_plugin_host_permissions(
    plugin_id: String,
    permissions: Vec<String>,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "plugin",
        "Handled set_plugin_host_permissions IPC request.",
        move |app_state| app_state.set_plugin_host_permissions(&plugin_id, &permissions),
    )
    .await
}

/// Handles the `set_plugin_wasm_approval` IPC command.
#[tauri::command]
pub(crate) async fn set_plugin_wasm_approval(
    plugin_id: String,
    approved: bool,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "plugin",
        "Handled set_plugin_wasm_approval IPC request.",
        move |app_state| {
            app_state
                .core()
                .set_plugin_wasm_approval(&plugin_id, approved)
        },
    )
    .await
}
