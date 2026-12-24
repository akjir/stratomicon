// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Persistent synchronization conflict inspection and OCC-protected resolution IPC commands
//! (`list_sync_conflicts`, `get_sync_conflict`, `resolve_sync_conflict`).

use tauri::State;

use crate::commands;
use crate::dto::{
    ResolveSyncConflictRequestDto, ResolveSyncConflictResultDto, SyncConflictDetailDto,
    SyncConflictReportDto,
};
use crate::ipc::{AppState, IpcError};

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
