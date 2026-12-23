// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Local device-only document version history IPC commands (`list_document_history`,
//! `get_history_snapshot`, `restore_document_version`, `purge_document_history`,
//! `purge_vault_history`).

use tauri::State;

use crate::commands;
use crate::dto::{
    DocumentHistoryListDto, HistorySnapshotDto, ListDocumentHistoryRequestDto,
    PurgeDocumentHistoryRequestDto, PurgeHistoryResultDto, RestoreDocumentVersionRequestDto,
    RestoreDocumentVersionResultDto,
};
use crate::ipc::{AppState, IpcError};

/// Handles the `get_history_snapshot` IPC command.
#[tauri::command]
pub(crate) async fn get_history_snapshot(
    entry_id: String,
    state: State<'_, AppState>,
) -> Result<HistorySnapshotDto, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "vault",
        "Handled get_history_snapshot IPC request.",
        move |app_state| app_state.core().get_history_snapshot(&entry_id),
    )
    .await
}

/// Handles the `list_document_history` IPC command.
#[tauri::command]
pub(crate) async fn list_document_history(
    request: Option<ListDocumentHistoryRequestDto>,
    state: State<'_, AppState>,
) -> Result<DocumentHistoryListDto, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "vault",
        "Handled list_document_history IPC request.",
        move |app_state| {
            app_state
                .core()
                .list_document_history(request.unwrap_or_default())
        },
    )
    .await
}

/// Handles the `purge_document_history` IPC command.
#[tauri::command]
pub(crate) async fn purge_document_history(
    request: PurgeDocumentHistoryRequestDto,
    state: State<'_, AppState>,
) -> Result<PurgeHistoryResultDto, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "vault",
        "Handled purge_document_history IPC request.",
        move |app_state| app_state.core().purge_document_history(request),
    )
    .await
}

/// Handles the `purge_vault_history` IPC command.
#[tauri::command]
pub(crate) async fn purge_vault_history(
    state: State<'_, AppState>,
) -> Result<PurgeHistoryResultDto, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "vault",
        "Handled purge_vault_history IPC request.",
        move |app_state| app_state.core().purge_vault_history(),
    )
    .await
}

/// Handles the `restore_document_version` IPC command.
#[tauri::command]
pub(crate) async fn restore_document_version(
    request: RestoreDocumentVersionRequestDto,
    state: State<'_, AppState>,
) -> Result<RestoreDocumentVersionResultDto, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "vault",
        "Handled restore_document_version IPC request.",
        move |app_state| app_state.core().restore_document_version(request),
    )
    .await
}
