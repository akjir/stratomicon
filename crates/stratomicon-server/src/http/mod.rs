// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! `axum` HTTP router exposing the Stratomicon REST API and Streamable HTTP MCP transport.

mod config_logs;
mod documents;
mod files;
mod plugins;
mod vaults;

use std::env;
use std::net::SocketAddr;

use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, Request, State};
use axum::http::header::{
    HeaderName, HeaderValue, ACCESS_CONTROL_ALLOW_HEADERS, ACCESS_CONTROL_ALLOW_METHODS,
    ACCESS_CONTROL_ALLOW_ORIGIN, ACCESS_CONTROL_EXPOSE_HEADERS, ALLOW, AUTHORIZATION,
    CACHE_CONTROL, CONTENT_TYPE, ORIGIN, VARY, WWW_AUTHENTICATE,
};
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::middleware::{self, Next};
use axum::response::sse::{KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use tokio::net::TcpListener;
use tokio::sync::oneshot;
use tokio::task::JoinHandle;

use crate::config::LOG_LEVEL_ENV_VAR;
use crate::error::ServerError;
use crate::events::SseEventStream;
use crate::mcp::{self, McpOutcome};
use crate::security;
use crate::state::ServerState;

/// Maximum permitted HTTP JSON request body size (4 MiB).
pub const MAX_HTTP_BODY_BYTES: usize = 4 * 1024 * 1024;

/// Canonical application name included in liveness responses.
const APPLICATION_NAME: &str = "Stratomicon";

/// Standard Server-Sent Events header carrying the last sequence ID seen by a reconnecting client.
const LAST_EVENT_ID_HEADER: HeaderName = HeaderName::from_static("last-event-id");

/// Custom HTTP header carrying the Streamable HTTP MCP session identifier.
const MCP_SESSION_HEADER: HeaderName = HeaderName::from_static("mcp-session-id");

/// Security header disabling MIME type sniffing on served vault and plugin assets.
const NOSNIFF_HEADER: HeaderName = HeaderName::from_static("x-content-type-options");

/// Reverse-proxy header disabling response buffering for Server-Sent Events streams.
const SSE_BUFFERING_HEADER: HeaderName = HeaderName::from_static("x-accel-buffering");

/// Handle controlling a running background `axum` HTTP/MCP server task (for embedded desktop mode).
pub struct RunningServerHandle {
    join_handle: Option<JoinHandle<()>>,
    local_addr: SocketAddr,
    shutdown_sender: Option<oneshot::Sender<()>>,
}

impl RunningServerHandle {
    /// Returns true while the background server task has not finished.
    #[must_use]
    pub fn is_running(&self) -> bool {
        self.join_handle
            .as_ref()
            .is_some_and(|handle| !handle.is_finished())
    }

    /// Returns the actual bound local socket address of the running server.
    #[must_use]
    pub const fn local_addr(&self) -> SocketAddr {
        self.local_addr
    }

    /// Signals graceful shutdown and awaits server termination so the TCP port is released.
    pub async fn stop(mut self) {
        if let Some(sender) = self.shutdown_sender.take() {
            let _ = sender.send(());
        }
        if let Some(handle) = self.join_handle.take() {
            let _ = handle.await;
        }
    }
}

impl Drop for RunningServerHandle {
    fn drop(&mut self) {
        if let Some(sender) = self.shutdown_sender.take() {
            let _ = sender.send(());
        }
    }
}

/// Response payload for `GET /health`.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct HealthResponse {
    application_name: &'static str,
    core_version: &'static str,
    status: &'static str,
    vault_open: bool,
}

/// Request wrapper for endpoints accepting a single `relativePath` string.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RelativePathBody {
    relative_path: String,
}

/// Builds the complete `axum` router for `/health`, `/api/*`, `/mcp`, and optional frontend assets.
pub fn build_router(state: ServerState) -> Router {
    Router::new()
        .route("/health", get(handle_health))
        .route("/api/events", get(handle_events_sse))
        .merge(config_logs::router())
        .merge(vaults::router())
        .merge(documents::router())
        .merge(files::router())
        .merge(plugins::router())
        .route(
            "/mcp",
            post(handle_mcp_post)
                .delete(handle_mcp_delete)
                .get(handle_mcp_get),
        )
        .route("/", get(handle_static_index))
        .fallback(get(handle_static_asset))
        .layer(DefaultBodyLimit::max(MAX_HTTP_BODY_BYTES))
        .layer(middleware::from_fn_with_state(
            state.clone(),
            security_middleware,
        ))
        .with_state(state)
}

