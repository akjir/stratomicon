// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Device-local custom radial context menu IPC commands.

use tauri::ipc::Response;
use tauri::State;

use crate::commands;
use crate::dto::ContextMenusConfigDto;
use crate::ipc::{AppState, IpcError};

/// Handles the `get_context_menus` IPC command.
#[tauri::command]
pub(crate) async fn get_context_menus(state: State<'_, AppState>) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "core",
        "Handled get_context_menus IPC request.",
        |app_state| app_state.core().get_context_menus(),
    )
    .await
}

/// Handles the `reset_context_menus` IPC command.
#[tauri::command]
pub(crate) async fn reset_context_menus(state: State<'_, AppState>) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "core",
        "Handled reset_context_menus IPC request.",
        |app_state| app_state.core().reset_context_menus(),
    )
    .await
}

/// Handles the `save_context_menus` IPC command.
#[tauri::command]
pub(crate) async fn save_context_menus(
    config: ContextMenusConfigDto,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "core",
        "Handled save_context_menus IPC request.",
        move |app_state| app_state.core().save_context_menus(config),
    )
    .await
}
