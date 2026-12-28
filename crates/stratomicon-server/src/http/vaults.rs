// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Vault registry, lifecycle, runtime status, and server status HTTP routes.

use axum::extract::State;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;

use crate::error::ServerError;
use crate::state::{run_blocking, ServerState};

use super::middleware::{self, BoundedJson, BoundedOptionalJson, EmptyJsonObject};

/// Request wrapper for `POST /api/vaults/create`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateVaultBody {
    parent_path: String,
    seed_if_empty: Option<bool>,
    vault_name: String,
}

/// Request wrapper for `POST /api/vaults/move`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MoveVaultBody {
    new_parent_path: String,
    vault_id: String,
}

/// Request wrapper for `POST /api/vault/open`.
#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct OpenVaultBody {
    must_exist: Option<bool>,
    raw_path: Option<String>,
    seed_if_empty: Option<bool>,
}

/// Request wrapper for `POST /api/vaults/rename`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RenameVaultBody {
    new_name: String,
    vault_id: String,
}

/// Request wrapper for `POST /api/runtime/vault-path`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SetVaultPathBody {
    raw_path: String,
}

/// Request wrapper for endpoints accepting a single `vaultId`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct VaultIdOnlyBody {
    vault_id: String,
}

/// Builds the sub-router for vault, runtime status, and server status HTTP endpoints.
pub(super) fn router() -> Router<ServerState> {
    Router::new()
        .route("/api/runtime/status", get(handle_get_runtime_status))
        .route("/api/runtime/trim-memory", post(handle_trim_memory))
        .route("/api/runtime/vault-path", post(handle_set_vault_path))
        .route("/api/server/status", get(handle_get_server_status))
        .route("/api/server/start", post(handle_server_control_unavailable))
        .route("/api/server/stop", post(handle_server_control_unavailable))
        .route("/api/vault/close", post(handle_close_vault))
        .route("/api/vault/open", post(handle_open_vault))
        .route("/api/vault/snapshot", get(handle_get_vault_snapshot))
        .route("/api/vaults", get(handle_list_vaults))
        .route("/api/vaults/create", post(handle_create_vault))
        .route("/api/vaults/move", post(handle_move_vault))
        .route("/api/vaults/remove", post(handle_remove_vault))
        .route("/api/vaults/rename", post(handle_rename_vault))
        .route("/api/vaults/reveal", post(handle_reveal_vault))
}

/// Handles `POST /api/vault/close`.
async fn handle_close_vault(
    State(state): State<ServerState>,
    BoundedOptionalJson(_): BoundedOptionalJson<EmptyJsonObject>,
) -> Result<Response, ServerError> {
    let status = run_blocking(move || state.close_vault()).await?;
    middleware::log_debug("transport", "Handled POST /api/vault/close.");
    Ok(Json(status).into_response())
}

/// Handles `POST /api/vaults/create`.
async fn handle_create_vault(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<CreateVaultBody>,
) -> Result<Response, ServerError> {
    let result = run_blocking(move || {
        state.create_vault(
            &payload.parent_path,
            &payload.vault_name,
            payload.seed_if_empty.unwrap_or(false),
        )
    })
    .await?;
    middleware::log_debug("transport", "Handled POST /api/vaults/create.");
    Ok(Json(result).into_response())
}

/// Handles `GET /api/runtime/status`.
async fn handle_get_runtime_status(
    State(state): State<ServerState>,
) -> Result<Response, ServerError> {
    let status = run_blocking(move || state.get_runtime_status()).await?;
    middleware::log_debug("transport", "Handled GET /api/runtime/status.");
    Ok(Json(status).into_response())
}

/// Handles `GET /api/server/status`.
async fn handle_get_server_status(
    State(state): State<ServerState>,
) -> Result<Response, ServerError> {
    let status = run_blocking(move || state.get_server_status()).await?;
    middleware::log_debug("transport", "Handled GET /api/server/status.");
    Ok(Json(status).into_response())
}

/// Handles `GET /api/vault/snapshot`.
async fn handle_get_vault_snapshot(
    State(state): State<ServerState>,
) -> Result<Response, ServerError> {
    let snapshot = run_blocking(move || Ok(state.core().get_vault_snapshot()?)).await?;
    middleware::log_debug("transport", "Handled GET /api/vault/snapshot.");
    Ok(Json(snapshot).into_response())
}

