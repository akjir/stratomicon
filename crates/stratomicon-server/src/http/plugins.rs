// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Plugin discovery, policy, command invocation, and asset delivery HTTP routes.

use std::borrow::Cow;

use axum::extract::State;
use axum::http::{HeaderMap, Method, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{Map as JsonMap, Value as JsonValue};

use crate::error::ServerError;
use crate::security;
use crate::state::{run_blocking, ServerState};

use super::binary::{self, IfRangeHeader};
use super::middleware::{self, BoundedJson, BoundedOptionalJson, EmptyJsonObject};

/// Request wrapper for `POST /api/plugins/invoke`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct InvokePluginBody {
    command: String,
    payload: Option<JsonValue>,
    plugin_id: String,
}

/// Request wrapper for `POST /api/plugins/external-allowed`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SetAllowExternalPluginsBody {
    allowed: bool,
}

/// Request wrapper for `POST /api/plugins/wasm-enabled`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SetGlobalWasmBody {
    enabled: bool,
}

/// Request wrapper for `POST /api/plugins/enabled`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SetPluginEnabledBody {
    enabled: bool,
    plugin_id: String,
}

/// Request wrapper for `POST /api/plugins/host-permissions`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SetPluginHostPermissionsBody {
    permissions: Vec<String>,
    plugin_id: String,
}

/// Request wrapper for `POST /api/plugins/wasm-approval`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SetPluginWasmApprovalBody {
    approved: bool,
    plugin_id: String,
}

/// Builds the sub-router for plugin lifecycle, policy, command, and asset HTTP endpoints.
pub(super) fn router() -> Router<ServerState> {
    Router::new()
        .route("/api/plugins", get(handle_list_plugins))
        .route("/api/plugins/invoke", post(handle_invoke_plugin_command))
        .route("/api/plugins/reload", post(handle_reload_external_plugins))
        .route("/api/plugins/enabled", post(handle_set_plugin_enabled))
        .route(
            "/api/plugins/external-allowed",
            post(handle_set_allow_external_plugins),
        )
        .route(
            "/api/plugins/wasm-enabled",
            post(handle_set_global_wasm_enabled),
        )
        .route(
            "/api/plugins/host-permissions",
            post(handle_set_plugin_host_permissions),
        )
        .route(
            "/api/plugins/wasm-approval",
            post(handle_set_plugin_wasm_approval),
        )
        .route(
            "/api/plugins/{plugin_id}/assets/{*asset_path}",
            get(handle_plugin_asset),
        )
}

/// Handles `POST /api/plugins/invoke`.
async fn handle_invoke_plugin_command(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<InvokePluginBody>,
) -> Result<Response, ServerError> {
    let command_payload = payload
        .payload
        .unwrap_or_else(|| JsonValue::Object(JsonMap::new()));
    let result = run_blocking(move || {
        Ok(state.core().invoke_plugin_command(
            &payload.plugin_id,
            &payload.command,
            &command_payload,
        )?)
    })
    .await?;
    middleware::log_debug("plugin", "Handled POST /api/plugins/invoke.");
    Ok(Json(result).into_response())
}

/// Handles `GET /api/plugins`.
async fn handle_list_plugins(State(state): State<ServerState>) -> Result<Response, ServerError> {
    let plugins = run_blocking(move || Ok(state.core().list_plugins()?)).await?;
    middleware::log_debug("plugin", "Handled GET /api/plugins.");
    Ok(Json(plugins).into_response())
}

