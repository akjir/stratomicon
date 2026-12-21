// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Streamable HTTP MCP `2026-07-28` request validation, body bounds, and route handlers.

use std::time::Duration;

use axum::body::to_bytes;
use axum::extract::{Request, State};
use axum::http::header::{HeaderValue, ACCEPT, ALLOW, CONTENT_TYPE};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use stratomicon_library::{
    accepts_json_media_type, is_json_content_type, is_valid_http_field_value,
};

use crate::error::ServerError;
use crate::mcp::{self, McpHttpHeaderContext, McpOutcome};
use crate::state::{run_blocking, ServerState};

use super::middleware::{self, MAX_HTTP_BODY_BYTES};

/// Maximum number of `Accept` header entries inspected on a single `POST /mcp` request.
const MAX_ACCEPT_HEADER_VALUES: usize = 16;

/// Maximum time allowed to read a single `POST /mcp` HTTP request body before aborting.
const MCP_BODY_READ_TIMEOUT: Duration = Duration::from_secs(30);

/// Handles unsupported HTTP methods on `/mcp` (`GET`, `DELETE`, `PUT`, `PATCH`, `HEAD`) with
/// `404 Not Found` when MCP is disabled or `405 Method Not Allowed` (`Allow: POST`) when enabled.
pub(super) async fn handle_mcp_method_not_allowed(
    State(state): State<ServerState>,
) -> Result<Response, ServerError> {
    let mcp_enabled = run_blocking(move || state.is_mcp_enabled()).await?;
    if !mcp_enabled {
        return Err(ServerError::StaticAssetNotFound);
    }
    let mut response = StatusCode::METHOD_NOT_ALLOWED.into_response();
    response
        .headers_mut()
        .insert(ALLOW, HeaderValue::from_static("POST"));
    Ok(response)
}

/// Handles stateless `POST /mcp` Streamable HTTP MCP `2026-07-28` requests and notifications.
pub(super) async fn handle_mcp_post(
    State(state): State<ServerState>,
    request: Request,
) -> Result<Response, ServerError> {
    let enable_check_state = state.clone();
    let mcp_enabled = run_blocking(move || enable_check_state.is_mcp_enabled()).await?;
    if !mcp_enabled {
        return Err(ServerError::StaticAssetNotFound);
    }

    validate_mcp_content_type(request.headers())?;
    validate_mcp_accept_header(request.headers())?;
    middleware::check_declared_content_length(request.headers())?;

    let header_context = McpHttpHeaderContext::from_header_map(request.headers());
    let mut shutdown_receiver = state.subscribe_shutdown();
    let body = tokio::select! {
        biased;
        () = middleware::wait_for_shutdown(&mut shutdown_receiver) => {
            return Err(ServerError::StateUnavailable);
        }
        read_result = tokio::time::timeout(
            MCP_BODY_READ_TIMEOUT,
            to_bytes(request.into_body(), MAX_HTTP_BODY_BYTES.saturating_add(1)),
        ) => {
            let inner = read_result.map_err(|_| ServerError::BadRequest {
                code: "request_timeout",
                message: "Timed out while reading MCP HTTP request body.",
            })?;
            inner.map_err(|error| middleware::classify_body_read_error(&error))?
        }
    };
    if body.len() > MAX_HTTP_BODY_BYTES {
        return Err(ServerError::PayloadTooLarge);
    }

    let outcome =
        run_blocking(move || Ok(mcp::handle_mcp_http_message(&state, &header_context, &body)))
            .await?;
    Ok(build_mcp_post_response(outcome))
}

/// Converts a completed [`McpOutcome`] into an HTTP `200`/`400`/`404` JSON or `202 Accepted` response.
fn build_mcp_post_response(outcome: McpOutcome) -> Response {
    match outcome {
        McpOutcome::NoResponse => {
            middleware::log_debug("mcp", "Handled MCP notification with 202 Accepted.");
            StatusCode::ACCEPTED.into_response()
        }
        McpOutcome::Response {
            http_status,
            payload,
        } => {
            middleware::log_debug("mcp", "Handled stateless MCP 2026-07-28 HTTP request.");
            (http_status, Json(payload)).into_response()
        }
    }
}

/// Validates optional `Accept` headers on `POST /mcp` against RFC 9110 `application/json` matching.
fn validate_mcp_accept_header(headers: &HeaderMap) -> Result<(), ServerError> {
    let mut accept_values = Vec::new();
    for raw_value in headers.get_all(ACCEPT) {
        if accept_values.len() >= MAX_ACCEPT_HEADER_VALUES {
            return Err(ServerError::NotAcceptable);
        }
        if !is_valid_http_field_value(raw_value.as_bytes()) {
            return Err(ServerError::NotAcceptable);
        }
        let text = raw_value.to_str().map_err(|_| ServerError::NotAcceptable)?;
        accept_values.push(text);
    }
    if !accepts_json_media_type(&accept_values) {
        return Err(ServerError::NotAcceptable);
    }
    Ok(())
}

/// Validates a single RFC 9110 `Content-Type: application/json` (optional UTF-8 charset) header.
fn validate_mcp_content_type(headers: &HeaderMap) -> Result<(), ServerError> {
    let mut values = headers.get_all(CONTENT_TYPE).iter();
    let Some(first) = values.next() else {
        return Err(ServerError::UnsupportedMediaType);
    };
    if values.next().is_some() {
        return Err(ServerError::UnsupportedMediaType);
    }
    let text = first
        .to_str()
        .map_err(|_| ServerError::UnsupportedMediaType)?;
    if !is_json_content_type(text) {
        return Err(ServerError::UnsupportedMediaType);
    }
    Ok(())
}