/// Binds a TCP listener and runs the `axum` HTTP server until shutdown signal.
///
/// # Errors
///
/// Returns [`ServerError`] if binding or serving fails.
pub async fn run_http_server(
    bind_address: SocketAddr,
    state: ServerState,
) -> Result<(), ServerError> {
    let listener = TcpListener::bind(bind_address).await?;
    let local_address = listener.local_addr()?;
    state.set_listen_address(Some(local_address));
    eprintln!(
        "[info][transport] Stratomicon HTTP and MCP server listening on http://{local_address}"
    );
    let router = build_router(state.clone());
    let serve_result = axum::serve(listener, router)
        .with_graceful_shutdown(shutdown_signal())
        .await;
    state.set_listen_address(None);
    serve_result?;
    Ok(())
}

/// Binds a TCP listener and spawns the `axum` HTTP/MCP server in a background task with graceful shutdown.
///
/// # Errors
///
/// Returns [`ServerError`] if binding the requested local socket address fails.
pub async fn spawn_http_server(
    bind_address: SocketAddr,
    state: ServerState,
) -> Result<RunningServerHandle, ServerError> {
    let listener = TcpListener::bind(bind_address).await?;
    let local_addr = listener.local_addr()?;
    state.set_listen_address(Some(local_addr));
    let router = build_router(state.clone());
    let (shutdown_sender, shutdown_receiver) = oneshot::channel::<()>();

    let join_handle = tokio::spawn(async move {
        let _ = axum::serve(listener, router)
            .with_graceful_shutdown(async {
                let _ = shutdown_receiver.await;
            })
            .await;
        state.set_listen_address(None);
    });

    Ok(RunningServerHandle {
        join_handle: Some(join_handle),
        local_addr,
        shutdown_sender: Some(shutdown_sender),
    })
}

/// Attaches safe loopback CORS headers onto `headers` when a validated origin is supplied.
fn apply_loopback_cors_headers(headers: &mut HeaderMap, origin: Option<&str>) {
    headers.insert(VARY, HeaderValue::from_static("Origin"));
    headers.insert(
        ACCESS_CONTROL_EXPOSE_HEADERS,
        HeaderValue::from_static("Mcp-Session-Id"),
    );
    if let Some(allowed_origin) = origin {
        if let Ok(value) = HeaderValue::from_str(allowed_origin) {
            headers.insert(ACCESS_CONTROL_ALLOW_ORIGIN, value);
        }
    }
}

/// Builds a binary HTTP response with explicit `Content-Type` and `X-Content-Type-Options: nosniff`.
fn build_binary_response(bytes: Vec<u8>, content_type: &'static str) -> Response {
    let mut response = (StatusCode::OK, bytes).into_response();
    let headers = response.headers_mut();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static(content_type));
    headers.insert(NOSNIFF_HEADER, HeaderValue::from_static("nosniff"));
    response
}

/// Handles `GET /api/events` as a Server-Sent Events stream with optional `Last-Event-ID` or `?since=` replay.
async fn handle_events_sse(
    State(state): State<ServerState>,
    headers: HeaderMap,
    uri: Uri,
) -> Result<Response, ServerError> {
    let since = parse_sse_since_sequence(&headers, uri.query());
    let setup = state.prepare_event_stream(since)?;
    let stream = SseEventStream::spawn(setup);
    let mut response = Sse::new(stream)
        .keep_alive(KeepAlive::default())
        .into_response();
    let response_headers = response.headers_mut();
    response_headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-cache"));
    response_headers.insert(SSE_BUFFERING_HEADER, HeaderValue::from_static("no"));
    log_debug("transport", "Opened GET /api/events SSE stream.");
    Ok(response)
}

/// Handles `GET /health`.
async fn handle_health(State(state): State<ServerState>) -> Result<Response, ServerError> {
    let runtime = state.get_runtime_status()?;
    let vault_open = state.is_vault_open()?;
    Ok(Json(HealthResponse {
        application_name: APPLICATION_NAME,
        core_version: runtime.core_version,
        status: runtime.health,
        vault_open,
    })
    .into_response())
}

