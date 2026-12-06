// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Configuration and diagnostic log IPC commands.

use std::collections::BTreeMap;

use serde_json::Value as JsonValue;
use tauri::{AppHandle, State};

use crate::commands::{self, platform_window};
use crate::dto::{ConfigScopeDto, ConfigSnapshotDto, LogRecordResponseDto, LogSnapshotDto};
use crate::ipc::{AppState, IpcError};

/// Handles the `clear_logs` IPC command.
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn clear_logs(state: State<'_, AppState>) -> Result<LogSnapshotDto, IpcError> {
    let response = state.core().clear_logs()?;
    commands::log_debug("core", "Handled clear_logs IPC request.");
    Ok(response)
}

/// Handles the `get_config` IPC command.
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn get_config(state: State<'_, AppState>) -> Result<ConfigSnapshotDto, IpcError> {
    let response = state.core().get_config()?;
    commands::log_debug("core", "Handled get_config IPC request.");
    Ok(response)
}

/// Handles the `get_logs` IPC command.
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn get_logs(state: State<'_, AppState>) -> Result<LogSnapshotDto, IpcError> {
    let response = state.core().get_logs()?;
    commands::log_debug("core", "Handled get_logs IPC request.");
    Ok(response)
}

/// Handles the `log_event` IPC command for shell and UI diagnostic events.
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn log_event(
    level: &str,
    subsystem: &str,
    event: &str,
    fields: Option<BTreeMap<String, String>>,
    message: Option<String>,
    state: State<'_, AppState>,
) -> Result<LogRecordResponseDto, IpcError> {
    let resolved_fields = fields.unwrap_or_default();
    Ok(state.core().log_event(
        level,
        subsystem,
        event,
        &resolved_fields,
        message.as_deref(),
    )?)
}

/// Handles the `plugin_clear_logs` IPC command enforcing verified Core origin and `log:manage`.
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn plugin_clear_logs(
    plugin_id: &str,
    state: State<'_, AppState>,
) -> Result<LogSnapshotDto, IpcError> {
    Ok(state.core().plugin_clear_logs(plugin_id)?)
}

/// Handles the `plugin_get_config` IPC command enforcing `config:read`.
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn plugin_get_config(
    plugin_id: &str,
    scope: ConfigScopeDto,
    key: Option<String>,
    state: State<'_, AppState>,
) -> Result<JsonValue, IpcError> {
    let response = state
        .core()
        .plugin_get_config(plugin_id, scope, key.as_deref())?;
    commands::log_debug("plugin", "Handled plugin_get_config IPC request.");
    Ok(response)
}

/// Handles the `plugin_get_logs` IPC command enforcing verified Core origin and `log:read`.
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn plugin_get_logs(
    plugin_id: &str,
    state: State<'_, AppState>,
) -> Result<LogSnapshotDto, IpcError> {
    Ok(state.core().plugin_get_logs(plugin_id)?)
}

/// Handles the `plugin_log_event` IPC command attributing entries strictly to `plugin_id`.
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn plugin_log_event(
    plugin_id: &str,
    level: &str,
    event: &str,
    fields: Option<BTreeMap<String, String>>,
    message: Option<String>,
    state: State<'_, AppState>,
) -> Result<LogRecordResponseDto, IpcError> {
    let resolved_fields = fields.unwrap_or_default();
    Ok(state.core().plugin_log_event(
        plugin_id,
        level,
        event,
        &resolved_fields,
        message.as_deref(),
    )?)
}

/// Handles the `plugin_remove_config_option` IPC command enforcing `config:write` on writable scope.
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn plugin_remove_config_option(
    plugin_id: &str,
    scope: Option<ConfigScopeDto>,
    key: &str,
    state: State<'_, AppState>,
) -> Result<JsonValue, IpcError> {
    let response = state
        .core()
        .plugin_remove_config_option(plugin_id, scope, key)?;
    commands::log_debug("plugin", "Handled plugin_remove_config_option IPC request.");
    Ok(response)
}

/// Handles the `plugin_set_config_option` IPC command enforcing `config:write` on writable scope.
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn plugin_set_config_option(
    plugin_id: &str,
    scope: Option<ConfigScopeDto>,
    key: &str,
    value: JsonValue,
    state: State<'_, AppState>,
) -> Result<JsonValue, IpcError> {
    let response = state
        .core()
        .plugin_set_config_option(plugin_id, scope, key, &value)?;
    commands::log_debug("plugin", "Handled plugin_set_config_option IPC request.");
    Ok(response)
}

/// Handles the `remove_config_option` IPC command and reapplies window frame mode when needed.
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn remove_config_option(
    scope: ConfigScopeDto,
    key: &str,
    app_handle: AppHandle,
    state: State<'_, AppState>,
) -> Result<ConfigSnapshotDto, IpcError> {
    let is_window_frame = (scope.kind == "module" || scope.kind == "section")
        && scope.name == "app"
        && key == "window_frame";
    let response = state.core().remove_config_option(scope, key)?;
    if is_window_frame {
        platform_window::apply_configured_window_frame(&app_handle, state.inner());
    }
    commands::log_debug("core", "Handled remove_config_option IPC request.");
    Ok(response)
}

/// Handles the `save_raw_config_nom` IPC command and applies desktop window frame updates live.
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn save_raw_config_nom(
    raw_source: &str,
    app_handle: AppHandle,
    state: State<'_, AppState>,
) -> Result<ConfigSnapshotDto, IpcError> {
    let response = state.core().save_raw_config_nom(raw_source)?;
    platform_window::apply_configured_window_frame(&app_handle, state.inner());
    commands::log_debug("core", "Handled save_raw_config_nom IPC request.");
    Ok(response)
}

/// Handles the `set_config_option` IPC command and applies desktop window frame updates live.
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn set_config_option(
    scope: ConfigScopeDto,
    key: &str,
    value: JsonValue,
    app_handle: AppHandle,
    state: State<'_, AppState>,
) -> Result<ConfigSnapshotDto, IpcError> {
    let is_window_frame = (scope.kind == "module" || scope.kind == "section")
        && scope.name == "app"
        && key == "window_frame";
    let response = state.core().set_config_option(scope, key, &value)?;
    if is_window_frame {
        platform_window::apply_configured_window_frame(&app_handle, state.inner());
    }
    commands::log_debug("core", "Handled set_config_option IPC request.");
    Ok(response)
}
