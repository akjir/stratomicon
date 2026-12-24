// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Synchronization status, `WebDAV` configuration, connection testing, cycle trigger, and
//! persistent conflict inspection/resolution IPC commands.

use tauri::State;

use crate::commands;
use crate::dto::{
    ConfigureWebDavSyncRequestDto, ResolveSyncConflictRequestDto, ResolveSyncConflictResultDto,
    SyncConflictDetailDto, SyncConflictReportDto, SyncCycleSummaryDto, SyncStatusDto,
    TestWebDavConnectionRequestDto, WebDavConnectionTestResultDto, WebDavSyncConfigDto,
};
use crate::ipc::{AppState, IpcError};

/// Handles the `configure_webdav_sync` IPC command.
#[tauri::command]
pub(crate) async fn configure_webdav_sync(
    request: ConfigureWebDavSyncRequestDto,
    state: State<'_, AppState>,
) -> Result<WebDavSyncConfigDto, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "sync",
        "Handled configure_webdav_sync IPC request.",
        move |app_state| app_state.core().configure_webdav_sync(request),
    )
    .await
}

/// Handles the `get_sync_conflict` IPC command.
#[tauri::command]
pub(crate) async fn get_sync_conflict(
    conflict_id: String,
    state: State<'_, AppState>,
) -> Result<SyncConflictDetailDto, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "sync",
        "Handled get_sync_conflict IPC request.",
        move |app_state| app_state.core().get_sync_conflict(&conflict_id),
    )
    .await
}

/// Handles the `get_sync_status` IPC command.
#[tauri::command]
pub(crate) async fn get_sync_status(state: State<'_, AppState>) -> Result<SyncStatusDto, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "sync",
        "Handled get_sync_status IPC request.",
        move |app_state| app_state.core().get_sync_status(),
    )
    .await
}

/// Handles the `get_webdav_sync_config` IPC command.
#[tauri::command]
pub(crate) async fn get_webdav_sync_config(
    state: State<'_, AppState>,
) -> Result<WebDavSyncConfigDto, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "sync",
        "Handled get_webdav_sync_config IPC request.",
        move |app_state| app_state.core().get_webdav_sync_config(),
    )
    .await
}

/// Handles the `list_sync_conflicts` IPC command.
#[tauri::command]
pub(crate) async fn list_sync_conflicts(
    state: State<'_, AppState>,
) -> Result<Vec<SyncConflictReportDto>, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "sync",
        "Handled list_sync_conflicts IPC request.",
        move |app_state| app_state.core().list_sync_conflicts(),
    )
    .await
}

/// Handles the `resolve_sync_conflict` IPC command.
#[tauri::command]
pub(crate) async fn resolve_sync_conflict(
    request: ResolveSyncConflictRequestDto,
    state: State<'_, AppState>,
) -> Result<ResolveSyncConflictResultDto, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "sync",
        "Handled resolve_sync_conflict IPC request.",
        move |app_state| app_state.core().resolve_sync_conflict(request),
    )
    .await
}

/// Handles the `test_webdav_connection` IPC command.
#[tauri::command]
pub(crate) async fn test_webdav_connection(
    request: Option<TestWebDavConnectionRequestDto>,
    state: State<'_, AppState>,
) -> Result<WebDavConnectionTestResultDto, IpcError> {
    let resolved = request.unwrap_or_default();
    commands::run_blocking_ipc(
        state.inner(),
        "sync",
        "Handled test_webdav_connection IPC request.",
        move |app_state| app_state.core().test_webdav_connection(resolved),
    )
    .await
}

/// Handles the `trigger_sync` IPC command.
#[tauri::command]
pub(crate) async fn trigger_sync(
    state: State<'_, AppState>,
) -> Result<SyncCycleSummaryDto, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "sync",
        "Handled trigger_sync IPC request.",
        move |app_state| app_state.core().trigger_sync(),
    )
    .await
}