/// Handles `DELETE /mcp` by terminating an existing Streamable HTTP MCP session.
async fn handle_mcp_delete(
    State(state): State<ServerState>,
    headers: HeaderMap,
) -> Result<Response, ServerError> {
    if !state.is_mcp_enabled()? {
        return Err(ServerError::StaticAssetNotFound);
    }
    let session_id = headers
        .get(&MCP_SESSION_HEADER)
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or(ServerError::BadRequest {
            code: "missing_mcp_session_id",
            message: "Mcp-Session-Id header is required to terminate a session.",
        })?;
    if !state.remove_mcp_session(session_id)? {
        return Err(ServerError::SessionNotFound);
    }
    log_debug("mcp", "Terminated MCP HTTP session.");
    Ok(StatusCode::NO_CONTENT.into_response())
}

/// Handles `GET /mcp` by returning `405 Method Not Allowed` per MCP Streamable HTTP spec.
async fn handle_mcp_get(State(state): State<ServerState>) -> Result<Response, ServerError> {
    if !state.is_mcp_enabled()? {
        return Err(ServerError::StaticAssetNotFound);
    }
    let mut response = StatusCode::METHOD_NOT_ALLOWED.into_response();
    response
        .headers_mut()
        .insert(ALLOW, HeaderValue::from_static("POST, DELETE"));
    Ok(response)
}

