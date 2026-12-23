// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Fine-grained block- and field-oriented `.nom` entity mutation HTTP routes.

use axum::extract::State;
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use serde::Deserialize;
use stratomicon_protocol::{
    AppendBlockRequestDto, DeleteBlockRequestDto, InsertBlockAfterRequestDto, MoveBlockRequestDto,
    RemoveEntityFieldRequestDto, SetEntityFieldRequestDto, UpdateBlockRequestDto,
};

use crate::error::ServerError;
use crate::state::{run_blocking, ServerState};

use super::middleware::{self, BoundedJson};

/// Request wrapper for `POST /api/entities/blocks/append`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AppendBlockBody {
    request: AppendBlockRequestDto,
}

/// Request wrapper for `POST /api/entities/blocks/delete`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeleteBlockBody {
    request: DeleteBlockRequestDto,
}

/// Request wrapper for `POST /api/entities/blocks/insert-after`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct InsertBlockAfterBody {
    request: InsertBlockAfterRequestDto,
}

/// Request wrapper for `POST /api/entities/blocks/move`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MoveBlockBody {
    request: MoveBlockRequestDto,
}

/// Request wrapper for `POST /api/entities/fields/remove`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoveEntityFieldBody {
    request: RemoveEntityFieldRequestDto,
}

/// Request wrapper for `POST /api/entities/fields/set`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SetEntityFieldBody {
    request: SetEntityFieldRequestDto,
}

/// Request wrapper for `POST /api/entities/blocks/update`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdateBlockBody {
    request: UpdateBlockRequestDto,
}

/// Builds the sub-router for fine-grained block and entity-field patch HTTP endpoints.
pub(super) fn router() -> Router<ServerState> {
    Router::new()
        .route("/api/entities/blocks/append", post(handle_append_block))
        .route(
            "/api/entities/blocks/insert-after",
            post(handle_insert_block_after),
        )
        .route("/api/entities/blocks/update", post(handle_update_block))
        .route("/api/entities/blocks/move", post(handle_move_block))
        .route("/api/entities/blocks/delete", post(handle_delete_block))
        .route("/api/entities/fields/set", post(handle_set_entity_field))
        .route(
            "/api/entities/fields/remove",
            post(handle_remove_entity_field),
        )
}

/// Handles `POST /api/entities/blocks/append`.
async fn handle_append_block(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<AppendBlockBody>,
) -> Result<Response, ServerError> {
    let result = run_blocking(move || Ok(state.core().append_block(payload.request)?)).await?;
    middleware::log_debug("nom", "Handled POST /api/entities/blocks/append.");
    Ok(Json(result).into_response())
}

/// Handles `POST /api/entities/blocks/delete`.
async fn handle_delete_block(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<DeleteBlockBody>,
) -> Result<Response, ServerError> {
    let result = run_blocking(move || Ok(state.core().delete_block(payload.request)?)).await?;
    middleware::log_debug("nom", "Handled POST /api/entities/blocks/delete.");
    Ok(Json(result).into_response())
}

/// Handles `POST /api/entities/blocks/insert-after`.
async fn handle_insert_block_after(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<InsertBlockAfterBody>,
) -> Result<Response, ServerError> {
    let result =
        run_blocking(move || Ok(state.core().insert_block_after(payload.request)?)).await?;
    middleware::log_debug("nom", "Handled POST /api/entities/blocks/insert-after.");
    Ok(Json(result).into_response())
}

/// Handles `POST /api/entities/blocks/move`.
async fn handle_move_block(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<MoveBlockBody>,
) -> Result<Response, ServerError> {
    let result = run_blocking(move || Ok(state.core().move_block(payload.request)?)).await?;
    middleware::log_debug("nom", "Handled POST /api/entities/blocks/move.");
    Ok(Json(result).into_response())
}

/// Handles `POST /api/entities/fields/remove`.
async fn handle_remove_entity_field(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<RemoveEntityFieldBody>,
) -> Result<Response, ServerError> {
    let result =
        run_blocking(move || Ok(state.core().remove_entity_field(payload.request)?)).await?;
    middleware::log_debug("nom", "Handled POST /api/entities/fields/remove.");
    Ok(Json(result).into_response())
}

/// Handles `POST /api/entities/fields/set`.
async fn handle_set_entity_field(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<SetEntityFieldBody>,
) -> Result<Response, ServerError> {
    let result = run_blocking(move || Ok(state.core().set_entity_field(payload.request)?)).await?;
    middleware::log_debug("nom", "Handled POST /api/entities/fields/set.");
    Ok(Json(result).into_response())
}

/// Handles `POST /api/entities/blocks/update`.
async fn handle_update_block(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<UpdateBlockBody>,
) -> Result<Response, ServerError> {
    let result = run_blocking(move || Ok(state.core().update_block(payload.request)?)).await?;
    middleware::log_debug("nom", "Handled POST /api/entities/blocks/update.");
    Ok(Json(result).into_response())
}
