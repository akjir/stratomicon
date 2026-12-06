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
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn invoke_plugin_command(
    plugin_id: &str,
    command: &str,
    payload: Option<JsonValue>,
    state: State<'_, AppState>,
) -> Result<JsonValue, IpcError> {
    let request_payload = payload.unwrap_or_else(|| JsonValue::Object(serde_json::Map::new()));
    let response = state
        .core()
        .invoke_plugin_command(plugin_id, command, &request_payload)?;
    commands::log_debug("plugin", "Handled invoke_plugin_command IPC request.");
    Ok(response)
}

/// Handles the `list_plugins` IPC command.
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn list_plugins(
    state: State<'_, AppState>,
) -> Result<Vec<PluginDescriptorDto>, IpcError> {
    let response = state.core().list_plugins()?;
    commands::log_debug("plugin", "Handled list_plugins IPC request.");
    Ok(response)
}

/// Handles the `set_allow_external_plugins` IPC command.
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn set_allow_external_plugins(
    allowed: bool,
    state: State<'_, AppState>,
) -> Result<Vec<PluginDescriptorDto>, IpcError> {
    let response = state.set_allow_external_plugins(allowed)?;
    commands::log_debug("plugin", "Handled set_allow_external_plugins IPC request.");
    Ok(response)
}

/// Handles the `set_global_wasm_enabled` IPC command.
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn set_global_wasm_enabled(
    enabled: bool,
    state: State<'_, AppState>,
) -> Result<Vec<PluginDescriptorDto>, IpcError> {
    let response = state.core().set_global_wasm_enabled(enabled)?;
    commands::log_debug("plugin", "Handled set_global_wasm_enabled IPC request.");
    Ok(response)
}

/// Handles the `set_plugin_enabled` IPC command.
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn set_plugin_enabled(
    plugin_id: &str,
    enabled: bool,
    state: State<'_, AppState>,
) -> Result<PluginDescriptorDto, IpcError> {
    let response = state.set_plugin_enabled(plugin_id, enabled)?;
    commands::log_debug("plugin", "Handled set_plugin_enabled IPC request.");
    Ok(response)
}

/// Handles the `set_plugin_host_permissions` IPC command.
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn set_plugin_host_permissions(
    plugin_id: &str,
    permissions: Vec<String>,
    state: State<'_, AppState>,
) -> Result<PluginDescriptorDto, IpcError> {
    let response = state.set_plugin_host_permissions(plugin_id, &permissions)?;
    commands::log_debug("plugin", "Handled set_plugin_host_permissions IPC request.");
    Ok(response)
}

/// Handles the `set_plugin_wasm_approval` IPC command.
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn set_plugin_wasm_approval(
    plugin_id: &str,
    approved: bool,
    state: State<'_, AppState>,
) -> Result<PluginDescriptorDto, IpcError> {
    let response = state.core().set_plugin_wasm_approval(plugin_id, approved)?;
    commands::log_debug("plugin", "Handled set_plugin_wasm_approval IPC request.");
    Ok(response)
}
