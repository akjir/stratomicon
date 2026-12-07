// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Entity-blind `.nom` entity, active schema introspection, folder, and index management IPC commands.

use tauri::State;

use crate::commands;
use crate::dto::{
    ActiveSchemaDto, CreateEntityRequestDto, DeletedFolderDto, EntityDetailDto, EntityFilterDto,
    EntitySummaryDto, IndexStatsDto, NomFileDto, RawNomSaveResultDto, RawNomValidationDto,
    RenamedFolderDto,
};
use crate::ipc::{AppState, IpcError};

/// Handles the `create_entity` IPC command.
#[tauri::command]
pub(crate) async fn create_entity(
    request: CreateEntityRequestDto,
    state: State<'_, AppState>,
) -> Result<EntityDetailDto, IpcError> {
    let app_state = state.inner().clone();
    let response = tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .create_entity(request)
            .map_err(IpcError::from)
    })
    .await
    .map_err(|_| IpcError::StateUnavailable)??;
    commands::log_debug("vault", "Handled create_entity IPC request.");
    Ok(response)
}

/// Handles the `create_folder` IPC command.
#[tauri::command]
pub(crate) async fn create_folder(
    relative_path: String,
    state: State<'_, AppState>,
) -> Result<Vec<String>, IpcError> {
    let app_state = state.inner().clone();
    let response = tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .create_folder(&relative_path)
            .map_err(IpcError::from)
    })
    .await
    .map_err(|_| IpcError::StateUnavailable)??;
    commands::log_debug("vault", "Handled create_folder IPC request.");
    Ok(response)
}

/// Handles the `delete_entity` IPC command.
#[tauri::command]
pub(crate) async fn delete_entity(
    entity_id: String,
    state: State<'_, AppState>,
) -> Result<IndexStatsDto, IpcError> {
    let app_state = state.inner().clone();
    let response = tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .delete_entity(&entity_id)
            .map_err(IpcError::from)
    })
    .await
    .map_err(|_| IpcError::StateUnavailable)??;
    commands::log_debug("vault", "Handled delete_entity IPC request.");
    Ok(response)
}

/// Handles the `delete_folder` IPC command.
#[tauri::command]
pub(crate) async fn delete_folder(
    relative_path: String,
    recursive: bool,
    state: State<'_, AppState>,
) -> Result<DeletedFolderDto, IpcError> {
    let app_state = state.inner().clone();
    let response = tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .delete_folder(&relative_path, recursive)
            .map_err(IpcError::from)
    })
    .await
    .map_err(|_| IpcError::StateUnavailable)??;
    commands::log_debug("vault", "Handled delete_folder IPC request.");
    Ok(response)
}

/// Handles the `get_active_schema` IPC command.
#[tauri::command]
pub(crate) async fn get_active_schema(
    state: State<'_, AppState>,
) -> Result<ActiveSchemaDto, IpcError> {
    let app_state = state.inner().clone();
    let response = tauri::async_runtime::spawn_blocking(move || {
        app_state.core().get_active_schema().map_err(IpcError::from)
    })
    .await
    .map_err(|_| IpcError::StateUnavailable)??;
    commands::log_debug("vault", "Handled get_active_schema IPC request.");
    Ok(response)
}

/// Handles the `get_entity` IPC command.
#[tauri::command]
pub(crate) async fn get_entity(
    entity_id: String,
    state: State<'_, AppState>,
) -> Result<EntityDetailDto, IpcError> {
    let app_state = state.inner().clone();
    let response = tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .get_entity(&entity_id)
            .map_err(IpcError::from)
    })
    .await
    .map_err(|_| IpcError::StateUnavailable)??;
    commands::log_debug("vault", "Handled get_entity IPC request.");
    Ok(response)
}

/// Handles the `list_entities` IPC command.
#[tauri::command]
pub(crate) async fn list_entities(
    filter: Option<EntityFilterDto>,
    state: State<'_, AppState>,
) -> Result<Vec<EntitySummaryDto>, IpcError> {
    let app_state = state.inner().clone();
    let response = tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .list_entities(filter.unwrap_or_default())
            .map_err(IpcError::from)
    })
    .await
    .map_err(|_| IpcError::StateUnavailable)??;
    commands::log_debug("index", "Handled list_entities IPC request.");
    Ok(response)
}

/// Handles the `list_folders` IPC command.
#[tauri::command]
pub(crate) async fn list_folders(state: State<'_, AppState>) -> Result<Vec<String>, IpcError> {
    let app_state = state.inner().clone();
    let response = tauri::async_runtime::spawn_blocking(move || {
        app_state.core().list_folders().map_err(IpcError::from)
    })
    .await
    .map_err(|_| IpcError::StateUnavailable)??;
    commands::log_debug("vault", "Handled list_folders IPC request.");
    Ok(response)
}

/// Handles the `move_entity` IPC command.
#[tauri::command]
pub(crate) async fn move_entity(
    entity_id: String,
    new_relative_path: String,
    state: State<'_, AppState>,
) -> Result<EntityDetailDto, IpcError> {
    let app_state = state.inner().clone();
    let response = tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .move_entity(&entity_id, &new_relative_path)
            .map_err(IpcError::from)
    })
    .await
    .map_err(|_| IpcError::StateUnavailable)??;
    commands::log_debug("vault", "Handled move_entity IPC request.");
    Ok(response)
}

/// Handles the `move_folder` IPC command.
#[tauri::command]
pub(crate) async fn move_folder(
    old_relative_path: String,
    new_relative_path: String,
    state: State<'_, AppState>,
) -> Result<RenamedFolderDto, IpcError> {
    let app_state = state.inner().clone();
    let response = tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .move_folder(&old_relative_path, &new_relative_path)
            .map_err(IpcError::from)
    })
    .await
    .map_err(|_| IpcError::StateUnavailable)??;
    commands::log_debug("vault", "Handled move_folder IPC request.");
    Ok(response)
}

