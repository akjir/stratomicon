// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Per-vault disposable workspace and plugin session state HTTP routes.

use axum::body::Bytes;
use axum::extract::State;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::Value as JsonValue;
use stratomicon_protocol::WorkspaceStateBatchUpdateDto;

use crate::error::ServerError;
use crate::state::{run_blocking, ServerState};

/// Request wrapper for `POST /api/plugins/workspace-state/clear`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PluginClearWorkspaceStateBody {
    #[serde(default)]
    expected_vault_epoch: Option<u64>,
    plugin_id: String,
}

/// Request wrapper for `POST /api/plugins/workspace-state/get`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PluginGetWorkspaceStateBody {
    plugin_id: String,
}

/// Request wrapper for `POST /api/plugins/workspace-state/save`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PluginSaveWorkspaceStateBody {
    data: JsonValue,
    #[serde(default)]
    expected_vault_epoch: Option<u64>,
    plugin_id: String,
    version: u32,
}

/// Request wrapper for `POST /api/workspace-state/shell`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SaveShellWorkspaceStateBody {
    data: JsonValue,
    #[serde(default)]
    expected_vault_epoch: Option<u64>,
    version: u32,
}

/// Builds the sub-router for per-vault disposable workspace state HTTP endpoints.
pub(super) fn router() -> Router<ServerState> {
    Router::new()
        .route("/api/workspace-state", get(handle_get_workspace_state))
        .route(
            "/api/workspace-state/shell",
            post(handle_save_shell_workspace_state),
        )
        .route(
            "/api/workspace-state/batch",
            post(handle_save_workspace_state_batch),
        )
        .route(
            "/api/workspace-state/clear",
            post(handle_clear_workspace_state),
        )
        .route(
            "/api/plugins/workspace-state/get",
            post(handle_plugin_get_workspace_state),
        )
        .route(
            "/api/plugins/workspace-state/save",
            post(handle_plugin_save_workspace_state),
        )
        .route(
            "/api/plugins/workspace-state/clear",
            post(handle_plugin_clear_workspace_state),
        )
}

/// Handles `POST /api/workspace-state/clear`.
async fn handle_clear_workspace_state(
    State(state): State<ServerState>,
) -> Result<Response, ServerError> {
    let response = run_blocking(move || {
        state
            .core()
            .clear_workspace_state()
            .map_err(ServerError::from)
    })
    .await?;
    Ok(Json(response).into_response())
}

/// Handles `GET /api/workspace-state`.
async fn handle_get_workspace_state(
    State(state): State<ServerState>,
) -> Result<Response, ServerError> {
    let response = run_blocking(move || {
        state
            .core()
            .get_workspace_state()
            .map_err(ServerError::from)
    })
    .await?;
    Ok(Json(response).into_response())
}

/// Handles `POST /api/plugins/workspace-state/clear`.
async fn handle_plugin_clear_workspace_state(
    State(state): State<ServerState>,
    body: Bytes,
) -> Result<Response, ServerError> {
    let parsed: PluginClearWorkspaceStateBody = super::parse_json_body(&body)?;
    let response = run_blocking(move || {
        state
            .core()
            .plugin_clear_workspace_state(&parsed.plugin_id, parsed.expected_vault_epoch)
            .map_err(ServerError::from)
    })
    .await?;
    Ok(Json(response).into_response())
}

/// Handles `POST /api/plugins/workspace-state/get`.
async fn handle_plugin_get_workspace_state(
    State(state): State<ServerState>,
    body: Bytes,
) -> Result<Response, ServerError> {
    let parsed: PluginGetWorkspaceStateBody = super::parse_json_body(&body)?;
    let response = run_blocking(move || {
        state
            .core()
            .plugin_get_workspace_state(&parsed.plugin_id)
            .map_err(ServerError::from)
    })
    .await?;
    Ok(Json(response).into_response())
}

/// Handles `POST /api/plugins/workspace-state/save`.
async fn handle_plugin_save_workspace_state(
    State(state): State<ServerState>,
    body: Bytes,
) -> Result<Response, ServerError> {
    let parsed: PluginSaveWorkspaceStateBody = super::parse_json_body(&body)?;
    let response = run_blocking(move || {
        state
            .core()
            .plugin_save_workspace_state(
                &parsed.plugin_id,
                parsed.version,
                parsed.data,
                parsed.expected_vault_epoch,
            )
            .map_err(ServerError::from)
    })
    .await?;
    Ok(Json(response).into_response())
}

/// Handles `POST /api/workspace-state/shell`.
async fn handle_save_shell_workspace_state(
    State(state): State<ServerState>,
    body: Bytes,
) -> Result<Response, ServerError> {
    let parsed: SaveShellWorkspaceStateBody = super::parse_json_body(&body)?;
    let response = run_blocking(move || {
        state
            .core()
            .save_shell_workspace_state(parsed.version, parsed.data, parsed.expected_vault_epoch)
            .map_err(ServerError::from)
    })
    .await?;
    Ok(Json(response).into_response())
}

/// Handles `POST /api/workspace-state/batch`.
async fn handle_save_workspace_state_batch(
    State(state): State<ServerState>,
    body: Bytes,
) -> Result<Response, ServerError> {
    let parsed: WorkspaceStateBatchUpdateDto = super::parse_json_body(&body)?;
    let response = run_blocking(move || {
        state
            .core()
            .save_workspace_state_batch(parsed)
            .map_err(ServerError::from)
    })
    .await?;
    Ok(Json(response).into_response())
}
