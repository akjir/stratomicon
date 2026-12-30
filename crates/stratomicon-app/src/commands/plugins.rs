// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Plugin lifecycle, trust policy, WASM approval, and command invocation IPC commands.

use serde_json::Value as JsonValue;
use stratomicon_protocol::PluginSecretScopeDto;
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

/// Handles the `plugin_delete_secret` IPC command (Tauri host-only, excluded from HTTP and MCP).
#[tauri::command]
pub(crate) async fn plugin_delete_secret(
    plugin_id: String,
    key: String,
    scope: Option<PluginSecretScopeDto>,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    let resolved_scope = scope.unwrap_or_default();
    commands::run_blocking_ipc(
        state.inner(),
        "plugin",
        "Handled plugin_delete_secret IPC request.",
        move |app_state| {
            app_state
                .core()
                .plugin_delete_secret(&plugin_id, &key, resolved_scope)
        },
    )
    .await
}

/// Handles the `plugin_get_secret` IPC command (Tauri host-only, excluded from HTTP and MCP).
#[tauri::command]
pub(crate) async fn plugin_get_secret(
    plugin_id: String,
    key: String,
    scope: Option<PluginSecretScopeDto>,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    let resolved_scope = scope.unwrap_or_default();
    commands::run_blocking_ipc(
        state.inner(),
        "plugin",
        "Handled plugin_get_secret IPC request.",
        move |app_state| {
            app_state
                .core()
                .plugin_get_secret(&plugin_id, &key, resolved_scope)
        },
    )
    .await
}

/// Handles the `plugin_has_secret` IPC command (Tauri host-only, excluded from HTTP and MCP).
#[tauri::command]
pub(crate) async fn plugin_has_secret(
    plugin_id: String,
    key: String,
    scope: Option<PluginSecretScopeDto>,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    let resolved_scope = scope.unwrap_or_default();
    commands::run_blocking_ipc(
        state.inner(),
        "plugin",
        "Handled plugin_has_secret IPC request.",
        move |app_state| {
            app_state
                .core()
                .plugin_has_secret(&plugin_id, &key, resolved_scope)
        },
    )
    .await
}

/// Handles the `plugin_secret_storage_status` IPC command (Tauri host-only, excluded from HTTP and MCP).
#[tauri::command]
pub(crate) async fn plugin_secret_storage_status(
    plugin_id: String,
    scope: Option<PluginSecretScopeDto>,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    let resolved_scope = scope.unwrap_or_default();
    commands::run_blocking_ipc(
        state.inner(),
        "plugin",
        "Handled plugin_secret_storage_status IPC request.",
        move |app_state| {
            app_state
                .core()
                .plugin_secret_storage_status(&plugin_id, resolved_scope)
        },
    )
    .await
}

/// Handles the `plugin_set_secret` IPC command (Tauri host-only, excluded from HTTP and MCP).
#[tauri::command]
pub(crate) async fn plugin_set_secret(
    plugin_id: String,
    key: String,
    value: String,
    scope: Option<PluginSecretScopeDto>,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    let resolved_scope = scope.unwrap_or_default();
    commands::run_blocking_ipc(
        state.inner(),
        "plugin",
        "Handled plugin_set_secret IPC request.",
        move |app_state| {
            let result =
                app_state
                    .core()
                    .plugin_set_secret(&plugin_id, &key, &value, resolved_scope);
            // Zero transient IPC String heap buffer immediately before drop (`P-SECRET-HYGIENE`).
            let mut raw_bytes = value.into_bytes();
            raw_bytes.fill(0);
            result
        },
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
