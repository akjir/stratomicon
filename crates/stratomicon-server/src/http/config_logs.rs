// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Core and plugin configuration and diagnostic logging HTTP routes.

use std::collections::BTreeMap;

use axum::extract::State;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::Value as JsonValue;
use stratomicon_protocol::{normalize_json_log_fields, ConfigScopeDto, PluginLogBatchEntryDto};

use crate::error::ServerError;
use crate::state::{run_blocking, ServerState};

use super::middleware::{self, BoundedJson, BoundedOptionalJson, EmptyJsonObject};

/// Request wrapper for `POST /api/logs/event`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LogEventBody {
    event: String,
    #[serde(default)]
    fields: Option<BTreeMap<String, JsonValue>>,
    level: String,
    message: Option<String>,
    subsystem: String,
}

/// Request wrapper for `POST /api/plugins/config/get`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PluginConfigGetBody {
    key: Option<String>,
    plugin_id: String,
    scope: ConfigScopeDto,
}

/// Request wrapper for `POST /api/plugins/config/remove`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PluginConfigRemoveBody {
    key: String,
    plugin_id: String,
    scope: Option<ConfigScopeDto>,
}

/// Request wrapper for `POST /api/plugins/config/set`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PluginConfigSetBody {
    key: String,
    plugin_id: String,
    scope: Option<ConfigScopeDto>,
    value: JsonValue,
}

/// Request wrapper for plugin endpoints accepting only `pluginId`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PluginIdOnlyBody {
    plugin_id: String,
}

/// Request wrapper for `POST /api/plugins/logs/since`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PluginGetLogsSinceBody {
    after_seq: u64,
    plugin_id: String,
}

/// Request wrapper for `POST /api/plugins/logs/batch`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PluginLogBatchBody {
    entries: Vec<PluginLogBatchEntryDto>,
    plugin_id: String,
}

/// Request wrapper for `POST /api/plugins/logs/emit`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PluginLogEventBody {
    event: String,
    #[serde(default)]
    fields: Option<BTreeMap<String, JsonValue>>,
    level: String,
    message: Option<String>,
    plugin_id: String,
}

/// Request wrapper for `POST /api/plugins/logs/read-file`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PluginReadLogFileBody {
    file_name: String,
    plugin_id: String,
}

/// Request wrapper for `POST /api/config/remove`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoveConfigBody {
    key: String,
    scope: ConfigScopeDto,
}

/// Request wrapper for `POST /api/config/save-raw`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SaveRawConfigBody {
    raw_source: String,
}

/// Request wrapper for `POST /api/config/set`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SetConfigBody {
    key: String,
    scope: ConfigScopeDto,
    value: JsonValue,
}

/// Builds the sub-router for core and plugin configuration and logging HTTP endpoints.
pub(super) fn router() -> Router<ServerState> {
    Router::new()
        .route("/api/config", get(handle_get_config))
        .route("/api/config/set", post(handle_set_config_option))
        .route("/api/config/remove", post(handle_remove_config_option))
        .route("/api/config/save-raw", post(handle_save_raw_config))
        .route("/api/logs", get(handle_get_logs))
        .route("/api/logs/clear", post(handle_clear_logs))
        .route("/api/logs/event", post(handle_log_event))
        .route(
            "/api/diagnostics/lock-telemetry",
            get(handle_get_lock_telemetry),
        )
        .route(
            "/api/diagnostics/lock-telemetry/reset",
            post(handle_reset_lock_telemetry),
        )
        .route("/api/plugins/config/get", post(handle_plugin_get_config))
        .route(
            "/api/plugins/config/set",
            post(handle_plugin_set_config_option),
        )
        .route(
            "/api/plugins/config/remove",
            post(handle_plugin_remove_config_option),
        )
        .route(
            "/api/plugins/diagnostics/lock-telemetry",
            post(handle_plugin_get_lock_telemetry),
        )
        .route(
            "/api/plugins/diagnostics/lock-telemetry/reset",
            post(handle_plugin_reset_lock_telemetry),
        )
        .route("/api/plugins/logs/batch", post(handle_plugin_log_batch))
        .route("/api/plugins/logs/clear", post(handle_plugin_clear_logs))
        .route("/api/plugins/logs/emit", post(handle_plugin_log_event))
        .route(
            "/api/plugins/logs/files",
            post(handle_plugin_list_log_files),
        )
        .route("/api/plugins/logs/get", post(handle_plugin_get_logs))
        .route(
            "/api/plugins/logs/read-file",
            post(handle_plugin_read_log_file),
        )
        .route(
            "/api/plugins/logs/reveal-dir",
            post(handle_plugin_reveal_logs_directory),
        )
        .route(
            "/api/plugins/logs/since",
            post(handle_plugin_get_logs_since),
        )
}