/// Handles the `plugin_delete_folder` IPC command enforcing plugin `file:write` permission.
#[tauri::command]
pub(crate) async fn plugin_delete_folder(
    plugin_id: String,
    relative_path: String,
    recursive: bool,
    state: State<'_, AppState>,
) -> Result<DeletedFolderDto, IpcError> {
    let app_state = state.inner().clone();
    let response = tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .plugin_delete_folder(&plugin_id, &relative_path, recursive)
            .map_err(IpcError::from)
    })
    .await
    .map_err(|_| IpcError::StateUnavailable)??;
    commands::log_debug("vault", "Handled plugin_delete_folder IPC request.");
    Ok(response)
}

/// Handles the `plugin_move_folder` IPC command enforcing plugin `file:write` permission.
#[tauri::command]
pub(crate) async fn plugin_move_folder(
    plugin_id: String,
    old_relative_path: String,
    new_relative_path: String,
    state: State<'_, AppState>,
) -> Result<RenamedFolderDto, IpcError> {
    let app_state = state.inner().clone();
    let response = tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .plugin_move_folder(&plugin_id, &old_relative_path, &new_relative_path)
            .map_err(IpcError::from)
    })
    .await
    .map_err(|_| IpcError::StateUnavailable)??;
    commands::log_debug("vault", "Handled plugin_move_folder IPC request.");
    Ok(response)
}

/// Handles the `plugin_rename_folder` IPC command enforcing plugin `file:write` permission.
#[tauri::command]
pub(crate) async fn plugin_rename_folder(
    plugin_id: String,
    old_relative_path: String,
    new_name: String,
    state: State<'_, AppState>,
) -> Result<RenamedFolderDto, IpcError> {
    let app_state = state.inner().clone();
    let response = tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .plugin_rename_folder(&plugin_id, &old_relative_path, &new_name)
            .map_err(IpcError::from)
    })
    .await
    .map_err(|_| IpcError::StateUnavailable)??;
    commands::log_debug("vault", "Handled plugin_rename_folder IPC request.");
    Ok(response)
}

/// Handles the `rebuild_index` IPC command.
#[tauri::command]
pub(crate) async fn rebuild_index(state: State<'_, AppState>) -> Result<IndexStatsDto, IpcError> {
    let app_state = state.inner().clone();
    let response = tauri::async_runtime::spawn_blocking(move || {
        app_state.core().rebuild_index().map_err(IpcError::from)
    })
    .await
    .map_err(|_| IpcError::StateUnavailable)??;
    commands::log_debug("index", "Handled rebuild_index IPC request.");
    Ok(response)
}

/// Handles the `rename_folder` IPC command.
#[tauri::command]
pub(crate) async fn rename_folder(
    old_relative_path: String,
    new_name: String,
    state: State<'_, AppState>,
) -> Result<RenamedFolderDto, IpcError> {
    let app_state = state.inner().clone();
    let response = tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .rename_folder(&old_relative_path, &new_name)
            .map_err(IpcError::from)
    })
    .await
    .map_err(|_| IpcError::StateUnavailable)??;
    commands::log_debug("vault", "Handled rename_folder IPC request.");
    Ok(response)
}

/// Handles the `save_entity` IPC command.
#[tauri::command]
pub(crate) async fn save_entity(
    file: NomFileDto,
    state: State<'_, AppState>,
) -> Result<EntityDetailDto, IpcError> {
    let app_state = state.inner().clone();
    let response = tauri::async_runtime::spawn_blocking(move || {
        app_state.core().save_entity(file).map_err(IpcError::from)
    })
    .await
    .map_err(|_| IpcError::StateUnavailable)??;
    commands::log_debug("vault", "Handled save_entity IPC request.");
    Ok(response)
}

/// Handles the `save_raw_nom` IPC command.
#[tauri::command]
pub(crate) async fn save_raw_nom(
    entity_id: String,
    raw_source: String,
    state: State<'_, AppState>,
) -> Result<EntityDetailDto, IpcError> {
    let app_state = state.inner().clone();
    let response = tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .save_raw_nom(&entity_id, &raw_source)
            .map_err(IpcError::from)
    })
    .await
    .map_err(|_| IpcError::StateUnavailable)??;
    commands::log_debug("nom", "Handled save_raw_nom IPC request.");
    Ok(response)
}

/// Handles the `save_raw_nom_file` IPC command, allowing Layer 1 invalid `.nom` persistence with diagnostics.
#[tauri::command]
pub(crate) async fn save_raw_nom_file(
    relative_path: String,
    raw_source: String,
    state: State<'_, AppState>,
) -> Result<RawNomSaveResultDto, IpcError> {
    let app_state = state.inner().clone();
    let response = tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .save_raw_nom_file(&relative_path, &raw_source)
            .map_err(IpcError::from)
    })
    .await
    .map_err(|_| IpcError::StateUnavailable)??;
    commands::log_debug("nom", "Handled save_raw_nom_file IPC request.");
    Ok(response)
}

/// Handles the `validate_raw_nom` IPC command without writing to disk.
#[tauri::command]
pub(crate) async fn validate_raw_nom(
    relative_path: Option<String>,
    raw_source: String,
    state: State<'_, AppState>,
) -> Result<RawNomValidationDto, IpcError> {
    let app_state = state.inner().clone();
    let response = tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .validate_raw_nom(relative_path.as_deref(), &raw_source)
            .map_err(IpcError::from)
    })
    .await
    .map_err(|_| IpcError::StateUnavailable)??;
    commands::log_debug("nom", "Handled validate_raw_nom IPC request.");
    Ok(response)
}
