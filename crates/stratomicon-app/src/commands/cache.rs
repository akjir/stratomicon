// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Tauri v2 IPC command handlers for Stratomicon's central Cache API (`LOCAL_CACHE` persistent
//! and `LOCAL_TEMP` session-ephemeral partitions).

use stratomicon_protocol::{
    CacheClearRequestDto, PluginCacheClearRequestDto, PluginCacheDeleteRequestDto,
    PluginCacheGetRequestDto, PluginCacheListRequestDto, PluginCachePutRequestDto,
    PluginCacheStatsRequestDto,
};
use tauri::ipc::Response;
use tauri::State;

use crate::commands;
use crate::ipc::{AppState, IpcError};

/// Handles `clear_cache`.
#[tauri::command]
pub(crate) async fn clear_cache(
    request: Option<CacheClearRequestDto>,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    let payload = request.unwrap_or_default();
    commands::run_blocking_ipc(
        state.inner(),
        "cache",
        "Handled clear_cache IPC request.",
        move |app_state| app_state.core().clear_cache(&payload),
    )
    .await
}

/// Handles `get_cache_stats`.
#[tauri::command]
pub(crate) async fn get_cache_stats(state: State<'_, AppState>) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "cache",
        "Handled get_cache_stats IPC request.",
        |app_state| app_state.core().get_cache_stats(),
    )
    .await
}

/// Handles `plugin_cache_clear`.
#[tauri::command]
pub(crate) async fn plugin_cache_clear(
    request: PluginCacheClearRequestDto,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "plugin",
        "Handled plugin_cache_clear IPC request.",
        move |app_state| app_state.core().plugin_cache_clear(&request),
    )
    .await
}

/// Handles `plugin_cache_delete`.
#[tauri::command]
pub(crate) async fn plugin_cache_delete(
    request: PluginCacheDeleteRequestDto,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "plugin",
        "Handled plugin_cache_delete IPC request.",
        move |app_state| app_state.core().plugin_cache_delete(&request),
    )
    .await
}

/// Handles `plugin_cache_get`.
#[tauri::command]
pub(crate) async fn plugin_cache_get(
    request: PluginCacheGetRequestDto,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "plugin",
        "Handled plugin_cache_get IPC request.",
        move |app_state| app_state.core().plugin_cache_get(&request),
    )
    .await
}

/// Handles `plugin_cache_list`.
#[tauri::command]
pub(crate) async fn plugin_cache_list(
    request: PluginCacheListRequestDto,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "plugin",
        "Handled plugin_cache_list IPC request.",
        move |app_state| app_state.core().plugin_cache_list(&request),
    )
    .await
}

/// Handles `plugin_cache_put`.
#[tauri::command]
pub(crate) async fn plugin_cache_put(
    request: PluginCachePutRequestDto,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "plugin",
        "Handled plugin_cache_put IPC request.",
        move |app_state| app_state.core().plugin_cache_put(&request),
    )
    .await
}

/// Handles `plugin_cache_stats`.
#[tauri::command]
pub(crate) async fn plugin_cache_stats(
    request: PluginCacheStatsRequestDto,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "plugin",
        "Handled plugin_cache_stats IPC request.",
        move |app_state| app_state.core().plugin_cache_stats(&request),
    )
    .await
}
