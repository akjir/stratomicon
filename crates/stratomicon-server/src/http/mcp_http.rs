// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Streamable HTTP MCP `2026-07-28` request validation, body bounds, and route handlers.

use axum::extract::{Request, State};
use axum::http::header::{HeaderValue, ACCEPT, ALLOW, CONTENT_TYPE};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, post};
use axum::{Json, Router};
use stratomicon_core::{LogLevel, LogSubsystem, PerfTraceSpan};
use stratomicon_library::{
    accepts_json_media_type, is_json_content_type, is_valid_http_field_value,
};

use crate::error::ServerError;
use crate::mcp::{self, McpDispatchPlan, McpHttpHeaderContext, McpWireOutcome};
use crate::state::{run_blocking, ServerState};

use super::middleware;

/// Maximum number of `Accept` header entries inspected on a single `POST /mcp` request.
const MAX_ACCEPT_HEADER_VALUES: usize = 16;

/// Builds the sub-router for `/mcp`, suppressing Axum's automatic `Allow` injection via `any(...)`
/// merge so `Allow: POST` is emitted strictly on `405 Method Not Allowed` when MCP is enabled.
pub(super) fn router() -> Router<ServerState> {
    Router::new().route(
        "/mcp",
        post(handle_mcp_post).merge(any(handle_mcp_method_not_allowed)),
    )
}

/// Handles unsupported HTTP methods on `/mcp` (`GET`, `DELETE`, `PUT`, `PATCH`, `HEAD`) with
/// `404 Not Found` when MCP is disabled, `500` when core state is poisoned, or `405` (`Allow: POST`).
async fn handle_mcp_method_not_allowed(
    State(state): State<ServerState>,
) -> Result<Response, ServerError> {
    if !state.is_mcp_enabled()? {
        log_mcp_http_rejection(&state, "mcp_disabled", StatusCode::NOT_FOUND, None);
        return Err(ServerError::StaticAssetNotFound);
    }
    log_mcp_http_rejection(
        &state,
        "method_not_allowed",
        StatusCode::METHOD_NOT_ALLOWED,
        None,
    );
    let mut response = StatusCode::METHOD_NOT_ALLOWED.into_response();
    response
        .headers_mut()
        .insert(ALLOW, HeaderValue::from_static("POST"));
    Ok(response)
}

/// Handles stateless `POST /mcp` Streamable HTTP MCP `2026-07-28` requests and notifications.
///
/// Checks `server.mcp_enabled` lock-free and dispatches static metadata methods, notifications,
/// and parse/validation errors inline on the async worker without spawning a blocking thread.
async fn handle_mcp_post(
    State(state): State<ServerState>,
    request: Request,
) -> Result<Response, ServerError> {
    let trace_span = PerfTraceSpan::start_if(state.core().should_log_core(LogLevel::Trace));
    if !state.is_mcp_enabled()? {
        log_mcp_http_rejection(&state, "mcp_disabled", StatusCode::NOT_FOUND, None);
        record_mcp_http_trace(&state, trace_span, 0, "rejected", StatusCode::NOT_FOUND);
        return Err(ServerError::StaticAssetNotFound);
    }

    if let Err(error) = validate_mcp_content_type(request.headers()) {
        log_mcp_http_rejection(&state, error.code(), error.status_code(), None);
        record_mcp_http_trace(&state, trace_span, 0, "rejected", error.status_code());
        return Err(error);
    }
    if let Err(error) = validate_mcp_accept_header(request.headers()) {
        log_mcp_http_rejection(&state, error.code(), error.status_code(), None);
        record_mcp_http_trace(&state, trace_span, 0, "rejected", error.status_code());
        return Err(error);
    }

    let header_context = McpHttpHeaderContext::from_header_map(request.headers());
    let body = match middleware::read_bounded_body(request, &state).await {
        Ok(bytes) => bytes,
        Err(error) => {
            log_mcp_http_rejection(&state, error.code(), error.status_code(), None);
            record_mcp_http_trace(&state, trace_span, 0, "rejected", error.status_code());
            return Err(error);
        }
    };
    let request_bytes = body.len();

    let (dispatch_kind, outcome) = match mcp::prepare_mcp_http_message(&header_context, &body) {
        McpDispatchPlan::Immediate(immediate) => {
            if let McpWireOutcome::Response {
                http_status,
                ref payload,
            } = immediate
            {
                if let Some(rpc_code) = payload
                    .get("error")
                    .and_then(|err| err.get("code"))
                    .and_then(serde_json::Value::as_i64)
                {
                    log_mcp_http_rejection(&state, "invalid_request", http_status, Some(rpc_code));
                }
            }
            ("immediate", immediate)
        }
        McpDispatchPlan::Live(live_request) => {
            let live_state = state.clone();
            let live_outcome =
                run_blocking(move || Ok(mcp::execute_live_mcp_request(&live_state, live_request)))
                    .await?;
            ("live", live_outcome)
        }
    };
    let outcome_kind = match &outcome {
        McpWireOutcome::NoResponse => "notification",
        McpWireOutcome::Response { .. } => dispatch_kind,
        McpWireOutcome::StaticResult { .. } => "static",
    };
    let response = build_mcp_post_response(outcome)?;
    record_mcp_http_trace(
        &state,
        trace_span,
        request_bytes,
        outcome_kind,
        response.status(),
    );
    Ok(response)
}

