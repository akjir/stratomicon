// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Document, folder, and index management IPC commands.

use tauri::State;

use crate::commands;
use crate::dto::{
    CreateDocumentRequestDto, DocumentDetailDto, DocumentFilterDto, DocumentSummaryDto,
    IndexStatsDto, NomDocumentDto, RawNomSaveResultDto, RawNomValidationDto, RenamedFolderDto,
};
use crate::ipc::{AppState, IpcError};

/// Handles the `create_document` IPC command.
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn create_document(
    request: CreateDocumentRequestDto,
    state: State<'_, AppState>,
) -> Result<DocumentDetailDto, IpcError> {
    let response = state.create_document(request)?;
    commands::log_debug("vault", "Handled create_document IPC request.");
    Ok(response)
}

/// Handles the `create_folder` IPC command.
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn create_folder(
    relative_path: &str,
    state: State<'_, AppState>,
) -> Result<Vec<String>, IpcError> {
    let response = state.create_folder(relative_path)?;
    commands::log_debug("vault", "Handled create_folder IPC request.");
    Ok(response)
}

/// Handles the `delete_document` IPC command.
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn delete_document(
    document_id: &str,
    state: State<'_, AppState>,
) -> Result<IndexStatsDto, IpcError> {
    let response = state.delete_document(document_id)?;
    commands::log_debug("vault", "Handled delete_document IPC request.");
    Ok(response)
}

/// Handles the `get_document` IPC command.
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn get_document(
    document_id: &str,
    state: State<'_, AppState>,
) -> Result<DocumentDetailDto, IpcError> {
    let response = state.get_document(document_id)?;
    commands::log_debug("vault", "Handled get_document IPC request.");
    Ok(response)
}

/// Handles the `list_documents` IPC command.
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn list_documents(
    filter: Option<DocumentFilterDto>,
    state: State<'_, AppState>,
) -> Result<Vec<DocumentSummaryDto>, IpcError> {
    let response = state.list_documents(filter.unwrap_or_default())?;
    commands::log_debug("index", "Handled list_documents IPC request.");
    Ok(response)
}

/// Handles the `list_folders` IPC command.
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn list_folders(state: State<'_, AppState>) -> Result<Vec<String>, IpcError> {
    let response = state.list_folders()?;
    commands::log_debug("vault", "Handled list_folders IPC request.");
    Ok(response)
}

/// Handles the `move_document` IPC command.
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn move_document(
    document_id: &str,
    new_relative_path: &str,
    state: State<'_, AppState>,
) -> Result<DocumentDetailDto, IpcError> {
    let response = state.move_document(document_id, new_relative_path)?;
    commands::log_debug("vault", "Handled move_document IPC request.");
    Ok(response)
}

/// Handles the `plugin_rename_folder` IPC command enforcing plugin `file:write` permission.
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn plugin_rename_folder(
    plugin_id: &str,
    old_relative_path: &str,
    new_name: &str,
    state: State<'_, AppState>,
) -> Result<RenamedFolderDto, IpcError> {
    let response = state.plugin_rename_folder(plugin_id, old_relative_path, new_name)?;
    commands::log_debug("vault", "Handled plugin_rename_folder IPC request.");
    Ok(response)
}

/// Handles the `rebuild_index` IPC command.
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn rebuild_index(state: State<'_, AppState>) -> Result<IndexStatsDto, IpcError> {
    let response = state.rebuild_index()?;
    commands::log_debug("index", "Handled rebuild_index IPC request.");
    Ok(response)
}

/// Handles the `rename_folder` IPC command.
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn rename_folder(
    old_relative_path: &str,
    new_name: &str,
    state: State<'_, AppState>,
) -> Result<RenamedFolderDto, IpcError> {
    let response = state.rename_folder(old_relative_path, new_name)?;
    commands::log_debug("vault", "Handled rename_folder IPC request.");
    Ok(response)
}

/// Handles the `save_document` IPC command.
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn save_document(
    document: NomDocumentDto,
    state: State<'_, AppState>,
) -> Result<DocumentDetailDto, IpcError> {
    let response = state.save_document(document)?;
    commands::log_debug("vault", "Handled save_document IPC request.");
    Ok(response)
}

/// Handles the `save_raw_nom` IPC command.
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn save_raw_nom(
    document_id: &str,
    raw_source: &str,
    state: State<'_, AppState>,
) -> Result<DocumentDetailDto, IpcError> {
    let response = state.save_raw_nom(document_id, raw_source)?;
    commands::log_debug("nom", "Handled save_raw_nom IPC request.");
    Ok(response)
}

/// Handles the `save_raw_nom_file` IPC command, allowing faulty `.nom` persistence with diagnostics.
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn save_raw_nom_file(
    relative_path: &str,
    raw_source: &str,
    state: State<'_, AppState>,
) -> Result<RawNomSaveResultDto, IpcError> {
    let response = state.save_raw_nom_file(relative_path, raw_source)?;
    commands::log_debug("nom", "Handled save_raw_nom_file IPC request.");
    Ok(response)
}

/// Handles the `validate_raw_nom` IPC command without writing to disk.
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn validate_raw_nom(
    relative_path: Option<String>,
    raw_source: &str,
    state: State<'_, AppState>,
) -> Result<RawNomValidationDto, IpcError> {
    let response = state.validate_raw_nom(relative_path.as_deref(), raw_source)?;
    commands::log_debug("nom", "Handled validate_raw_nom IPC request.");
    Ok(response)
}
