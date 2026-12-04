// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Document CRUD, folder management, and `SQLite` index rebuild HTTP routes.

use axum::body::Bytes;
use axum::extract::State;
use axum::http::Uri;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;

use crate::dto::{CreateDocumentRequestDto, DocumentFilterDto, NomDocumentDto};
use crate::error::ServerError;
use crate::http::RelativePathBody;
use crate::security;
use crate::state::ServerState;

/// Request wrapper for `POST /api/documents/create`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateDocumentBody {
    request: CreateDocumentRequestDto,
}

/// Request wrapper for `POST /api/documents/delete`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DocumentIdBody {
    document_id: String,
}

/// Request wrapper for `POST /api/documents/list`.
#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListDocumentsBody {
    #[serde(default)]
    filter: DocumentFilterDto,
}

/// Request wrapper for `POST /api/documents/move`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MoveDocumentBody {
    document_id: String,
    new_relative_path: String,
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

/// Request wrapper for `POST /api/documents/save`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SaveDocumentBody {
    document: NomDocumentDto,
}

/// Request wrapper for `POST /api/documents/save-raw`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SaveRawNomBody {
    document_id: String,
    raw_source: String,
}

/// Request wrapper for `POST /api/documents/save-raw-file`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SaveRawNomFileBody {
    raw_source: String,
    relative_path: String,
}

/// Request wrapper for `POST /api/documents/validate-raw`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ValidateRawNomBody {
    raw_source: String,
    #[serde(default)]
    relative_path: Option<String>,
}

/// Builds the sub-router for document, folder, and index HTTP endpoints.
pub(super) fn router() -> Router<ServerState> {
    Router::new()
        .route("/api/documents/list", post(handle_list_documents))
        .route("/api/documents/create", post(handle_create_document))
        .route("/api/documents/save", post(handle_save_document))
        .route("/api/documents/save-raw", post(handle_save_raw_nom))
        .route(
            "/api/documents/save-raw-file",
            post(handle_save_raw_nom_file),
        )
        .route("/api/documents/validate-raw", post(handle_validate_raw_nom))
        .route("/api/documents/move", post(handle_move_document))
        .route("/api/documents/delete", post(handle_delete_document))
        .route("/api/documents/{document_id}", get(handle_get_document))
        .route("/api/folders", get(handle_list_folders))
        .route("/api/folders/create", post(handle_create_folder))
        .route("/api/folders/rename", post(handle_rename_folder))
        .route(
            "/api/plugins/folders/rename",
            post(handle_plugin_rename_folder),
        )
        .route("/api/index/rebuild", post(handle_rebuild_index))
}

/// Handles `POST /api/documents/create`.
async fn handle_create_document(
    State(state): State<ServerState>,
    body: Bytes,
) -> Result<Response, ServerError> {
    let payload: CreateDocumentBody = super::parse_json_body(&body)?;
    let detail = state.create_document(payload.request)?;
    super::log_debug("transport", "Handled POST /api/documents/create.");
    Ok(Json(detail).into_response())
}

/// Handles `POST /api/folders/create`.
async fn handle_create_folder(
    State(state): State<ServerState>,
    body: Bytes,
) -> Result<Response, ServerError> {
    let payload: RelativePathBody = super::parse_json_body(&body)?;
    let folders = state.create_folder(&payload.relative_path)?;
    super::log_debug("transport", "Handled POST /api/folders/create.");
    Ok(Json(folders).into_response())
}

/// Handles `POST /api/documents/delete`.
async fn handle_delete_document(
    State(state): State<ServerState>,
    body: Bytes,
) -> Result<Response, ServerError> {
    let payload: DocumentIdBody = super::parse_json_body(&body)?;
    let index_stats = state.delete_document(&payload.document_id)?;
    super::log_debug("transport", "Handled POST /api/documents/delete.");
    Ok(Json(index_stats).into_response())
}

/// Handles `GET /api/documents/{document_id}`.
async fn handle_get_document(
    State(state): State<ServerState>,
    uri: Uri,
) -> Result<Response, ServerError> {
    let raw_id = uri
        .path()
        .strip_prefix("/api/documents/")
        .ok_or(ServerError::InvalidPathSegment)?;
    let document_id = security::percent_decode_relative_path(raw_id)?;
    let detail = state.get_document(&document_id)?;
    super::log_debug("transport", "Handled GET /api/documents/{document_id}.");
    Ok(Json(detail).into_response())
}

