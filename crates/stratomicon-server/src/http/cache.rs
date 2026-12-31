// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! HTTP routes for Stratomicon's central Cache API (`LOCAL_CACHE` persistent and `LOCAL_TEMP`
//! session-ephemeral partitions) across host maintenance and permission-gated plugin namespaces.

use axum::extract::State;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use stratomicon_protocol::{
    CacheClearRequestDto, PluginCacheClearRequestDto, PluginCacheDeleteRequestDto,
    PluginCacheGetRequestDto, PluginCacheListRequestDto, PluginCachePutRequestDto,
    PluginCacheStatsRequestDto,
};

use crate::error::ServerError;
use crate::state::{run_blocking, ServerState};

use super::middleware::{self, BoundedBinaryJson, BoundedJson, BoundedOptionalJson};

/// Builds the sub-router for host and plugin-scoped Cache API HTTP endpoints.
pub(super) fn router() -> Router<ServerState> {
    Router::new()
        .route("/api/cache/clear", post(handle_clear_cache))
        .route("/api/cache/stats", get(handle_get_cache_stats))
        .route("/api/plugins/cache/clear", post(handle_plugin_cache_clear))
        .route(
            "/api/plugins/cache/delete",
            post(handle_plugin_cache_delete),
        )
        .route("/api/plugins/cache/get", post(handle_plugin_cache_get))
        .route("/api/plugins/cache/list", post(handle_plugin_cache_list))
        .route("/api/plugins/cache/put", post(handle_plugin_cache_put))
        .route("/api/plugins/cache/stats", post(handle_plugin_cache_stats))
}

/// Handles `POST /api/cache/clear`.
async fn handle_clear_cache(
    State(state): State<ServerState>,
    BoundedOptionalJson(body): BoundedOptionalJson<CacheClearRequestDto>,
) -> Result<Response, ServerError> {
    let report = run_blocking(move || Ok(state.core().clear_cache(&body)?)).await?;
    middleware::log_debug("transport", "Handled POST /api/cache/clear.");
    Ok(Json(report).into_response())
}

/// Handles `GET /api/cache/stats`.
async fn handle_get_cache_stats(State(state): State<ServerState>) -> Result<Response, ServerError> {
    let cache_stats = run_blocking(move || Ok(state.core().get_cache_stats()?)).await?;
    middleware::log_debug("transport", "Handled GET /api/cache/stats.");
    Ok(Json(cache_stats).into_response())
}

/// Handles `POST /api/plugins/cache/clear`.
async fn handle_plugin_cache_clear(
    State(state): State<ServerState>,
    BoundedJson(body): BoundedJson<PluginCacheClearRequestDto>,
) -> Result<Response, ServerError> {
    let report = run_blocking(move || Ok(state.core().plugin_cache_clear(&body)?)).await?;
    middleware::log_debug("transport", "Handled POST /api/plugins/cache/clear.");
    Ok(Json(report).into_response())
}

/// Handles `POST /api/plugins/cache/delete`.
async fn handle_plugin_cache_delete(
    State(state): State<ServerState>,
    BoundedJson(body): BoundedJson<PluginCacheDeleteRequestDto>,
) -> Result<Response, ServerError> {
    let report = run_blocking(move || Ok(state.core().plugin_cache_delete(&body)?)).await?;
    middleware::log_debug("transport", "Handled POST /api/plugins/cache/delete.");
    Ok(Json(report).into_response())
}

/// Handles `POST /api/plugins/cache/get`.
async fn handle_plugin_cache_get(
    State(state): State<ServerState>,
    BoundedJson(body): BoundedJson<PluginCacheGetRequestDto>,
) -> Result<Response, ServerError> {
    let entry = run_blocking(move || Ok(state.core().plugin_cache_get(&body)?)).await?;
    middleware::log_debug("transport", "Handled POST /api/plugins/cache/get.");
    Ok(Json(entry).into_response())
}

/// Handles `POST /api/plugins/cache/list`.
async fn handle_plugin_cache_list(
    State(state): State<ServerState>,
    BoundedJson(body): BoundedJson<PluginCacheListRequestDto>,
) -> Result<Response, ServerError> {
    let listing = run_blocking(move || Ok(state.core().plugin_cache_list(&body)?)).await?;
    middleware::log_debug("transport", "Handled POST /api/plugins/cache/list.");
    Ok(Json(listing).into_response())
}

/// Handles `POST /api/plugins/cache/put` (bounded binary JSON to support Core payloads up to 8 MiB).
async fn handle_plugin_cache_put(
    State(state): State<ServerState>,
    BoundedBinaryJson(body): BoundedBinaryJson<PluginCachePutRequestDto>,
) -> Result<Response, ServerError> {
    let meta = run_blocking(move || Ok(state.core().plugin_cache_put(&body)?)).await?;
    middleware::log_debug("transport", "Handled POST /api/plugins/cache/put.");
    Ok(Json(meta).into_response())
}

/// Handles `POST /api/plugins/cache/stats`.
async fn handle_plugin_cache_stats(
    State(state): State<ServerState>,
    BoundedJson(body): BoundedJson<PluginCacheStatsRequestDto>,
) -> Result<Response, ServerError> {
    let plugin_stats = run_blocking(move || Ok(state.core().plugin_cache_stats(&body)?)).await?;
    middleware::log_debug("transport", "Handled POST /api/plugins/cache/stats.");
    Ok(Json(plugin_stats).into_response())
}
