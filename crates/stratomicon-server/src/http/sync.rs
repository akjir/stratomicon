// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Persistent synchronization conflict inspection and resolution HTTP endpoints
//! (`GET /api/sync/conflicts`, `POST /api/sync/conflicts/get`, `POST /api/sync/conflicts/resolve`).

use axum::extract::State;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;
use stratomicon_protocol::ResolveSyncConflictRequestDto;

use crate::error::ServerError;
use crate::state::{run_blocking, ServerState};

use super::middleware::{self, BoundedJson};

/// Request body for `POST /api/sync/conflicts/get`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GetSyncConflictBody {
    conflict_id: String,
}

/// Request body for `POST /api/sync/conflicts/resolve`, accepting either `{ "request": ... }` or flattened DTO fields.
#[derive(Deserialize)]
#[serde(untagged)]
enum ResolveSyncConflictBody {
    Wrapped {
        request: ResolveSyncConflictRequestDto,
    },
    Direct(ResolveSyncConflictRequestDto),
}

impl ResolveSyncConflictBody {
    fn into_request(self) -> ResolveSyncConflictRequestDto {
        match self {
            Self::Wrapped { request } | Self::Direct(request) => request,
        }
    }
}

/// Builds the sub-router for synchronization conflict inspection and resolution endpoints.
pub(super) fn router() -> Router<ServerState> {
    Router::new()
        .route("/api/sync/conflicts", get(handle_list_sync_conflicts))
        .route("/api/sync/conflicts/get", post(handle_get_sync_conflict))
        .route(
            "/api/sync/conflicts/resolve",
            post(handle_resolve_sync_conflict),
        )
}

/// Handles `POST /api/sync/conflicts/get`.
async fn handle_get_sync_conflict(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<GetSyncConflictBody>,
) -> Result<Response, ServerError> {
    let detail =
        run_blocking(move || Ok(state.core().get_sync_conflict(&payload.conflict_id)?)).await?;
    middleware::log_debug("transport", "Handled POST /api/sync/conflicts/get.");
    Ok(Json(detail).into_response())
}

/// Handles `GET /api/sync/conflicts`.
async fn handle_list_sync_conflicts(
    State(state): State<ServerState>,
) -> Result<Response, ServerError> {
    let conflicts = run_blocking(move || Ok(state.core().list_sync_conflicts()?)).await?;
    middleware::log_debug("transport", "Handled GET /api/sync/conflicts.");
    Ok(Json(conflicts).into_response())
}

/// Handles `POST /api/sync/conflicts/resolve`.
async fn handle_resolve_sync_conflict(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<ResolveSyncConflictBody>,
) -> Result<Response, ServerError> {
    let request = payload.into_request();
    let result = run_blocking(move || Ok(state.core().resolve_sync_conflict(request)?)).await?;
    middleware::log_debug("transport", "Handled POST /api/sync/conflicts/resolve.");
    Ok(Json(result).into_response())
}
