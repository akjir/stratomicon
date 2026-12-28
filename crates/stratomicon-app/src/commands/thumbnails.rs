// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Tauri v2 IPC command handlers for central vault and desktop `system_fs` thumbnails,
//! cache telemetry/clearing, and Tier B structured file previews.

use tauri::ipc::Response;
use tauri::State;

use crate::commands;
use crate::ipc::{AppState, IpcError};

/// Handles `clear_thumbnail_cache`.
#[tauri::command]
pub(crate) async fn clear_thumbnail_cache(
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "vault",
        "Handled clear_thumbnail_cache IPC request.",
        |app_state| app_state.core().clear_thumbnail_cache(),
    )
    .await
}

/// Handles `get_thumbnail_cache_stats`.
#[tauri::command]
pub(crate) async fn get_thumbnail_cache_stats(
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "vault",
        "Handled get_thumbnail_cache_stats IPC request.",
        |app_state| app_state.core().get_thumbnail_cache_stats(),
    )
    .await
}

/// Handles `get_vault_thumbnail` returning base64 PNG bytes and metadata or `unsupported`.
#[tauri::command]
pub(crate) async fn get_vault_thumbnail(
    relative_path: String,
    size: String,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "vault",
        "Handled get_vault_thumbnail IPC request.",
        move |app_state| app_state.core().get_vault_thumbnail(&relative_path, &size),
    )
    .await
}

/// Handles `inspect_vault_file_preview` returning a Tier B structured preview.
#[tauri::command]
pub(crate) async fn inspect_vault_file_preview(
    relative_path: String,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "vault",
        "Handled inspect_vault_file_preview IPC request.",
        move |app_state| app_state.core().inspect_vault_file_preview(&relative_path),
    )
    .await
}

/// Handles `plugin_get_system_thumbnail` (`system_fs:read`, desktop-only, base64 RPC response).
#[tauri::command]
pub(crate) async fn plugin_get_system_thumbnail(
    plugin_id: String,
    path: String,
    size: String,
    preserve_animation: Option<bool>,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    let keep_animation = preserve_animation.unwrap_or(false);
    commands::run_blocking_ipc(
        state.inner(),
        "plugin",
        "Handled plugin_get_system_thumbnail IPC request.",
        move |app_state| {
            app_state.plugin_get_system_thumbnail(&plugin_id, &path, &size, keep_animation)
        },
    )
    .await
}

/// Handles `plugin_get_vault_thumbnail` enforcing plugin `file:read` permission.
#[tauri::command]
pub(crate) async fn plugin_get_vault_thumbnail(
    plugin_id: String,
    relative_path: String,
    size: String,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "plugin",
        "Handled plugin_get_vault_thumbnail IPC request.",
        move |app_state| {
            app_state
                .core()
                .plugin_get_vault_thumbnail(&plugin_id, &relative_path, &size)
        },
    )
    .await
}

/// Handles `plugin_inspect_system_file_preview` (`system_fs:read`, desktop-only).
#[tauri::command]
pub(crate) async fn plugin_inspect_system_file_preview(
    plugin_id: String,
    path: String,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "plugin",
        "Handled plugin_inspect_system_file_preview IPC request.",
        move |app_state| app_state.plugin_inspect_system_file_preview(&plugin_id, &path),
    )
    .await
}

/// Handles `plugin_inspect_vault_file_preview` enforcing plugin `file:read` permission.
#[tauri::command]
pub(crate) async fn plugin_inspect_vault_file_preview(
    plugin_id: String,
    relative_path: String,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "plugin",
        "Handled plugin_inspect_vault_file_preview IPC request.",
        move |app_state| {
            app_state
                .core()
                .plugin_inspect_vault_file_preview(&plugin_id, &relative_path)
        },
    )
    .await
}

/// Handles `plugin_resolve_system_thumbnail_token` (`system_fs:read`, desktop-only) minting a
/// single-file capability grant for `stratomicon-plugin://thumb/system/<token>`.
#[tauri::command]
pub(crate) async fn plugin_resolve_system_thumbnail_token(
    plugin_id: String,
    path: String,
    size: String,
    preserve_animation: Option<bool>,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    let keep_animation = preserve_animation.unwrap_or(false);
    commands::run_blocking_ipc(
        state.inner(),
        "plugin",
        "Handled plugin_resolve_system_thumbnail_token IPC request.",
        move |app_state| {
            app_state.plugin_resolve_system_thumbnail_token(
                &plugin_id,
                &path,
                &size,
                keep_animation,
            )
        },
    )
    .await
}
