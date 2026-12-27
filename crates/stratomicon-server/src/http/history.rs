// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Local version history HTTP endpoints (`list`, `snapshot`, `restore`, `purge-document`, `purge-vault`).

use axum::extract::State;
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use serde::Deserialize;
use stratomicon_protocol::{
    ListDocumentHistoryRequestDto, PurgeDocumentHistoryRequestDto, RestoreDocumentVersionRequestDto,
};

use crate::error::ServerError;
use crate::state::{run_blocking, ServerState};

use super::middleware::{self, BoundedJson, BoundedOptionalJson, EmptyJsonObject};

/// Request wrapper for `POST /api/history/snapshot`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HistorySnapshotBody {
    entry_id: String,
}

/// Request wrapper for `POST /api/history/list`.
#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListHistoryBody {
    #[serde(default)]
    request: Option<ListDocumentHistoryRequestDto>,
}

/// Request wrapper for `POST /api/history/purge-document`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PurgeDocumentHistoryBody {
    request: PurgeDocumentHistoryRequestDto,
}

/// Request wrapper for `POST /api/history/restore`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RestoreVersionBody {
    request: RestoreDocumentVersionRequestDto,
}

/// Builds the sub-router for local version history HTTP endpoints.
pub(super) fn router() -> Router<ServerState> {
    Router::new()
        .route("/api/history/list", post(handle_list_document_history))
        .route("/api/history/snapshot", post(handle_get_history_snapshot))
        .route(
            "/api/history/restore",
            post(handle_restore_document_version),
        )
        .route(
            "/api/history/purge-document",
            post(handle_purge_document_history),
        )
        .route("/api/history/purge-vault", post(handle_purge_vault_history))
}

/// Handles `POST /api/history/snapshot`.
async fn handle_get_history_snapshot(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<HistorySnapshotBody>,
) -> Result<Response, ServerError> {
    let snapshot =
        run_blocking(move || Ok(state.core().get_history_snapshot(&payload.entry_id)?)).await?;
    middleware::log_debug("transport", "Handled POST /api/history/snapshot.");
    Ok(Json(snapshot).into_response())
}

/// Handles `POST /api/history/list`.
async fn handle_list_document_history(
    State(state): State<ServerState>,
    BoundedOptionalJson(payload): BoundedOptionalJson<ListHistoryBody>,
) -> Result<Response, ServerError> {
    let request = payload.request.unwrap_or_default();
    let list = run_blocking(move || Ok(state.core().list_document_history(request)?)).await?;
    middleware::log_debug("transport", "Handled POST /api/history/list.");
    Ok(Json(list).into_response())
}

/// Handles `POST /api/history/purge-document`.
async fn handle_purge_document_history(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<PurgeDocumentHistoryBody>,
) -> Result<Response, ServerError> {
    let result =
        run_blocking(move || Ok(state.core().purge_document_history(payload.request)?)).await?;
    middleware::log_debug("transport", "Handled POST /api/history/purge-document.");
    Ok(Json(result).into_response())
}

/// Handles `POST /api/history/purge-vault`.
async fn handle_purge_vault_history(
    State(state): State<ServerState>,
    BoundedOptionalJson(_): BoundedOptionalJson<EmptyJsonObject>,
) -> Result<Response, ServerError> {
    let result = run_blocking(move || Ok(state.core().purge_vault_history()?)).await?;
    middleware::log_debug("transport", "Handled POST /api/history/purge-vault.");
    Ok(Json(result).into_response())
}

/// Handles `POST /api/history/restore`.
async fn handle_restore_document_version(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<RestoreVersionBody>,
) -> Result<Response, ServerError> {
    let result =
        run_blocking(move || Ok(state.core().restore_document_version(payload.request)?)).await?;
    middleware::log_debug("transport", "Handled POST /api/history/restore.");
    Ok(Json(result).into_response())
}
