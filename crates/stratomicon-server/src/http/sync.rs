// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Synchronization status, `WebDAV` configuration, connection testing, cycle trigger, and
//! persistent conflict inspection/resolution HTTP endpoints (`/api/sync/*`).

use axum::extract::State;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;
use stratomicon_protocol::{
    ConfigureWebDavSyncRequestDto, ResolveSyncConflictRequestDto, TestWebDavConnectionRequestDto,
};

use crate::error::ServerError;
use crate::state::{run_blocking, ServerState};

use super::middleware::{self, BoundedJson};

/// Request body for `POST /api/sync/webdav/config`, accepting `{ "request": ... }` or flattened fields.
#[derive(Deserialize)]
#[serde(untagged)]
enum ConfigureWebDavSyncBody {
    Wrapped {
        request: ConfigureWebDavSyncRequestDto,
    },
    Direct(ConfigureWebDavSyncRequestDto),
}

impl ConfigureWebDavSyncBody {
    fn into_request(self) -> ConfigureWebDavSyncRequestDto {
        match self {
            Self::Wrapped { request } | Self::Direct(request) => request,
        }
    }
}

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

/// Request body for `POST /api/sync/webdav/test`, accepting `{ "request": ... }`, flattened fields, or `{}`.
#[derive(Deserialize)]
#[serde(untagged)]
enum TestWebDavConnectionBody {
    Wrapped {
        request: TestWebDavConnectionRequestDto,
    },
    Direct(TestWebDavConnectionRequestDto),
}

impl TestWebDavConnectionBody {
    fn into_request(self) -> TestWebDavConnectionRequestDto {
        match self {
            Self::Wrapped { request } | Self::Direct(request) => request,
        }
    }
}

/// Builds the sub-router for synchronization status, `WebDAV` config/test/trigger, and conflict endpoints.
pub(super) fn router() -> Router<ServerState> {
    Router::new()
        .route("/api/sync/conflicts", get(handle_list_sync_conflicts))
        .route("/api/sync/conflicts/get", post(handle_get_sync_conflict))
        .route(
            "/api/sync/conflicts/resolve",
            post(handle_resolve_sync_conflict),
        )
        .route("/api/sync/status", get(handle_get_sync_status))
        .route("/api/sync/trigger", post(handle_trigger_sync))
        .route(
            "/api/sync/webdav/config",
            get(handle_get_webdav_sync_config),
        )
        .route(
            "/api/sync/webdav/config/set",
            post(handle_configure_webdav_sync),
        )
        .route("/api/sync/webdav/test", post(handle_test_webdav_connection))
}

/// Handles `POST /api/sync/webdav/config/set`.
async fn handle_configure_webdav_sync(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<ConfigureWebDavSyncBody>,
) -> Result<Response, ServerError> {
    let request = payload.into_request();
    let config = run_blocking(move || Ok(state.core().configure_webdav_sync(request)?)).await?;
    middleware::log_debug("transport", "Handled POST /api/sync/webdav/config/set.");
    Ok(Json(config).into_response())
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

/// Handles `GET /api/sync/status`.
async fn handle_get_sync_status(State(state): State<ServerState>) -> Result<Response, ServerError> {
    let status = run_blocking(move || Ok(state.core().get_sync_status()?)).await?;
    middleware::log_debug("transport", "Handled GET /api/sync/status.");
    Ok(Json(status).into_response())
}

/// Handles `GET /api/sync/webdav/config`.
async fn handle_get_webdav_sync_config(
    State(state): State<ServerState>,
) -> Result<Response, ServerError> {
    let config = run_blocking(move || Ok(state.core().get_webdav_sync_config()?)).await?;
    middleware::log_debug("transport", "Handled GET /api/sync/webdav/config.");
    Ok(Json(config).into_response())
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

/// Handles `POST /api/sync/webdav/test`.
async fn handle_test_webdav_connection(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<TestWebDavConnectionBody>,
) -> Result<Response, ServerError> {
    let request = payload.into_request();
    let result = run_blocking(move || Ok(state.core().test_webdav_connection(request)?)).await?;
    middleware::log_debug("transport", "Handled POST /api/sync/webdav/test.");
    Ok(Json(result).into_response())
}

/// Handles `POST /api/sync/trigger`.
async fn handle_trigger_sync(State(state): State<ServerState>) -> Result<Response, ServerError> {
    let summary = run_blocking(move || Ok(state.core().trigger_sync()?)).await?;
    middleware::log_debug("transport", "Handled POST /api/sync/trigger.");
    Ok(Json(summary).into_response())
}
