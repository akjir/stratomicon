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
pub(crate) async fn clear_logs(state: State<'_, AppState>) -> Result<LogSnapshotDto, IpcError> {
    let app_state = state.inner().clone();
    let response = tauri::async_runtime::spawn_blocking(move || {
        app_state.core().clear_logs().map_err(IpcError::from)
    })
    .await
    .map_err(|_| IpcError::StateUnavailable)??;
    commands::log_debug("core", "Handled clear_logs IPC request.");
    Ok(response)
}

/// Handles the `get_config` IPC command.
#[tauri::command]
pub(crate) async fn get_config(state: State<'_, AppState>) -> Result<ConfigSnapshotDto, IpcError> {
    let app_state = state.inner().clone();
    let response = tauri::async_runtime::spawn_blocking(move || {
        app_state.core().get_config().map_err(IpcError::from)
    })
    .await
    .map_err(|_| IpcError::StateUnavailable)??;
    commands::log_debug("core", "Handled get_config IPC request.");
    Ok(response)
}

/// Handles the `get_logs` IPC command.
#[tauri::command]
pub(crate) async fn get_logs(state: State<'_, AppState>) -> Result<LogSnapshotDto, IpcError> {
    let app_state = state.inner().clone();
    let response = tauri::async_runtime::spawn_blocking(move || {
        app_state.core().get_logs().map_err(IpcError::from)
    })
    .await
    .map_err(|_| IpcError::StateUnavailable)??;
    commands::log_debug("core", "Handled get_logs IPC request.");
    Ok(response)
}

/// Handles the `log_event` IPC command for shell and UI diagnostic events.
#[tauri::command]
pub(crate) async fn log_event(
    level: String,
    subsystem: String,
    event: String,
    fields: Option<BTreeMap<String, String>>,
    message: Option<String>,
    state: State<'_, AppState>,
) -> Result<LogRecordResponseDto, IpcError> {
    let app_state = state.inner().clone();
    let resolved_fields = fields.unwrap_or_default();
    tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .log_event(
                &level,
                &subsystem,
                &event,
                &resolved_fields,
                message.as_deref(),
            )
            .map_err(IpcError::from)
    })
    .await
    .map_err(|_| IpcError::StateUnavailable)?
}

/// Handles the `plugin_clear_logs` IPC command enforcing verified Core origin and `log:manage`.
#[tauri::command]
pub(crate) async fn plugin_clear_logs(
    plugin_id: String,
    state: State<'_, AppState>,
) -> Result<LogSnapshotDto, IpcError> {
    let app_state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .plugin_clear_logs(&plugin_id)
            .map_err(IpcError::from)
    })
    .await
    .map_err(|_| IpcError::StateUnavailable)?
}

/// Handles the `plugin_get_config` IPC command enforcing `config:read`.
#[tauri::command]
pub(crate) async fn plugin_get_config(
    plugin_id: String,
    scope: ConfigScopeDto,
    key: Option<String>,
    state: State<'_, AppState>,
) -> Result<JsonValue, IpcError> {
    let app_state = state.inner().clone();
    let response = tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .plugin_get_config(&plugin_id, scope, key.as_deref())
            .map_err(IpcError::from)
    })
    .await
    .map_err(|_| IpcError::StateUnavailable)??;
    commands::log_debug("plugin", "Handled plugin_get_config IPC request.");
    Ok(response)
}

/// Handles the `plugin_get_logs` IPC command enforcing verified Core origin and `log:read`.
#[tauri::command]
pub(crate) async fn plugin_get_logs(
    plugin_id: String,
    state: State<'_, AppState>,
) -> Result<LogSnapshotDto, IpcError> {
    let app_state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .plugin_get_logs(&plugin_id)
            .map_err(IpcError::from)
    })
    .await
    .map_err(|_| IpcError::StateUnavailable)?
}

/// Handles the `plugin_log_event` IPC command attributing entries strictly to `plugin_id`.
#[tauri::command]
pub(crate) async fn plugin_log_event(
    plugin_id: String,
    level: String,
    event: String,
    fields: Option<BTreeMap<String, String>>,
    message: Option<String>,
    state: State<'_, AppState>,
) -> Result<LogRecordResponseDto, IpcError> {
    let app_state = state.inner().clone();
    let resolved_fields = fields.unwrap_or_default();
    tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .plugin_log_event(
                &plugin_id,
                &level,
                &event,
                &resolved_fields,
                message.as_deref(),
            )
            .map_err(IpcError::from)
    })
    .await
    .map_err(|_| IpcError::StateUnavailable)?
}