/// Handles `GET` and `HEAD /api/plugins/{plugin_id}/assets/{*asset_path}` with zero-read
/// `304`/`HEAD`/`416` and bounded `Range` `206`.
async fn handle_plugin_asset(
    State(state): State<ServerState>,
    method: Method,
    headers: HeaderMap,
    uri: Uri,
) -> Result<Response, ServerError> {
    let remainder = uri
        .path()
        .strip_prefix("/api/plugins/")
        .ok_or(ServerError::InvalidPathSegment)?;
    let (raw_plugin_id, raw_asset_path) = remainder
        .split_once("/assets/")
        .ok_or(ServerError::InvalidPathSegment)?;
    let plugin_id = security::percent_decode_single_segment(raw_plugin_id)?;
    let asset_path = security::percent_decode_relative_path(raw_asset_path)?;
    let if_none_match = binary::extract_if_none_match_header(&headers).map(Cow::into_owned);
    let (if_range, range_header) = match binary::extract_if_range_header(&headers) {
        IfRangeHeader::Absent => (
            None,
            binary::extract_single_range_header(&headers).map(str::to_owned),
        ),
        IfRangeHeader::Invalid => (None, None),
        IfRangeHeader::StrongTag(tag) => {
            let range = binary::extract_single_range_header(&headers).map(str::to_owned);
            let strong_if_range = range.is_some().then(|| tag.to_owned());
            (strong_if_range, range)
        }
    };
    let is_head = method == Method::HEAD;
    let outcome = run_blocking(move || {
        if is_head {
            Ok(state.core().head_plugin_asset_conditional_with_if_range(
                &plugin_id,
                &asset_path,
                if_none_match.as_deref(),
                if_range.as_deref(),
                range_header.as_deref(),
            )?)
        } else {
            Ok(state.core().read_plugin_asset_conditional_with_if_range(
                &plugin_id,
                &asset_path,
                if_none_match.as_deref(),
                if_range.as_deref(),
                range_header.as_deref(),
            )?)
        }
    })
    .await?;
    middleware::log_debug("plugin", "Handled GET /api/plugins/{plugin_id}/assets.");
    Ok(binary::build_plugin_asset_binary_response(outcome))
}

/// Handles `POST /api/plugins/reload`.
async fn handle_reload_external_plugins(
    State(state): State<ServerState>,
    BoundedOptionalJson(_): BoundedOptionalJson<EmptyJsonObject>,
) -> Result<Response, ServerError> {
    let plugins = run_blocking(move || Ok(state.core().reload_external_plugins()?)).await?;
    middleware::log_debug("plugin", "Handled POST /api/plugins/reload.");
    Ok(Json(plugins).into_response())
}

/// Handles `POST /api/plugins/external-allowed`.
async fn handle_set_allow_external_plugins(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<SetAllowExternalPluginsBody>,
) -> Result<Response, ServerError> {
    state.ensure_plugin_policy_mutation_allowed("/api/plugins/external-allowed")?;
    let plugins =
        run_blocking(move || Ok(state.core().set_allow_external_plugins(payload.allowed)?)).await?;
    middleware::log_debug("plugin", "Handled POST /api/plugins/external-allowed.");
    Ok(Json(plugins).into_response())
}

/// Handles `POST /api/plugins/wasm-enabled`.
async fn handle_set_global_wasm_enabled(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<SetGlobalWasmBody>,
) -> Result<Response, ServerError> {
    state.ensure_plugin_policy_mutation_allowed("/api/plugins/wasm-enabled")?;
    let plugins =
        run_blocking(move || Ok(state.core().set_global_wasm_enabled(payload.enabled)?)).await?;
    middleware::log_debug("plugin", "Handled POST /api/plugins/wasm-enabled.");
    Ok(Json(plugins).into_response())
}

/// Handles `POST /api/plugins/enabled`.
async fn handle_set_plugin_enabled(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<SetPluginEnabledBody>,
) -> Result<Response, ServerError> {
    let descriptor = run_blocking(move || {
        Ok(state
            .core()
            .set_plugin_enabled(&payload.plugin_id, payload.enabled)?)
    })
    .await?;
    middleware::log_debug("plugin", "Handled POST /api/plugins/enabled.");
    Ok(Json(descriptor).into_response())
}

/// Handles `POST /api/plugins/host-permissions`.
async fn handle_set_plugin_host_permissions(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<SetPluginHostPermissionsBody>,
) -> Result<Response, ServerError> {
    state.ensure_plugin_policy_mutation_allowed("/api/plugins/host-permissions")?;
    let descriptor = run_blocking(move || {
        Ok(state
            .core()
            .set_plugin_host_permissions(&payload.plugin_id, &payload.permissions)?)
    })
    .await?;
    middleware::log_debug("plugin", "Handled POST /api/plugins/host-permissions.");
    Ok(Json(descriptor).into_response())
}

/// Handles `POST /api/plugins/wasm-approval`.
async fn handle_set_plugin_wasm_approval(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<SetPluginWasmApprovalBody>,
) -> Result<Response, ServerError> {
    state.ensure_plugin_policy_mutation_allowed("/api/plugins/wasm-approval")?;
    let descriptor = run_blocking(move || {
        Ok(state
            .core()
            .set_plugin_wasm_approval(&payload.plugin_id, payload.approved)?)
    })
    .await?;
    middleware::log_debug("plugin", "Handled POST /api/plugins/wasm-approval.");
    Ok(Json(descriptor).into_response())
}