/// Handles `POST /mcp` Streamable HTTP JSON-RPC 2.0 requests and notifications.
async fn handle_mcp_post(
    State(state): State<ServerState>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Response, ServerError> {
    if !state.is_mcp_enabled()? {
        return Err(ServerError::StaticAssetNotFound);
    }
    if body.len() > MAX_HTTP_BODY_BYTES {
        return Err(ServerError::PayloadTooLarge);
    }
    if let Some(session_header) = headers.get(&MCP_SESSION_HEADER) {
        let session_id = session_header
            .to_str()
            .map(str::trim)
            .map_err(|_| ServerError::SessionNotFound)?;
        if !state.has_mcp_session(session_id)? {
            return Err(ServerError::SessionNotFound);
        }
    }

    match mcp::handle_mcp_raw_message(&state, &body) {
        McpOutcome::NoResponse => {
            log_debug("mcp", "Handled MCP notification with 202 Accepted.");
            Ok(StatusCode::ACCEPTED.into_response())
        }
        McpOutcome::Response {
            initialize_succeeded,
            payload,
        } => {
            let mut response = (StatusCode::OK, Json(payload)).into_response();
            if initialize_succeeded {
                let session_id = state.create_mcp_session()?;
                if let Ok(header_value) = HeaderValue::from_str(&session_id) {
                    response
                        .headers_mut()
                        .insert(MCP_SESSION_HEADER, header_value);
                }
            }
            log_debug("mcp", "Handled MCP JSON-RPC HTTP request.");
            Ok(response)
        }
    }
}

/// Handles fallback `GET /{*path}` for optional local static frontend debugging.
async fn handle_static_asset(
    State(state): State<ServerState>,
    uri: Uri,
) -> Result<Response, ServerError> {
    let Some(frontend_dir) = state.frontend_dir() else {
        return Err(ServerError::StaticAssetNotFound);
    };
    let raw_path = uri.path().trim_start_matches('/');
    if raw_path.starts_with("api/") || raw_path == "api" || raw_path == "mcp" {
        return Err(ServerError::StaticAssetNotFound);
    }
    let (bytes, content_type) = security::resolve_contained_static_file(frontend_dir, raw_path)?;
    Ok(build_binary_response(bytes, content_type))
}

/// Handles `GET /` by serving `index.html` when static frontend debugging is configured.
async fn handle_static_index(State(state): State<ServerState>) -> Result<Response, ServerError> {
    let Some(frontend_dir) = state.frontend_dir() else {
        return Err(ServerError::StaticAssetNotFound);
    };
    let (bytes, content_type) =
        security::resolve_contained_static_file(frontend_dir, "index.html")?;
    Ok(build_binary_response(bytes, content_type))
}

/// Returns true when the requested URI path requires bearer authentication if configured.
fn is_auth_protected_path(path: &str) -> bool {
    path == "/mcp" || path == "/api" || path.starts_with("/api/")
}

/// Emits a structured stderr debug log line when `STRATOMICON_LOG=debug` is set.
fn log_debug(subsystem: &str, message: &str) {
    let is_debug = env::var(LOG_LEVEL_ENV_VAR)
        .ok()
        .is_some_and(|value| value.trim().eq_ignore_ascii_case("debug"));
    if is_debug {
        eprintln!("[debug][{subsystem}] {message}");
    }
}

/// Deserializes a required JSON request body into `T`, returning sanitized errors on failure.
fn parse_json_body<T: DeserializeOwned>(body: &[u8]) -> Result<T, ServerError> {
    if body.len() > MAX_HTTP_BODY_BYTES {
        return Err(ServerError::PayloadTooLarge);
    }
    serde_json::from_slice(body).map_err(|_| ServerError::InvalidJsonPayload)
}

/// Deserializes an optional JSON request body into `T`, defaulting when the body is empty.
fn parse_optional_json_body<T: Default + DeserializeOwned>(body: &[u8]) -> Result<T, ServerError> {
    if body.len() > MAX_HTTP_BODY_BYTES {
        return Err(ServerError::PayloadTooLarge);
    }
    if body.iter().all(u8::is_ascii_whitespace) {
        return Ok(T::default());
    }
    serde_json::from_slice(body).map_err(|_| ServerError::InvalidJsonPayload)
}

/// Parses an optional SSE replay sequence number from `Last-Event-ID` or `?since=<u64>`.
fn parse_sse_since_sequence(headers: &HeaderMap, raw_query: Option<&str>) -> Option<u64> {
    if let Some(header_value) = headers
        .get(&LAST_EVENT_ID_HEADER)
        .and_then(|value| value.to_str().ok())
    {
        if let Ok(parsed) = header_value.trim().parse::<u64>() {
            return Some(parsed);
        }
    }
    let query = raw_query?;
    for pair in query.split('&') {
        let Some((key, value)) = pair.split_once('=') else {
            continue;
        };
        if key == "since" {
            if let Ok(parsed) = value.trim().parse::<u64>() {
                return Some(parsed);
            }
        }
    }
    None
}

/// Enforces loopback `Origin` validation, CORS preflight, and optional bearer token authentication.
async fn security_middleware(
    State(state): State<ServerState>,
    request: Request,
    next: Next,
) -> Response {
    let validated_origin = match validate_request_origin(request.headers()) {
        Ok(origin) => origin,
        Err(error) => return error.into_response(),
    };

    if request.method() == Method::OPTIONS {
        let mut preflight = StatusCode::NO_CONTENT.into_response();
        let headers = preflight.headers_mut();
        apply_loopback_cors_headers(headers, validated_origin.as_deref());
        headers.insert(
            ACCESS_CONTROL_ALLOW_METHODS,
            HeaderValue::from_static("GET, POST, DELETE, OPTIONS"),
        );
        headers.insert(
            ACCESS_CONTROL_ALLOW_HEADERS,
            HeaderValue::from_static(
                "Authorization, Content-Type, Accept, Last-Event-ID, Mcp-Session-Id, Mcp-Protocol-Version",
            ),
        );
        return preflight;
    }

    if state.requires_auth() && is_auth_protected_path(request.uri().path()) {
        let token = request
            .headers()
            .get(AUTHORIZATION)
            .and_then(|value| value.to_str().ok())
            .and_then(security::extract_bearer_token);
        if !state.verify_auth_token(token) {
            let mut unauthorized = ServerError::AuthRequired.into_response();
            unauthorized
                .headers_mut()
                .insert(WWW_AUTHENTICATE, HeaderValue::from_static("Bearer"));
            apply_loopback_cors_headers(unauthorized.headers_mut(), validated_origin.as_deref());
            return unauthorized;
        }
    }

    let mut response = next.run(request).await;
    apply_loopback_cors_headers(response.headers_mut(), validated_origin.as_deref());
    response
}

/// Resolves when the process receives Ctrl+C to support graceful HTTP server shutdown.
async fn shutdown_signal() {
    let _ = tokio::signal::ctrl_c().await;
}

/// Validates the optional `Origin` header against the strict local loopback allowlist.
fn validate_request_origin(headers: &HeaderMap) -> Result<Option<String>, ServerError> {
    let Some(raw_origin) = headers.get(ORIGIN) else {
        return Ok(None);
    };
    let origin_str = raw_origin
        .to_str()
        .map_err(|_| ServerError::ForbiddenOrigin)?;
    if !security::is_allowed_loopback_origin(origin_str) {
        return Err(ServerError::ForbiddenOrigin);
    }
    Ok(Some(origin_str.to_owned()))
}
