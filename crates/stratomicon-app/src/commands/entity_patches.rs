// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Fine-grained block- and field-oriented `.nom` entity patch IPC commands.

use tauri::State;

use crate::commands;
use crate::dto::{
    AppendBlockRequestDto, DeleteBlockRequestDto, EntityMutationResultDto,
    InsertBlockAfterRequestDto, MoveBlockRequestDto, RemoveEntityFieldRequestDto,
    SetEntityFieldRequestDto, UpdateBlockRequestDto,
};
use crate::ipc::{AppState, IpcError};

/// Handles the `append_block` IPC command.
#[tauri::command]
pub(crate) async fn append_block(
    request: AppendBlockRequestDto,
    state: State<'_, AppState>,
) -> Result<EntityMutationResultDto, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "nom",
        "Handled append_block IPC request.",
        move |app_state| app_state.core().append_block(request),
    )
    .await
}

/// Handles the `delete_block` IPC command.
#[tauri::command]
pub(crate) async fn delete_block(
    request: DeleteBlockRequestDto,
    state: State<'_, AppState>,
) -> Result<EntityMutationResultDto, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "nom",
        "Handled delete_block IPC request.",
        move |app_state| app_state.core().delete_block(request),
    )
    .await
}

/// Handles the `insert_block_after` IPC command.
#[tauri::command]
pub(crate) async fn insert_block_after(
    request: InsertBlockAfterRequestDto,
    state: State<'_, AppState>,
) -> Result<EntityMutationResultDto, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "nom",
        "Handled insert_block_after IPC request.",
        move |app_state| app_state.core().insert_block_after(request),
    )
    .await
}

/// Handles the `move_block` IPC command.
#[tauri::command]
pub(crate) async fn move_block(
    request: MoveBlockRequestDto,
    state: State<'_, AppState>,
) -> Result<EntityMutationResultDto, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "nom",
        "Handled move_block IPC request.",
        move |app_state| app_state.core().move_block(request),
    )
    .await
}

/// Handles the `remove_entity_field` IPC command.
#[tauri::command]
pub(crate) async fn remove_entity_field(
    request: RemoveEntityFieldRequestDto,
    state: State<'_, AppState>,
) -> Result<EntityMutationResultDto, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "nom",
        "Handled remove_entity_field IPC request.",
        move |app_state| app_state.core().remove_entity_field(request),
    )
    .await
}

/// Handles the `set_entity_field` IPC command.
#[tauri::command]
pub(crate) async fn set_entity_field(
    request: SetEntityFieldRequestDto,
    state: State<'_, AppState>,
) -> Result<EntityMutationResultDto, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "nom",
        "Handled set_entity_field IPC request.",
        move |app_state| app_state.core().set_entity_field(request),
    )
    .await
}

/// Handles the `update_block` IPC command.
#[tauri::command]
pub(crate) async fn update_block(
    request: UpdateBlockRequestDto,
    state: State<'_, AppState>,
) -> Result<EntityMutationResultDto, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "nom",
        "Handled update_block IPC request.",
        move |app_state| app_state.core().update_block(request),
    )
    .await
}