/// Logs a sanitized `Warn` diagnostic entry when an incoming HTTP MCP request is rejected.
fn log_mcp_http_rejection(
    state: &ServerState,
    reason: &'static str,
    status: StatusCode,
    rpc_code: Option<i64>,
) {
    state.log_event_lazy_async(
        LogLevel::Warn,
        LogSubsystem::Mcp,
        "mcp.request.rejected",
        None,
        move |fields| {
            fields.insert("reason".to_owned(), reason.to_owned());
            if let Some(code) = rpc_code {
                fields.insert("rpc_code".to_owned(), code.to_string());
            }
            fields.insert("status".to_owned(), status.as_u16().to_string());
            fields.insert("transport".to_owned(), "http".to_owned());
        },
    );
}

/// Records a `LogLevel::Trace` latency telemetry entry for one Streamable HTTP MCP request.
fn record_mcp_http_trace(
    state: &ServerState,
    trace_span: PerfTraceSpan,
    bytes: usize,
    outcome: &'static str,
    status: StatusCode,
) {
    trace_span.finish_with(|duration_us, duration_ms| {
        state.log_event_lazy_async(
            LogLevel::Trace,
            LogSubsystem::Mcp,
            "mcp.request",
            None,
            move |fields| {
                fields.insert("bytes".to_owned(), bytes.to_string());
                fields.insert("duration_ms".to_owned(), duration_ms);
                fields.insert("duration_us".to_owned(), duration_us.to_string());
                fields.insert("outcome".to_owned(), outcome.to_owned());
                fields.insert("status".to_owned(), status.as_u16().to_string());
                fields.insert("transport".to_owned(), "http".to_owned());
            },
        );
    });
}

/// Converts a completed [`McpWireOutcome`] into an HTTP `200`/`400`/`404` JSON or `202 Accepted` response.
fn build_mcp_post_response(outcome: McpWireOutcome) -> Result<Response, ServerError> {
    match outcome {
        McpWireOutcome::NoResponse => Ok(StatusCode::ACCEPTED.into_response()),
        McpWireOutcome::Response {
            http_status,
            payload,
        } => Ok((http_status, Json(payload)).into_response()),
        McpWireOutcome::StaticResult { id, result } => {
            let bytes = mcp::encode_static_jsonrpc_result(&id, result)?;
            Ok((
                StatusCode::OK,
                [(CONTENT_TYPE, HeaderValue::from_static("application/json"))],
                bytes,
            )
                .into_response())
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