/// Handles the `plugin_remove_config_option` IPC command enforcing `config:write` on writable scope.
#[tauri::command]
pub(crate) async fn plugin_remove_config_option(
    plugin_id: String,
    scope: Option<ConfigScopeDto>,
    key: String,
    state: State<'_, AppState>,
) -> Result<JsonValue, IpcError> {
    let app_state = state.inner().clone();
    let response = tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .plugin_remove_config_option(&plugin_id, scope, &key)
            .map_err(IpcError::from)
    })
    .await
    .map_err(|_| IpcError::StateUnavailable)??;
    commands::log_debug("plugin", "Handled plugin_remove_config_option IPC request.");
    Ok(response)
}

/// Handles the `plugin_set_config_option` IPC command enforcing `config:write` on writable scope.
#[tauri::command]
pub(crate) async fn plugin_set_config_option(
    plugin_id: String,
    scope: Option<ConfigScopeDto>,
    key: String,
    value: JsonValue,
    state: State<'_, AppState>,
) -> Result<JsonValue, IpcError> {
    let app_state = state.inner().clone();
    let response = tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .plugin_set_config_option(&plugin_id, scope, &key, &value)
            .map_err(IpcError::from)
    })
    .await
    .map_err(|_| IpcError::StateUnavailable)??;
    commands::log_debug("plugin", "Handled plugin_set_config_option IPC request.");
    Ok(response)
}

/// Handles the `remove_config_option` IPC command and reapplies window frame mode when needed.
#[tauri::command]
pub(crate) async fn remove_config_option(
    scope: ConfigScopeDto,
    key: String,
    app_handle: AppHandle,
    state: State<'_, AppState>,
) -> Result<ConfigSnapshotDto, IpcError> {
    let is_window_frame = (scope.kind == "module" || scope.kind == "section")
        && scope.name == "app"
        && key == "window_frame";
    let app_state = state.inner().clone();
    let (response, updated_frame_mode) = tauri::async_runtime::spawn_blocking(move || {
        let snapshot = app_state
            .core()
            .remove_config_option(scope, &key)
            .map_err(IpcError::from)?;
        let frame_mode =
            is_window_frame.then(|| platform_window::configured_window_frame_mode(&app_state));
        Ok::<_, IpcError>((snapshot, frame_mode))
    })
    .await
    .map_err(|_| IpcError::StateUnavailable)??;
    if let Some(frame_mode) = updated_frame_mode {
        platform_window::apply_window_frame_mode(&app_handle, frame_mode);
    }
    commands::log_debug("core", "Handled remove_config_option IPC request.");
    Ok(response)
}

/// Handles the `save_raw_config_nom` IPC command and applies desktop window frame updates live.
#[tauri::command]
pub(crate) async fn save_raw_config_nom(
    raw_source: String,
    app_handle: AppHandle,
    state: State<'_, AppState>,
) -> Result<ConfigSnapshotDto, IpcError> {
    let app_state = state.inner().clone();
    let (response, frame_mode) = tauri::async_runtime::spawn_blocking(move || {
        let snapshot = app_state
            .core()
            .save_raw_config_nom(&raw_source)
            .map_err(IpcError::from)?;
        let mode = platform_window::configured_window_frame_mode(&app_state);
        Ok::<_, IpcError>((snapshot, mode))
    })
    .await
    .map_err(|_| IpcError::StateUnavailable)??;
    platform_window::apply_window_frame_mode(&app_handle, frame_mode);
    commands::log_debug("core", "Handled save_raw_config_nom IPC request.");
    Ok(response)
}

/// Handles the `set_config_option` IPC command and applies desktop window frame updates live.
#[tauri::command]
pub(crate) async fn set_config_option(
    scope: ConfigScopeDto,
    key: String,
    value: JsonValue,
    app_handle: AppHandle,
    state: State<'_, AppState>,
) -> Result<ConfigSnapshotDto, IpcError> {
    let is_window_frame = (scope.kind == "module" || scope.kind == "section")
        && scope.name == "app"
        && key == "window_frame";
    let app_state = state.inner().clone();
    let (response, updated_frame_mode) = tauri::async_runtime::spawn_blocking(move || {
        let snapshot = app_state
            .core()
            .set_config_option(scope, &key, &value)
            .map_err(IpcError::from)?;
        let frame_mode =
            is_window_frame.then(|| platform_window::configured_window_frame_mode(&app_state));
        Ok::<_, IpcError>((snapshot, frame_mode))
    })
    .await
    .map_err(|_| IpcError::StateUnavailable)??;
    if let Some(frame_mode) = updated_frame_mode {
        platform_window::apply_window_frame_mode(&app_handle, frame_mode);
    }
    commands::log_debug("core", "Handled set_config_option IPC request.");
    Ok(response)
}