/// Handles `POST /api/documents/list`.
async fn handle_list_documents(
    State(state): State<ServerState>,
    body: Bytes,
) -> Result<Response, ServerError> {
    let payload: ListDocumentsBody = super::parse_optional_json_body(&body)?;
    let documents = state.list_documents(payload.filter)?;
    super::log_debug("index", "Handled POST /api/documents/list.");
    Ok(Json(documents).into_response())
}

/// Handles `GET /api/folders`.
async fn handle_list_folders(State(state): State<ServerState>) -> Result<Response, ServerError> {
    let folders = state.list_folders()?;
    super::log_debug("transport", "Handled GET /api/folders.");
    Ok(Json(folders).into_response())
}

/// Handles `POST /api/documents/move`.
async fn handle_move_document(
    State(state): State<ServerState>,
    body: Bytes,
) -> Result<Response, ServerError> {
    let payload: MoveDocumentBody = super::parse_json_body(&body)?;
    let detail = state.move_document(&payload.document_id, &payload.new_relative_path)?;
    super::log_debug("transport", "Handled POST /api/documents/move.");
    Ok(Json(detail).into_response())
}

/// Handles `POST /api/plugins/folders/rename`, enforcing plugin `file:write` permission.
async fn handle_plugin_rename_folder(
    State(state): State<ServerState>,
    body: Bytes,
) -> Result<Response, ServerError> {
    let payload: PluginRenameFolderBody = super::parse_json_body(&body)?;
    let renamed = state.plugin_rename_folder(
        &payload.plugin_id,
        &payload.old_relative_path,
        &payload.new_name,
    )?;
    super::log_debug("transport", "Handled POST /api/plugins/folders/rename.");
    Ok(Json(renamed).into_response())
}

/// Handles `POST /api/index/rebuild`.
async fn handle_rebuild_index(State(state): State<ServerState>) -> Result<Response, ServerError> {
    let index_stats = state.rebuild_index()?;
    super::log_debug("index", "Handled POST /api/index/rebuild.");
    Ok(Json(index_stats).into_response())
}

/// Handles `POST /api/folders/rename`.
async fn handle_rename_folder(
    State(state): State<ServerState>,
    body: Bytes,
) -> Result<Response, ServerError> {
    let payload: RenameFolderBody = super::parse_json_body(&body)?;
    let renamed = state.rename_folder(&payload.old_relative_path, &payload.new_name)?;
    super::log_debug("transport", "Handled POST /api/folders/rename.");
    Ok(Json(renamed).into_response())
}

/// Handles `POST /api/documents/save`.
async fn handle_save_document(
    State(state): State<ServerState>,
    body: Bytes,
) -> Result<Response, ServerError> {
    let payload: SaveDocumentBody = super::parse_json_body(&body)?;
    let detail = state.save_document(payload.document)?;
    super::log_debug("transport", "Handled POST /api/documents/save.");
    Ok(Json(detail).into_response())
}

/// Handles `POST /api/documents/save-raw`.
async fn handle_save_raw_nom(
    State(state): State<ServerState>,
    body: Bytes,
) -> Result<Response, ServerError> {
    let payload: SaveRawNomBody = super::parse_json_body(&body)?;
    let detail = state.save_raw_nom(&payload.document_id, &payload.raw_source)?;
    super::log_debug("nom", "Handled POST /api/documents/save-raw.");
    Ok(Json(detail).into_response())
}

/// Handles `POST /api/documents/save-raw-file`, allowing faulty `.nom` saves with diagnostics.
async fn handle_save_raw_nom_file(
    State(state): State<ServerState>,
    body: Bytes,
) -> Result<Response, ServerError> {
    let payload: SaveRawNomFileBody = super::parse_json_body(&body)?;
    let outcome = state.save_raw_nom_file(&payload.relative_path, &payload.raw_source)?;
    super::log_debug("nom", "Handled POST /api/documents/save-raw-file.");
    Ok(Json(outcome).into_response())
}

/// Handles `POST /api/documents/validate-raw`.
async fn handle_validate_raw_nom(
    State(state): State<ServerState>,
    body: Bytes,
) -> Result<Response, ServerError> {
    let payload: ValidateRawNomBody = super::parse_json_body(&body)?;
    let validation =
        state.validate_raw_nom(payload.relative_path.as_deref(), &payload.raw_source)?;
    super::log_debug("nom", "Handled POST /api/documents/validate-raw.");
    Ok(Json(validation).into_response())
}
