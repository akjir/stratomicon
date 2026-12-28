// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Entity-blind `.nom` entity, active schema introspection, folder, and index management IPC commands.

use tauri::ipc::Response;
use tauri::State;

use crate::commands;
use crate::dto::{
    CreateEntityRequestDto, EntityFilterDto, LinkGraphRequestDto, NomFileDto, VaultQueryDto,
};
use crate::ipc::{AppState, IpcError};

/// Handles the `create_entity` IPC command.
#[tauri::command]
pub(crate) async fn create_entity(
    request: CreateEntityRequestDto,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "vault",
        "Handled create_entity IPC request.",
        move |app_state| app_state.core().create_entity(request),
    )
    .await
}

/// Handles the `create_folder` IPC command.
#[tauri::command]
pub(crate) async fn create_folder(
    relative_path: String,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "vault",
        "Handled create_folder IPC request.",
        move |app_state| app_state.core().create_folder(&relative_path),
    )
    .await
}

/// Handles the `delete_entity` IPC command.
#[tauri::command]
pub(crate) async fn delete_entity(
    entity_id: String,
    expected_revision: Option<String>,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "vault",
        "Handled delete_entity IPC request.",
        move |app_state| {
            app_state
                .core()
                .delete_entity(&entity_id, expected_revision.as_deref())
        },
    )
    .await
}

/// Handles the `delete_folder` IPC command.
#[tauri::command]
pub(crate) async fn delete_folder(
    relative_path: String,
    recursive: bool,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "vault",
        "Handled delete_folder IPC request.",
        move |app_state| app_state.core().delete_folder(&relative_path, recursive),
    )
    .await
}

/// Handles the `get_active_schema` IPC command.
#[tauri::command]
pub(crate) async fn get_active_schema(state: State<'_, AppState>) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "vault",
        "Handled get_active_schema IPC request.",
        |app_state| app_state.core().get_active_schema(),
    )
    .await
}

/// Handles the `get_entity` IPC command.
#[tauri::command]
pub(crate) async fn get_entity(
    entity_id: String,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "vault",
        "Handled get_entity IPC request.",
        move |app_state| app_state.core().get_entity(&entity_id),
    )
    .await
}

/// Handles the `get_index_health` IPC command.
#[tauri::command]
pub(crate) async fn get_index_health(state: State<'_, AppState>) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "index",
        "Handled get_index_health IPC request.",
        |app_state| app_state.core().get_index_health(),
    )
    .await
}

/// Handles the `get_link_graph` IPC command returning the global or local `N`-hop vault link graph.
#[tauri::command]
pub(crate) async fn get_link_graph(
    request: Option<LinkGraphRequestDto>,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "index",
        "Handled get_link_graph IPC request.",
        move |app_state| app_state.core().get_link_graph(request.unwrap_or_default()),
    )
    .await
}

/// Handles the `list_entities` IPC command.
#[tauri::command]
pub(crate) async fn list_entities(
    filter: Option<EntityFilterDto>,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "index",
        "Handled list_entities IPC request.",
        move |app_state| app_state.core().list_entities(filter.unwrap_or_default()),
    )
    .await
}

/// Handles the `list_entities_page` IPC command returning paginated entities and metadata.
#[tauri::command]
pub(crate) async fn list_entities_page(
    filter: Option<EntityFilterDto>,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "index",
        "Handled list_entities_page IPC request.",
        move |app_state| {
            app_state
                .core()
                .list_entities_page(filter.unwrap_or_default())
        },
    )
    .await
}

/// Handles the `list_folders` IPC command.
#[tauri::command]
pub(crate) async fn list_folders(state: State<'_, AppState>) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "vault",
        "Handled list_folders IPC request.",
        |app_state| app_state.core().list_folders(),
    )
    .await
}

/// Handles the `move_entity` IPC command.
#[tauri::command]
pub(crate) async fn move_entity(
    entity_id: String,
    new_relative_path: String,
    expected_revision: Option<String>,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "vault",
        "Handled move_entity IPC request.",
        move |app_state| {
            app_state.core().move_entity(
                &entity_id,
                &new_relative_path,
                expected_revision.as_deref(),
            )
        },
    )
    .await
}

/// Handles the `copy_folder` IPC command.
#[tauri::command]
pub(crate) async fn copy_folder(
    source_relative_path: String,
    target_relative_path: String,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "vault",
        "Handled copy_folder IPC request.",
        move |app_state| {
            app_state
                .core()
                .copy_folder(&source_relative_path, &target_relative_path)
        },
    )
    .await
}

/// Handles the `move_folder` IPC command.
#[tauri::command]
pub(crate) async fn move_folder(
    old_relative_path: String,
    new_relative_path: String,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "vault",
        "Handled move_folder IPC request.",
        move |app_state| {
            app_state
                .core()
                .move_folder(&old_relative_path, &new_relative_path)
        },
    )
    .await
}

