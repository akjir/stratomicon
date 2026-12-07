// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Entity-blind `.nom` entity CRUD, active schema introspection, folder management,
//! and `SQLite` index rebuild HTTP routes.

use axum::body::Bytes;
use axum::extract::State;
use axum::http::Uri;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;
use stratomicon_protocol::{CreateEntityRequestDto, EntityFilterDto, NomFileDto};

use crate::error::ServerError;
use crate::security;
use crate::state::{run_blocking, ServerState};

use super::RelativePathBody;

/// Request wrapper for `POST /api/entities/create`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateEntityBody {
    request: CreateEntityRequestDto,
}

/// Request wrapper for `POST /api/folders/delete`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeleteFolderBody {
    #[serde(default)]
    recursive: bool,
    relative_path: String,
}

/// Request wrapper for `POST /api/entities/delete`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EntityIdBody {
    entity_id: String,
}

/// Request wrapper for `POST /api/entities/list`.
#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListEntitiesBody {
    #[serde(default)]
    filter: EntityFilterDto,
}

/// Request wrapper for `POST /api/entities/move`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MoveEntityBody {
    entity_id: String,
    new_relative_path: String,
}

/// Request wrapper for `POST /api/folders/move`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MoveFolderBody {
    new_relative_path: String,
    old_relative_path: String,
}

/// Request wrapper for `POST /api/plugins/folders/delete`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PluginDeleteFolderBody {
    plugin_id: String,
    #[serde(default)]
    recursive: bool,
    relative_path: String,
}

/// Request wrapper for `POST /api/plugins/folders/move`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PluginMoveFolderBody {
    new_relative_path: String,
    old_relative_path: String,
    plugin_id: String,
}

/// Request wrapper for `POST /api/plugins/folders/rename`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PluginRenameFolderBody {
    new_name: String,
    old_relative_path: String,
    plugin_id: String,
}

/// Request wrapper for `POST /api/folders/rename`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RenameFolderBody {
    new_name: String,
    old_relative_path: String,
}

/// Request wrapper for `POST /api/entities/save`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SaveEntityBody {
    file: NomFileDto,
}

/// Request wrapper for `POST /api/entities/save-raw`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SaveRawNomBody {
    entity_id: String,
    raw_source: String,
}

/// Request wrapper for `POST /api/entities/save-raw-file`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SaveRawNomFileBody {
    raw_source: String,
    relative_path: String,
}

/// Request wrapper for `POST /api/entities/validate-raw`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ValidateRawNomBody {
    raw_source: String,
    #[serde(default)]
    relative_path: Option<String>,
}

/// Builds the sub-router for entity, active schema, folder, and index HTTP endpoints.
pub(super) fn router() -> Router<ServerState> {
    Router::new()
        .route("/api/schema", get(handle_get_active_schema))
        .route("/api/entities/list", post(handle_list_entities))
        .route("/api/entities/create", post(handle_create_entity))
        .route("/api/entities/save", post(handle_save_entity))
        .route("/api/entities/save-raw", post(handle_save_raw_nom))
        .route(
            "/api/entities/save-raw-file",
            post(handle_save_raw_nom_file),
        )
        .route("/api/entities/validate-raw", post(handle_validate_raw_nom))
        .route("/api/entities/move", post(handle_move_entity))
        .route("/api/entities/delete", post(handle_delete_entity))
        .route("/api/entities/{entity_id}", get(handle_get_entity))
        .route("/api/folders", get(handle_list_folders))
        .route("/api/folders/create", post(handle_create_folder))
        .route("/api/folders/delete", post(handle_delete_folder))
        .route("/api/folders/move", post(handle_move_folder))
        .route("/api/folders/rename", post(handle_rename_folder))
        .route(
            "/api/plugins/folders/delete",
            post(handle_plugin_delete_folder),
        )
        .route("/api/plugins/folders/move", post(handle_plugin_move_folder))
        .route(
            "/api/plugins/folders/rename",
            post(handle_plugin_rename_folder),
        )
        .route("/api/index/rebuild", post(handle_rebuild_index))
}

/// Handles `POST /api/entities/create`.
async fn handle_create_entity(
    State(state): State<ServerState>,
    body: Bytes,
) -> Result<Response, ServerError> {
    let payload: CreateEntityBody = super::parse_json_body(&body)?;
    let detail = run_blocking(move || Ok(state.core().create_entity(payload.request)?)).await?;
    super::log_debug("transport", "Handled POST /api/entities/create.");
    Ok(Json(detail).into_response())
}

