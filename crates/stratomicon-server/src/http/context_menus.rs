// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Device-local custom radial context menu HTTP routes (excluded from MCP).

use axum::extract::State;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;
use stratomicon_protocol::ContextMenusConfigDto;

use crate::error::ServerError;
use crate::state::{run_blocking, ServerState};

use super::middleware::{BoundedJson, BoundedOptionalJson, EmptyJsonObject};

/// Request wrapper for `POST /api/context-menus/save`.
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct SaveContextMenusBody {
    config: ContextMenusConfigDto,
}

/// Builds the sub-router for device-local custom radial context menu endpoints.
pub(super) fn router() -> Router<ServerState> {
    Router::new()
        .route("/api/context-menus", get(handle_get_context_menus))
        .route("/api/context-menus/save", post(handle_save_context_menus))
        .route("/api/context-menus/reset", post(handle_reset_context_menus))
}

/// Handles `GET /api/context-menus`.
async fn handle_get_context_menus(
    State(state): State<ServerState>,
) -> Result<Response, ServerError> {
    let response =
        run_blocking(move || state.core().get_context_menus().map_err(ServerError::from)).await?;
    Ok(Json(response).into_response())
}

/// Handles `POST /api/context-menus/reset`.
async fn handle_reset_context_menus(
    State(state): State<ServerState>,
    BoundedOptionalJson(_): BoundedOptionalJson<EmptyJsonObject>,
) -> Result<Response, ServerError> {
    let response = run_blocking(move || {
        state
            .core()
            .reset_context_menus()
            .map_err(ServerError::from)
    })
    .await?;
    Ok(Json(response).into_response())
}

/// Handles `POST /api/context-menus/save`.
async fn handle_save_context_menus(
    State(state): State<ServerState>,
    BoundedJson(parsed): BoundedJson<SaveContextMenusBody>,
) -> Result<Response, ServerError> {
    let response = run_blocking(move || {
        state
            .core()
            .save_context_menus(parsed.config)
            .map_err(ServerError::from)
    })
    .await?;
    Ok(Json(response).into_response())
}