/// Handles `POST /api/logs/clear`.
async fn handle_clear_logs(
    State(state): State<ServerState>,
    BoundedOptionalJson(_): BoundedOptionalJson<EmptyJsonObject>,
) -> Result<Response, ServerError> {
    let snapshot = run_blocking(move || Ok(state.core().clear_logs()?)).await?;
    middleware::log_debug("core", "Handled POST /api/logs/clear.");
    Ok(Json(snapshot).into_response())
}

/// Handles `GET /api/config`.
async fn handle_get_config(State(state): State<ServerState>) -> Result<Response, ServerError> {
    let snapshot = run_blocking(move || Ok(state.core().get_config()?)).await?;
    middleware::log_debug("transport", "Handled GET /api/config.");
    Ok(Json(snapshot).into_response())
}

/// Handles `GET /api/logs`.
async fn handle_get_logs(State(state): State<ServerState>) -> Result<Response, ServerError> {
    let snapshot = run_blocking(move || Ok(state.core().get_logs()?)).await?;
    middleware::log_debug("core", "Handled GET /api/logs.");
    Ok(Json(snapshot).into_response())
}

/// Handles `GET /api/diagnostics/lock-telemetry` without locking `CoreApi`.
async fn handle_get_lock_telemetry(State(state): State<ServerState>) -> Response {
    let snapshot = state.core().lock_telemetry_snapshot();
    middleware::log_debug("core", "Handled GET /api/diagnostics/lock-telemetry.");
    Json(snapshot).into_response()
}

/// Handles `POST /api/diagnostics/lock-telemetry/reset` without locking `CoreApi`.
async fn handle_reset_lock_telemetry(
    State(state): State<ServerState>,
    BoundedOptionalJson(_): BoundedOptionalJson<EmptyJsonObject>,
) -> Response {
    let snapshot = state.core().reset_lock_telemetry();
    middleware::log_debug(
        "core",
        "Handled POST /api/diagnostics/lock-telemetry/reset.",
    );
    Json(snapshot).into_response()
}

/// Handles `POST /api/logs/event`.
async fn handle_log_event(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<LogEventBody>,
) -> Result<Response, ServerError> {
    let fields = normalize_json_log_fields(payload.fields.as_ref());
    let response = run_blocking(move || {
        Ok(state.core().log_event(
            &payload.level,
            &payload.subsystem,
            &payload.event,
            &fields,
            payload.message.as_deref(),
        )?)
    })
    .await?;
    Ok(Json(response).into_response())
}

/// Handles `POST /api/plugins/logs/clear`.
async fn handle_plugin_clear_logs(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<PluginIdOnlyBody>,
) -> Result<Response, ServerError> {
    let snapshot =
        run_blocking(move || Ok(state.core().plugin_clear_logs(&payload.plugin_id)?)).await?;
    Ok(Json(snapshot).into_response())
}

/// Handles `POST /api/plugins/config/get`.
async fn handle_plugin_get_config(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<PluginConfigGetBody>,
) -> Result<Response, ServerError> {
    let value = run_blocking(move || {
        Ok(state.core().plugin_get_config(
            &payload.plugin_id,
            payload.scope,
            payload.key.as_deref(),
        )?)
    })
    .await?;
    middleware::log_debug("plugin", "Handled POST /api/plugins/config/get.");
    Ok(Json(value).into_response())
}

/// Handles `POST /api/plugins/diagnostics/lock-telemetry`.
async fn handle_plugin_get_lock_telemetry(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<PluginIdOnlyBody>,
) -> Result<Response, ServerError> {
    let snapshot =
        run_blocking(move || Ok(state.core().plugin_get_lock_telemetry(&payload.plugin_id)?))
            .await?;
    Ok(Json(snapshot).into_response())
}

/// Handles `POST /api/plugins/logs/get`.
async fn handle_plugin_get_logs(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<PluginIdOnlyBody>,
) -> Result<Response, ServerError> {
    let snapshot =
        run_blocking(move || Ok(state.core().plugin_get_logs(&payload.plugin_id)?)).await?;
    Ok(Json(snapshot).into_response())
}

/// Handles `POST /api/plugins/logs/since`.
async fn handle_plugin_get_logs_since(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<PluginGetLogsSinceBody>,
) -> Result<Response, ServerError> {
    let delta = run_blocking(move || {
        Ok(state
            .core()
            .plugin_get_logs_since(&payload.plugin_id, payload.after_seq)?)
    })
    .await?;
    Ok(Json(delta).into_response())
}

/// Handles `POST /api/plugins/logs/files`.
async fn handle_plugin_list_log_files(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<PluginIdOnlyBody>,
) -> Result<Response, ServerError> {
    let files =
        run_blocking(move || Ok(state.core().plugin_list_log_files(&payload.plugin_id)?)).await?;
    Ok(Json(files).into_response())
}