/// Handles `POST /api/folders/create`.
async fn handle_create_folder(
    State(state): State<ServerState>,
    body: Bytes,
) -> Result<Response, ServerError> {
    let payload: RelativePathBody = super::parse_json_body(&body)?;
    let folders =
        run_blocking(move || Ok(state.core().create_folder(&payload.relative_path)?)).await?;
    super::log_debug("transport", "Handled POST /api/folders/create.");
    Ok(Json(folders).into_response())
}

/// Handles `POST /api/entities/delete`.
async fn handle_delete_entity(
    State(state): State<ServerState>,
    body: Bytes,
) -> Result<Response, ServerError> {
    let payload: EntityIdBody = super::parse_json_body(&body)?;
    let index_stats =
        run_blocking(move || Ok(state.core().delete_entity(&payload.entity_id)?)).await?;
    super::log_debug("transport", "Handled POST /api/entities/delete.");
    Ok(Json(index_stats).into_response())
}

/// Handles `POST /api/folders/delete`.
async fn handle_delete_folder(
    State(state): State<ServerState>,
    body: Bytes,
) -> Result<Response, ServerError> {
    let payload: DeleteFolderBody = super::parse_json_body(&body)?;
    let deleted = run_blocking(move || {
        Ok(state
            .core()
            .delete_folder(&payload.relative_path, payload.recursive)?)
    })
    .await?;
    super::log_debug("transport", "Handled POST /api/folders/delete.");
    Ok(Json(deleted).into_response())
}

/// Handles `GET /api/schema`.
async fn handle_get_active_schema(
    State(state): State<ServerState>,
) -> Result<Response, ServerError> {
    let schema = run_blocking(move || Ok(state.core().get_active_schema()?)).await?;
    super::log_debug("transport", "Handled GET /api/schema.");
    Ok(Json(schema).into_response())
}

/// Handles `GET /api/entities/{entity_id}`.
async fn handle_get_entity(
    State(state): State<ServerState>,
    uri: Uri,
) -> Result<Response, ServerError> {
    let raw_entity_id = uri
        .path()
        .strip_prefix("/api/entities/")
        .ok_or(ServerError::InvalidPathSegment)?;
    let entity_id = security::percent_decode_single_segment(raw_entity_id)?;
    let detail = run_blocking(move || Ok(state.core().get_entity(&entity_id)?)).await?;
    super::log_debug("transport", "Handled GET /api/entities/{entity_id}.");
    Ok(Json(detail).into_response())
}

/// Handles `POST /api/entities/list`.
async fn handle_list_entities(
    State(state): State<ServerState>,
    body: Bytes,
) -> Result<Response, ServerError> {
    let payload: ListEntitiesBody = super::parse_optional_json_body(&body)?;
    let entities = run_blocking(move || Ok(state.core().list_entities(payload.filter)?)).await?;
    super::log_debug("index", "Handled POST /api/entities/list.");
    Ok(Json(entities).into_response())
}

/// Handles `GET /api/folders`.
async fn handle_list_folders(State(state): State<ServerState>) -> Result<Response, ServerError> {
    let folders = run_blocking(move || Ok(state.core().list_folders()?)).await?;
    super::log_debug("transport", "Handled GET /api/folders.");
    Ok(Json(folders).into_response())
}

/// Handles `POST /api/entities/move`.
async fn handle_move_entity(
    State(state): State<ServerState>,
    body: Bytes,
) -> Result<Response, ServerError> {
    let payload: MoveEntityBody = super::parse_json_body(&body)?;
    let detail = run_blocking(move || {
        Ok(state
            .core()
            .move_entity(&payload.entity_id, &payload.new_relative_path)?)
    })
    .await?;
    super::log_debug("transport", "Handled POST /api/entities/move.");
    Ok(Json(detail).into_response())
}

/// Handles `POST /api/folders/move`.
async fn handle_move_folder(
    State(state): State<ServerState>,
    body: Bytes,
) -> Result<Response, ServerError> {
    let payload: MoveFolderBody = super::parse_json_body(&body)?;
    let moved = run_blocking(move || {
        Ok(state
            .core()
            .move_folder(&payload.old_relative_path, &payload.new_relative_path)?)
    })
    .await?;
    super::log_debug("transport", "Handled POST /api/folders/move.");
    Ok(Json(moved).into_response())
}

/// Handles `POST /api/plugins/folders/delete`, enforcing plugin `file:write` permission.
async fn handle_plugin_delete_folder(
    State(state): State<ServerState>,
    body: Bytes,
) -> Result<Response, ServerError> {
    let payload: PluginDeleteFolderBody = super::parse_json_body(&body)?;
    let deleted = run_blocking(move || {
        Ok(state.core().plugin_delete_folder(
            &payload.plugin_id,
            &payload.relative_path,
            payload.recursive,
        )?)
    })
    .await?;
    super::log_debug("transport", "Handled POST /api/plugins/folders/delete.");
    Ok(Json(deleted).into_response())
}

