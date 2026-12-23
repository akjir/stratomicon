// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Bounded change group lifecycle, inspection, and cooperative cancellation IPC commands.

use tauri::State;

use crate::commands;
use crate::dto::{BeginChangeGroupRequestDto, ChangeGroupSummaryDto};
use crate::ipc::{AppState, IpcError};

/// Handles the `begin_change_group` IPC command.
#[tauri::command]
pub(crate) async fn begin_change_group(
    request: BeginChangeGroupRequestDto,
    state: State<'_, AppState>,
) -> Result<ChangeGroupSummaryDto, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "vault",
        "Handled begin_change_group IPC request.",
        move |app_state| app_state.core().begin_change_group(request),
    )
    .await
}

/// Handles the `cancel_change_group` IPC command.
#[tauri::command]
pub(crate) async fn cancel_change_group(
    change_group_id: String,
    reason: Option<String>,
    state: State<'_, AppState>,
) -> Result<ChangeGroupSummaryDto, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "vault",
        "Handled cancel_change_group IPC request.",
        move |app_state| {
            app_state
                .core()
                .cancel_change_group(&change_group_id, reason.as_deref())
        },
    )
    .await
}

/// Handles the `finish_change_group` IPC command.
#[tauri::command]
pub(crate) async fn finish_change_group(
    change_group_id: String,
    state: State<'_, AppState>,
) -> Result<ChangeGroupSummaryDto, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "vault",
        "Handled finish_change_group IPC request.",
        move |app_state| app_state.core().finish_change_group(&change_group_id),
    )
    .await
}

/// Handles the `get_change_group` IPC command.
#[tauri::command]
pub(crate) async fn get_change_group(
    change_group_id: String,
    state: State<'_, AppState>,
) -> Result<ChangeGroupSummaryDto, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "vault",
        "Handled get_change_group IPC request.",
        move |app_state| app_state.core().get_change_group(&change_group_id),
    )
    .await
}