/// Handles `POST /api/plugins/logs/batch`.
async fn handle_plugin_log_batch(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<PluginLogBatchBody>,
) -> Result<Response, ServerError> {
    let response = run_blocking(move || {
        Ok(state
            .core()
            .plugin_log_batch(&payload.plugin_id, &payload.entries)?)
    })
    .await?;
    Ok(Json(response).into_response())
}

/// Handles `POST /api/plugins/logs/emit`.
async fn handle_plugin_log_event(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<PluginLogEventBody>,
) -> Result<Response, ServerError> {
    let fields = normalize_json_log_fields(payload.fields.as_ref());
    let response = run_blocking(move || {
        Ok(state.core().plugin_log_event(
            &payload.plugin_id,
            &payload.level,
            &payload.event,
            &fields,
            payload.message.as_deref(),
        )?)
    })
    .await?;
    Ok(Json(response).into_response())
}

/// Handles `POST /api/plugins/logs/read-file`.
async fn handle_plugin_read_log_file(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<PluginReadLogFileBody>,
) -> Result<Response, ServerError> {
    let content = run_blocking(move || {
        Ok(state
            .core()
            .plugin_read_log_file(&payload.plugin_id, &payload.file_name)?)
    })
    .await?;
    Ok(Json(content).into_response())
}

/// Handles `POST /api/plugins/diagnostics/lock-telemetry/reset`.
async fn handle_plugin_reset_lock_telemetry(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<PluginIdOnlyBody>,
) -> Result<Response, ServerError> {
    let snapshot = run_blocking(move || {
        Ok(state
            .core()
            .plugin_reset_lock_telemetry(&payload.plugin_id)?)
    })
    .await?;
    Ok(Json(snapshot).into_response())
}

/// Handles `POST /api/plugins/logs/reveal-dir`, validating permission and configuration before returning 501.
async fn handle_plugin_reveal_logs_directory(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<PluginIdOnlyBody>,
) -> Result<Response, ServerError> {
    let _ = run_blocking(move || {
        Ok(state
            .core()
            .plugin_resolve_log_directory(&payload.plugin_id)?)
    })
    .await?;
    Err(ServerError::ExternalOpenUnsupported)
}

/// Handles `POST /api/plugins/config/remove`.
async fn handle_plugin_remove_config_option(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<PluginConfigRemoveBody>,
) -> Result<Response, ServerError> {
    if let Some(scope) = payload.scope.as_ref() {
        state.ensure_config_option_mutation_allowed(scope, &payload.key)?;
    }
    let section = run_blocking(move || {
        Ok(state.core().plugin_remove_config_option(
            &payload.plugin_id,
            payload.scope,
            &payload.key,
        )?)
    })
    .await?;
    middleware::log_debug("plugin", "Handled POST /api/plugins/config/remove.");
    Ok(Json(section).into_response())
}

/// Handles `POST /api/plugins/config/set`.
async fn handle_plugin_set_config_option(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<PluginConfigSetBody>,
) -> Result<Response, ServerError> {
    if let Some(scope) = payload.scope.as_ref() {
        state.ensure_config_option_mutation_allowed(scope, &payload.key)?;
    }
    let section = run_blocking(move || {
        Ok(state.core().plugin_set_config_option(
            &payload.plugin_id,
            payload.scope,
            &payload.key,
            &payload.value,
        )?)
    })
    .await?;
    middleware::log_debug("plugin", "Handled POST /api/plugins/config/set.");
    Ok(Json(section).into_response())
}

/// Handles `POST /api/config/remove`.
async fn handle_remove_config_option(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<RemoveConfigBody>,
) -> Result<Response, ServerError> {
    state.ensure_config_option_mutation_allowed(&payload.scope, &payload.key)?;
    let snapshot = run_blocking(move || {
        Ok(state
            .core()
            .remove_config_option(payload.scope, &payload.key)?)
    })
    .await?;
    middleware::log_debug("transport", "Handled POST /api/config/remove.");
    Ok(Json(snapshot).into_response())
}

/// Handles `POST /api/config/save-raw`.
async fn handle_save_raw_config(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<SaveRawConfigBody>,
) -> Result<Response, ServerError> {
    let snapshot = run_blocking(move || state.save_raw_config_nom(&payload.raw_source)).await?;
    middleware::log_debug("transport", "Handled POST /api/config/save-raw.");
    Ok(Json(snapshot).into_response())
}

/// Handles `POST /api/config/set`.
async fn handle_set_config_option(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<SetConfigBody>,
) -> Result<Response, ServerError> {
    state.ensure_config_option_mutation_allowed(&payload.scope, &payload.key)?;
    let snapshot = run_blocking(move || {
        Ok(state
            .core()
            .set_config_option(payload.scope, &payload.key, &payload.value)?)
    })
    .await?;
    middleware::log_debug("transport", "Handled POST /api/config/set.");
    Ok(Json(snapshot).into_response())
}