/// Handles `POST /api/plugins/folders/move`, enforcing plugin `file:write` permission.
async fn handle_plugin_move_folder(
    State(state): State<ServerState>,
    body: Bytes,
) -> Result<Response, ServerError> {
    let payload: PluginMoveFolderBody = super::parse_json_body(&body)?;
    let moved = run_blocking(move || {
        Ok(state.core().plugin_move_folder(
            &payload.plugin_id,
            &payload.old_relative_path,
            &payload.new_relative_path,
        )?)
    })
    .await?;
    super::log_debug("transport", "Handled POST /api/plugins/folders/move.");
    Ok(Json(moved).into_response())
}

/// Handles `POST /api/plugins/folders/rename`, enforcing plugin `file:write` permission.
async fn handle_plugin_rename_folder(
    State(state): State<ServerState>,
    body: Bytes,
) -> Result<Response, ServerError> {
    let payload: PluginRenameFolderBody = super::parse_json_body(&body)?;
    let renamed = run_blocking(move || {
        Ok(state.core().plugin_rename_folder(
            &payload.plugin_id,
            &payload.old_relative_path,
            &payload.new_name,
        )?)
    })
    .await?;
    super::log_debug("transport", "Handled POST /api/plugins/folders/rename.");
    Ok(Json(renamed).into_response())
}

/// Handles `POST /api/index/rebuild`.
async fn handle_rebuild_index(State(state): State<ServerState>) -> Result<Response, ServerError> {
    let index_stats = run_blocking(move || Ok(state.core().rebuild_index()?)).await?;
    super::log_debug("index", "Handled POST /api/index/rebuild.");
    Ok(Json(index_stats).into_response())
}

/// Handles `POST /api/folders/rename`.
async fn handle_rename_folder(
    State(state): State<ServerState>,
    body: Bytes,
) -> Result<Response, ServerError> {
    let payload: RenameFolderBody = super::parse_json_body(&body)?;
    let renamed = run_blocking(move || {
        Ok(state
            .core()
            .rename_folder(&payload.old_relative_path, &payload.new_name)?)
    })
    .await?;
    super::log_debug("transport", "Handled POST /api/folders/rename.");
    Ok(Json(renamed).into_response())
}

/// Handles `POST /api/entities/save`.
async fn handle_save_entity(
    State(state): State<ServerState>,
    body: Bytes,
) -> Result<Response, ServerError> {
    let payload: SaveEntityBody = super::parse_json_body(&body)?;
    let detail = run_blocking(move || Ok(state.core().save_entity(payload.file)?)).await?;
    super::log_debug("transport", "Handled POST /api/entities/save.");
    Ok(Json(detail).into_response())
}

/// Handles `POST /api/entities/save-raw`.
async fn handle_save_raw_nom(
    State(state): State<ServerState>,
    body: Bytes,
) -> Result<Response, ServerError> {
    let payload: SaveRawNomBody = super::parse_json_body(&body)?;
    let detail = run_blocking(move || {
        Ok(state
            .core()
            .save_raw_nom(&payload.entity_id, &payload.raw_source)?)
    })
    .await?;
    super::log_debug("nom", "Handled POST /api/entities/save-raw.");
    Ok(Json(detail).into_response())
}

/// Handles `POST /api/entities/save-raw-file`, allowing Layer 1 invalid `.nom` saves with diagnostics.
async fn handle_save_raw_nom_file(
    State(state): State<ServerState>,
    body: Bytes,
) -> Result<Response, ServerError> {
    let payload: SaveRawNomFileBody = super::parse_json_body(&body)?;
    let outcome = run_blocking(move || {
        Ok(state
            .core()
            .save_raw_nom_file(&payload.relative_path, &payload.raw_source)?)
    })
    .await?;
    super::log_debug("nom", "Handled POST /api/entities/save-raw-file.");
    Ok(Json(outcome).into_response())
}

/// Handles `POST /api/entities/validate-raw`.
async fn handle_validate_raw_nom(
    State(state): State<ServerState>,
    body: Bytes,
) -> Result<Response, ServerError> {
    let payload: ValidateRawNomBody = super::parse_json_body(&body)?;
    let validation = run_blocking(move || {
        Ok(state
            .core()
            .validate_raw_nom(payload.relative_path.as_deref(), &payload.raw_source)?)
    })
    .await?;
    super::log_debug("nom", "Handled POST /api/entities/validate-raw.");
    Ok(Json(validation).into_response())
}