/// Handles `GET /api/vaults`.
async fn handle_list_vaults(State(state): State<ServerState>) -> Result<Response, ServerError> {
    let registry = run_blocking(move || Ok(state.core().list_vaults()?)).await?;
    middleware::log_debug("transport", "Handled GET /api/vaults.");
    Ok(Json(registry).into_response())
}

/// Handles `POST /api/vaults/move`.
async fn handle_move_vault(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<MoveVaultBody>,
) -> Result<Response, ServerError> {
    let result =
        run_blocking(move || state.move_vault(&payload.vault_id, &payload.new_parent_path)).await?;
    middleware::log_debug("transport", "Handled POST /api/vaults/move.");
    Ok(Json(result).into_response())
}

/// Handles `POST /api/vault/open`.
async fn handle_open_vault(
    State(state): State<ServerState>,
    BoundedOptionalJson(payload): BoundedOptionalJson<OpenVaultBody>,
) -> Result<Response, ServerError> {
    let snapshot = run_blocking(move || {
        if payload.must_exist.unwrap_or(false) {
            let explicit = payload.raw_path.as_deref().ok_or(ServerError::BadRequest {
                code: "empty_vault_path",
                message: "Vault path must not be empty.",
            })?;
            state.open_existing_vault(explicit)
        } else {
            state.open_vault(
                payload.raw_path.as_deref(),
                payload.seed_if_empty.unwrap_or(true),
            )
        }
    })
    .await?;
    middleware::log_debug("transport", "Handled POST /api/vault/open.");
    Ok(Json(snapshot).into_response())
}

/// Handles `POST /api/vaults/remove`.
async fn handle_remove_vault(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<VaultIdOnlyBody>,
) -> Result<Response, ServerError> {
    let registry = run_blocking(move || state.remove_vault_from_list(&payload.vault_id)).await?;
    middleware::log_debug("transport", "Handled POST /api/vaults/remove.");
    Ok(Json(registry).into_response())
}

/// Handles `POST /api/vaults/rename`.
async fn handle_rename_vault(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<RenameVaultBody>,
) -> Result<Response, ServerError> {
    let result =
        run_blocking(move || state.rename_vault(&payload.vault_id, &payload.new_name)).await?;
    middleware::log_debug("transport", "Handled POST /api/vaults/rename.");
    Ok(Json(result).into_response())
}

/// Handles `POST /api/vaults/reveal`, validating vault existence before returning 501.
async fn handle_reveal_vault(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<VaultIdOnlyBody>,
) -> Result<Response, ServerError> {
    let _ = run_blocking(move || {
        Ok(state
            .core()
            .resolve_vault_directory_path(&payload.vault_id)?)
    })
    .await?;
    Err(ServerError::ExternalOpenUnsupported)
}

/// Handles `POST /api/server/start` and `POST /api/server/stop` in non-managed HTTP mode.
async fn handle_server_control_unavailable(
    BoundedOptionalJson(_): BoundedOptionalJson<EmptyJsonObject>,
) -> Result<Response, ServerError> {
    Err(ServerError::BadRequest {
        code: "server_control_unavailable",
        message: "Server start and stop controls are managed only by the desktop application.",
    })
}

/// Handles `POST /api/runtime/vault-path`.
async fn handle_set_vault_path(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<SetVaultPathBody>,
) -> Result<Response, ServerError> {
    let status = run_blocking(move || state.set_vault_path(&payload.raw_path)).await?;
    middleware::log_debug("transport", "Handled POST /api/runtime/vault-path.");
    Ok(Json(status).into_response())
}

/// Handles `POST /api/runtime/trim-memory`.
async fn handle_trim_memory(
    State(state): State<ServerState>,
    BoundedOptionalJson(_): BoundedOptionalJson<EmptyJsonObject>,
) -> Result<Response, ServerError> {
    let report = run_blocking(move || Ok(state.core().trim_memory()?)).await?;
    middleware::log_debug("transport", "Handled POST /api/runtime/trim-memory.");
    Ok(Json(report).into_response())
}