/// Handles the `plugin_copy_folder` IPC command enforcing plugin `file:write` permission.
#[tauri::command]
pub(crate) async fn plugin_copy_folder(
    plugin_id: String,
    source_relative_path: String,
    target_relative_path: String,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "vault",
        "Handled plugin_copy_folder IPC request.",
        move |app_state| {
            app_state.core().plugin_copy_folder(
                &plugin_id,
                &source_relative_path,
                &target_relative_path,
            )
        },
    )
    .await
}

/// Handles the `plugin_delete_folder` IPC command enforcing plugin `file:write` permission.
#[tauri::command]
pub(crate) async fn plugin_delete_folder(
    plugin_id: String,
    relative_path: String,
    recursive: bool,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "vault",
        "Handled plugin_delete_folder IPC request.",
        move |app_state| {
            app_state
                .core()
                .plugin_delete_folder(&plugin_id, &relative_path, recursive)
        },
    )
    .await
}

/// Handles the `plugin_move_folder` IPC command enforcing plugin `file:write` permission.
#[tauri::command]
pub(crate) async fn plugin_move_folder(
    plugin_id: String,
    old_relative_path: String,
    new_relative_path: String,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "vault",
        "Handled plugin_move_folder IPC request.",
        move |app_state| {
            app_state
                .core()
                .plugin_move_folder(&plugin_id, &old_relative_path, &new_relative_path)
        },
    )
    .await
}

/// Handles the `plugin_rename_folder` IPC command enforcing plugin `file:write` permission.
#[tauri::command]
pub(crate) async fn plugin_rename_folder(
    plugin_id: String,
    old_relative_path: String,
    new_name: String,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "vault",
        "Handled plugin_rename_folder IPC request.",
        move |app_state| {
            app_state
                .core()
                .plugin_rename_folder(&plugin_id, &old_relative_path, &new_name)
        },
    )
    .await
}

/// Handles the `query_vault` IPC command executing a declarative, schema-aware vault query.
#[tauri::command]
pub(crate) async fn query_vault(
    query: Option<VaultQueryDto>,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "index",
        "Handled query_vault IPC request.",
        move |app_state| app_state.core().query_vault(query.unwrap_or_default()),
    )
    .await
}

/// Handles the `rebuild_index` IPC command.
#[tauri::command]
pub(crate) async fn rebuild_index(state: State<'_, AppState>) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "index",
        "Handled rebuild_index IPC request.",
        |app_state| app_state.core().rebuild_index(),
    )
    .await
}

/// Handles the `rename_folder` IPC command.
#[tauri::command]
pub(crate) async fn rename_folder(
    old_relative_path: String,
    new_name: String,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "vault",
        "Handled rename_folder IPC request.",
        move |app_state| {
            app_state
                .core()
                .rename_folder(&old_relative_path, &new_name)
        },
    )
    .await
}

/// Handles the `repair_index` IPC command.
#[tauri::command]
pub(crate) async fn repair_index(
    force_rebuild: Option<bool>,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    let force = force_rebuild.unwrap_or(false);
    commands::run_blocking_ipc(
        state.inner(),
        "index",
        "Handled repair_index IPC request.",
        move |app_state| app_state.core().repair_index(force),
    )
    .await
}

/// Handles the `save_entity` IPC command.
#[tauri::command]
pub(crate) async fn save_entity(
    file: NomFileDto,
    expected_revision: String,
    change_group_id: Option<String>,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "vault",
        "Handled save_entity IPC request.",
        move |app_state| {
            app_state.core().save_entity_in_group(
                file,
                &expected_revision,
                change_group_id.as_deref(),
            )
        },
    )
    .await
}

/// Handles the `save_raw_nom` IPC command.
#[tauri::command]
pub(crate) async fn save_raw_nom(
    entity_id: String,
    raw_source: String,
    expected_revision: String,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "nom",
        "Handled save_raw_nom IPC request.",
        move |app_state| {
            app_state
                .core()
                .save_raw_nom(&entity_id, &raw_source, &expected_revision)
        },
    )
    .await
}

/// Handles the `save_raw_nom_file` IPC command, allowing Layer 1 invalid `.nom` persistence with diagnostics.
#[tauri::command]
pub(crate) async fn save_raw_nom_file(
    relative_path: String,
    raw_source: String,
    expected_revision: String,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "nom",
        "Handled save_raw_nom_file IPC request.",
        move |app_state| {
            app_state
                .core()
                .save_raw_nom_file(&relative_path, &raw_source, &expected_revision)
        },
    )
    .await
}

/// Handles the `validate_raw_nom` IPC command without writing to disk.
#[tauri::command]
pub(crate) async fn validate_raw_nom(
    relative_path: Option<String>,
    raw_source: String,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "nom",
        "Handled validate_raw_nom IPC request.",
        move |app_state| {
            app_state
                .core()
                .validate_raw_nom(relative_path.as_deref(), &raw_source)
        },
    )
    .await
}
