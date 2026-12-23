// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Bounded change group HTTP endpoints (`begin`, `get`, `finish`, `cancel`).

use axum::extract::State;
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use serde::Deserialize;
use stratomicon_protocol::BeginChangeGroupRequestDto;

use crate::error::ServerError;
use crate::state::{run_blocking, ServerState};

use super::middleware::{self, BoundedJson};

/// Request wrapper for `POST /api/change-groups/begin`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BeginChangeGroupBody {
    request: BeginChangeGroupRequestDto,
}

/// Request wrapper for `POST /api/change-groups/cancel`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CancelChangeGroupBody {
    change_group_id: String,
    #[serde(default)]
    reason: Option<String>,
}

/// Request wrapper for `POST /api/change-groups/get` and `POST /api/change-groups/finish`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ChangeGroupIdBody {
    change_group_id: String,
}

/// Builds the sub-router for change group lifecycle HTTP endpoints.
pub(super) fn router() -> Router<ServerState> {
    Router::new()
        .route("/api/change-groups/begin", post(handle_begin_change_group))
        .route("/api/change-groups/get", post(handle_get_change_group))
        .route(
            "/api/change-groups/finish",
            post(handle_finish_change_group),
        )
        .route(
            "/api/change-groups/cancel",
            post(handle_cancel_change_group),
        )
}

/// Handles `POST /api/change-groups/begin`.
async fn handle_begin_change_group(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<BeginChangeGroupBody>,
) -> Result<Response, ServerError> {
    let summary =
        run_blocking(move || Ok(state.core().begin_change_group(payload.request)?)).await?;
    middleware::log_debug("transport", "Handled POST /api/change-groups/begin.");
    Ok(Json(summary).into_response())
}

/// Handles `POST /api/change-groups/cancel`.
async fn handle_cancel_change_group(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<CancelChangeGroupBody>,
) -> Result<Response, ServerError> {
    let summary = run_blocking(move || {
        Ok(state
            .core()
            .cancel_change_group(&payload.change_group_id, payload.reason.as_deref())?)
    })
    .await?;
    middleware::log_debug("transport", "Handled POST /api/change-groups/cancel.");
    Ok(Json(summary).into_response())
}

/// Handles `POST /api/change-groups/finish`.
async fn handle_finish_change_group(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<ChangeGroupIdBody>,
) -> Result<Response, ServerError> {
    let summary =
        run_blocking(move || Ok(state.core().finish_change_group(&payload.change_group_id)?))
            .await?;
    middleware::log_debug("transport", "Handled POST /api/change-groups/finish.");
    Ok(Json(summary).into_response())
}

/// Handles `POST /api/change-groups/get`.
async fn handle_get_change_group(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<ChangeGroupIdBody>,
) -> Result<Response, ServerError> {
    let summary =
        run_blocking(move || Ok(state.core().get_change_group(&payload.change_group_id)?)).await?;
    middleware::log_debug("transport", "Handled POST /api/change-groups/get.");
    Ok(Json(summary).into_response())
}
