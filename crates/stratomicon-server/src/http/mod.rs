// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! `axum` HTTP router exposing the Stratomicon REST API and Streamable HTTP MCP transport.

mod config_logs;
mod entities;
mod files;
mod plugins;
mod vaults;
mod workspace_state;

use std::env;
use std::net::SocketAddr;
use std::sync::OnceLock;
use std::time::Duration;

use axum::body::to_bytes;
use axum::extract::{DefaultBodyLimit, Request, State};
use axum::http::header::{
    HeaderName, HeaderValue, ACCEPT, ACCEPT_RANGES, ACCESS_CONTROL_ALLOW_HEADERS,
    ACCESS_CONTROL_ALLOW_METHODS, ACCESS_CONTROL_ALLOW_ORIGIN, ACCESS_CONTROL_EXPOSE_HEADERS,
    ALLOW, AUTHORIZATION, CACHE_CONTROL, CONTENT_LENGTH, CONTENT_RANGE, CONTENT_TYPE, ETAG, HOST,
    IF_NONE_MATCH, ORIGIN, VARY, WWW_AUTHENTICATE,
};
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::middleware::{self, Next};
use axum::response::sse::{KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use stratomicon_library::{
    accepts_json_media_type, encode_hex_lower, if_none_match_matches, is_json_content_type,
    is_valid_http_field_value, sha256_bytes,
};
use stratomicon_protocol::ConditionalBinaryResponse;
use tokio::net::TcpListener;
use tokio::sync::{oneshot, watch};
use tokio::task::JoinHandle;

use crate::config::LOG_LEVEL_ENV_VAR;
use crate::error::ServerError;
use crate::events::SseEventStream;
use crate::mcp::{self, McpHttpHeaderContext, McpOutcome};
use crate::security;
use crate::state::{run_blocking, ServerState};

/// Maximum permitted HTTP JSON request body size (4 MiB).
pub const MAX_HTTP_BODY_BYTES: usize = 4 * 1024 * 1024;

/// Canonical application name included in liveness responses.
const APPLICATION_NAME: &str = "Stratomicon";

/// Cached flag indicating whether `STRATOMICON_LOG=debug` was enabled at process start.
static DEBUG_LOG_ENABLED: OnceLock<bool> = OnceLock::new();

/// Byte length of the SHA-256 prefix encoded into strong HTTP `ETag` headers (128 bits).
const ETAG_DIGEST_PREFIX_BYTES: usize = 16;

/// Standard Server-Sent Events header carrying the last sequence ID seen by a reconnecting client.
const LAST_EVENT_ID_HEADER: HeaderName = HeaderName::from_static("last-event-id");

/// Maximum number of `Accept` header entries inspected on a single `POST /mcp` request.
const MAX_ACCEPT_HEADER_VALUES: usize = 16;

/// Maximum time allowed to read a single `POST /mcp` HTTP request body before aborting.
const MCP_BODY_READ_TIMEOUT: Duration = Duration::from_secs(30);

/// Security header disabling MIME type sniffing on served vault and plugin assets.
const NOSNIFF_HEADER: HeaderName = HeaderName::from_static("x-content-type-options");

/// Maximum time `RunningServerHandle::stop` waits for stalled connections before aborting.
const SERVER_STOP_GRACE_PERIOD: Duration = Duration::from_secs(2);

/// Reverse-proxy header disabling response buffering for Server-Sent Events streams.
const SSE_BUFFERING_HEADER: HeaderName = HeaderName::from_static("x-accel-buffering");

/// Handle controlling a running background `axum` HTTP/MCP server task (for embedded desktop mode).
pub struct RunningServerHandle {
    join_handle: Option<JoinHandle<()>>,
    local_address: SocketAddr,
    shutdown_sender: Option<oneshot::Sender<()>>,
    state: ServerState,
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
        self.local_address
    }

    /// Signals graceful shutdown (cancelling live SSE streams and in-flight MCP body reads) and
    /// awaits server termination with a bounded grace period so the TCP port is released promptly.
    pub async fn stop(mut self) {
        self.state.signal_shutdown();
        if let Some(sender) = self.shutdown_sender.take() {
            let _ = sender.send(());
        }
        if let Some(mut handle) = self.join_handle.take() {
            if tokio::time::timeout(SERVER_STOP_GRACE_PERIOD, &mut handle)
                .await
                .is_err()
            {
                handle.abort();
                let _ = handle.await;
                self.state.set_listen_address(None);
            }
        }
    }
}

impl Drop for RunningServerHandle {
    fn drop(&mut self) {
        self.state.signal_shutdown();
        if let Some(sender) = self.shutdown_sender.take() {
            let _ = sender.send(());
        }
    }
}

/// Request wrapper for endpoints accepting a single `relativePath` string.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RelativePathBody {
    pub relative_path: String,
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

/// Builds the complete `axum` router for `/health`, `/api/*`, `/mcp`, and optional frontend assets.
#[must_use = "serve or mount the configured Stratomicon HTTP/MCP router"]
pub fn build_router(state: ServerState) -> Router {
    Router::new()
        .route("/health", get(handle_health))
        .route("/api/events", get(handle_events_sse))
        .merge(config_logs::router())
        .merge(vaults::router())
        .merge(entities::router())
        .merge(files::router())
        .merge(plugins::router())
        .merge(workspace_state::router())
        .route(
            "/mcp",
            post(handle_mcp_post).fallback(handle_mcp_method_not_allowed),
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
    state.reset_shutdown();
    let listener = TcpListener::bind(bind_address).await?;
    let local_address = listener.local_addr()?;
    state.set_listen_address(Some(local_address));
    eprintln!(
        "[info][transport] Stratomicon HTTP and MCP server listening on http://{local_address}"
    );
    let router = build_router(state.clone());
    let shutdown_state = state.clone();
    let serve_result = axum::serve(listener, router)
        .with_graceful_shutdown(async move {
            shutdown_signal().await;
            shutdown_state.signal_shutdown();
        })
        .await;
    state.signal_shutdown();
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
    state.reset_shutdown();
    let listener = TcpListener::bind(bind_address).await?;
    let local_address = listener.local_addr()?;
    state.set_listen_address(Some(local_address));
    let router = build_router(state.clone());
    let (shutdown_sender, shutdown_receiver) = oneshot::channel::<()>();
    let handle_state = state.clone();
    let shutdown_state = state.clone();

    let join_handle = tokio::spawn(async move {
        let _ = axum::serve(listener, router)
            .with_graceful_shutdown(async move {
                let _ = shutdown_receiver.await;
                shutdown_state.signal_shutdown();
            })
            .await;
        state.signal_shutdown();
        state.set_listen_address(None);
    });

    Ok(RunningServerHandle {
        join_handle: Some(join_handle),
        local_address,
        shutdown_sender: Some(shutdown_sender),
        state: handle_state,
    })
}

/// Builds a binary HTTP response with explicit `Content-Type`, `X-Content-Type-Options: nosniff`,
/// `Cache-Control: no-cache`, strong `ETag`, and conditional `304 Not Modified` support.
#[must_use]
pub(super) fn build_binary_response(
    request_headers: &HeaderMap,
    bytes: Vec<u8>,
    content_type: &'static str,
) -> Response {
    let digest = sha256_bytes(&bytes);
    let prefix = digest.get(..ETAG_DIGEST_PREFIX_BYTES).unwrap_or(&digest);
    let etag = format!("\"{}\"", encode_hex_lower(prefix));
    let raw_if_none_match = request_headers
        .get(IF_NONE_MATCH)
        .and_then(|value| value.to_str().ok());

    if if_none_match_matches(raw_if_none_match, &etag) {
        return build_conditional_binary_response(ConditionalBinaryResponse::NotModified { etag });
    }
    build_conditional_binary_response(ConditionalBinaryResponse::Full {
        body: bytes,
        content_type,
        etag,
        supports_ranges: false,
    })
}

/// Projects an off-lock [`ConditionalBinaryResponse`] into a `200`, `206`, `304`, or `416` HTTP response.
#[must_use]
pub(super) fn build_conditional_binary_response(outcome: ConditionalBinaryResponse) -> Response {
    match outcome {
        ConditionalBinaryResponse::NotModified { etag } => {
            let mut not_modified = StatusCode::NOT_MODIFIED.into_response();
            let headers = not_modified.headers_mut();
            headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-cache"));
            if let Ok(etag_value) = HeaderValue::from_str(&etag) {
                headers.insert(ETAG, etag_value);
            }
            not_modified
        }
        ConditionalBinaryResponse::RangeNotSatisfiable { total_size } => {
            let mut unsatisfiable = StatusCode::RANGE_NOT_SATISFIABLE.into_response();
            let headers = unsatisfiable.headers_mut();
            headers.insert(NOSNIFF_HEADER, HeaderValue::from_static("nosniff"));
            if let Ok(range_value) = HeaderValue::from_str(&format!("bytes */{total_size}")) {
                headers.insert(CONTENT_RANGE, range_value);
            }
            unsatisfiable
        }
        ConditionalBinaryResponse::Partial {
            body,
            content_type,
            end,
            etag,
            start,
            total_size,
        } => {
            let content_length = body.len().to_string();
            let mut response = (StatusCode::PARTIAL_CONTENT, body).into_response();
            let headers = response.headers_mut();
            headers.insert(CONTENT_TYPE, HeaderValue::from_static(content_type));
            headers.insert(ACCEPT_RANGES, HeaderValue::from_static("bytes"));
            headers.insert(NOSNIFF_HEADER, HeaderValue::from_static("nosniff"));
            headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-cache"));
            if let Ok(range_value) =
                HeaderValue::from_str(&format!("bytes {start}-{end}/{total_size}"))
            {
                headers.insert(CONTENT_RANGE, range_value);
            }
            if let Ok(length_value) = HeaderValue::from_str(&content_length) {
                headers.insert(CONTENT_LENGTH, length_value);
            }
            if let Ok(etag_value) = HeaderValue::from_str(&etag) {
                headers.insert(ETAG, etag_value);
            }
            response
        }
        ConditionalBinaryResponse::Full {
            body,
            content_type,
            etag,
            supports_ranges,
        } => {
            let mut response = (StatusCode::OK, body).into_response();
            let headers = response.headers_mut();
            headers.insert(CONTENT_TYPE, HeaderValue::from_static(content_type));
            headers.insert(NOSNIFF_HEADER, HeaderValue::from_static("nosniff"));
            headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-cache"));
            if supports_ranges {
                headers.insert(ACCEPT_RANGES, HeaderValue::from_static("bytes"));
            }
            if let Ok(etag_value) = HeaderValue::from_str(&etag) {
                headers.insert(ETAG, etag_value);
            }
            response
        }
    }
}

/// Emits a structured stderr debug log line when `STRATOMICON_LOG=debug` is set.
pub(super) fn log_debug(subsystem: &str, message: &str) {
    let is_debug = *DEBUG_LOG_ENABLED.get_or_init(|| {
        env::var_os(LOG_LEVEL_ENV_VAR)
            .and_then(|value| value.into_string().ok())
            .is_some_and(|value| value.trim().eq_ignore_ascii_case("debug"))
    });
    if is_debug {
        eprintln!("[debug][{subsystem}] {message}");
    }
}

/// Deserializes a required JSON request body into `T`, returning sanitized errors on failure.
pub(super) fn parse_json_body<T: DeserializeOwned>(body: &[u8]) -> Result<T, ServerError> {
    if body.len() > MAX_HTTP_BODY_BYTES {
        return Err(ServerError::PayloadTooLarge);
    }
    serde_json::from_slice(body).map_err(|_| ServerError::InvalidJsonPayload)
}

/// Deserializes an optional JSON request body into `T`, defaulting when the body is empty.
pub(super) fn parse_optional_json_body<T: Default + DeserializeOwned>(
    body: &[u8],
) -> Result<T, ServerError> {
    if body.len() > MAX_HTTP_BODY_BYTES {
        return Err(ServerError::PayloadTooLarge);
    }
    if body.iter().all(u8::is_ascii_whitespace) {
        return Ok(T::default());
    }
    serde_json::from_slice(body).map_err(|_| ServerError::InvalidJsonPayload)
}

/// Attaches safe loopback CORS headers onto `headers` when a validated origin is supplied.
fn apply_loopback_cors_headers(headers: &mut HeaderMap, origin: Option<&str>) {
    headers.insert(VARY, HeaderValue::from_static("Origin"));
    headers.insert(
        ACCESS_CONTROL_EXPOSE_HEADERS,
        HeaderValue::from_static("ETag, Accept-Ranges, Content-Range, Content-Length"),
    );
    if let Some(allowed_origin) = origin {
        if let Ok(value) = HeaderValue::from_str(allowed_origin) {
            headers.insert(ACCESS_CONTROL_ALLOW_ORIGIN, value);
        }
    }
}

/// Converts a completed [`McpOutcome`] into an HTTP `200`/`400`/`404` JSON or `202 Accepted` response.
fn build_mcp_post_response(outcome: McpOutcome) -> Response {
    match outcome {
        McpOutcome::NoResponse => {
            log_debug("mcp", "Handled MCP notification with 202 Accepted.");
            StatusCode::ACCEPTED.into_response()
        }
        McpOutcome::Response {
            http_status,
            payload,
        } => {
            log_debug("mcp", "Handled stateless MCP 2026-07-28 HTTP request.");
            (http_status, Json(payload)).into_response()
        }
    }
}

/// Handles `GET /api/events` as a bounded Server-Sent Events stream with optional replay.
async fn handle_events_sse(
    State(state): State<ServerState>,
    headers: HeaderMap,
    uri: Uri,
) -> Result<Response, ServerError> {
    let connection_guard = state.try_acquire_sse_slot()?;
    let since = parse_sse_since_sequence(&headers, uri.query());
    let setup = run_blocking(move || state.prepare_event_stream(since)).await?;
    let stream = SseEventStream::spawn(setup, connection_guard);
    let mut response = Sse::new(stream)
        .keep_alive(KeepAlive::default())
        .into_response();
    let response_headers = response.headers_mut();
    response_headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-cache"));
    response_headers.insert(SSE_BUFFERING_HEADER, HeaderValue::from_static("no"));
    log_debug("transport", "Opened GET /api/events SSE stream.");
    Ok(response)
}

/// Handles `GET /health` using a single core lock read.
async fn handle_health(State(state): State<ServerState>) -> Result<Response, ServerError> {
    let runtime = run_blocking(move || state.get_runtime_status()).await?;
    let vault_open = runtime.vault_state == "open";
    Ok(Json(HealthResponse {
        application_name: APPLICATION_NAME,
        core_version: runtime.core_version,
        status: runtime.health,
        vault_open,
    })
    .into_response())
}

/// Handles unsupported HTTP methods on `/mcp` (`GET`, `DELETE`, `PUT`, `PATCH`, `HEAD`) with
/// `404 Not Found` when MCP is disabled or `405 Method Not Allowed` (`Allow: POST`) when enabled.
async fn handle_mcp_method_not_allowed(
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
async fn handle_mcp_post(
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
    check_declared_content_length(request.headers())?;

    let header_context = McpHttpHeaderContext::from_header_map(request.headers());
    let mut shutdown_receiver = state.subscribe_shutdown();
    let body = tokio::select! {
        biased;
        () = wait_for_shutdown(&mut shutdown_receiver) => {
            return Err(ServerError::StateUnavailable);
        }
        read_result = tokio::time::timeout(
            MCP_BODY_READ_TIMEOUT,
            to_bytes(request.into_body(), MAX_HTTP_BODY_BYTES),
        ) => {
            let inner = read_result.map_err(|_| ServerError::BadRequest {
                code: "request_timeout",
                message: "Timed out while reading MCP HTTP request body.",
            })?;
            inner.map_err(|error| classify_body_read_error(&error))?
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

/// Handles fallback `GET /{*path}` for optional local static frontend debugging.
async fn handle_static_asset(
    State(state): State<ServerState>,
    headers: HeaderMap,
    uri: Uri,
) -> Result<Response, ServerError> {
    let Some(canonical_root) = state.canonical_frontend_dir() else {
        return Err(ServerError::StaticAssetNotFound);
    };
    let raw_path = uri.path().trim_start_matches('/').to_owned();
    if raw_path.starts_with("api/") || raw_path == "api" || raw_path == "mcp" {
        return Err(ServerError::StaticAssetNotFound);
    }
    let (bytes, content_type) = run_blocking(move || {
        security::resolve_contained_static_file_from_canonical(&canonical_root, &raw_path)
    })
    .await?;
    Ok(build_binary_response(&headers, bytes, content_type))
}

/// Handles `GET /` by serving `index.html` when static frontend debugging is configured.
async fn handle_static_index(
    State(state): State<ServerState>,
    headers: HeaderMap,
) -> Result<Response, ServerError> {
    let Some(canonical_root) = state.canonical_frontend_dir() else {
        return Err(ServerError::StaticAssetNotFound);
    };
    let (bytes, content_type) = run_blocking(move || {
        security::resolve_contained_static_file_from_canonical(&canonical_root, "index.html")
    })
    .await?;
    Ok(build_binary_response(&headers, bytes, content_type))
}

/// Rejects requests whose declared `Content-Length` already exceeds [`MAX_HTTP_BODY_BYTES`].
fn check_declared_content_length(headers: &HeaderMap) -> Result<(), ServerError> {
    let Some(raw_length) = headers.get(CONTENT_LENGTH) else {
        return Ok(());
    };
    let max_bytes = u64::try_from(MAX_HTTP_BODY_BYTES).unwrap_or(u64::MAX);
    if let Ok(text) = raw_length.to_str() {
        if let Ok(declared_bytes) = text.trim().parse::<u64>() {
            if declared_bytes > max_bytes {
                return Err(ServerError::PayloadTooLarge);
            }
        }
    }
    Ok(())
}

/// Classifies `axum::body::to_bytes` failures into `413 Payload Too Large` vs `400 Bad Request`.
fn classify_body_read_error(error: &axum::Error) -> ServerError {
    if error.to_string().contains("length limit") {
        ServerError::PayloadTooLarge
    } else {
        ServerError::InvalidJsonPayload
    }
}

/// Returns true when the requested URI path requires bearer authentication if configured.
fn is_auth_protected_path(path: &str) -> bool {
    path == "/mcp" || path == "/api" || path.starts_with("/api/")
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

/// Enforces loopback `Host`/`Origin` DNS-rebinding protection, CORS preflight, and optional bearer auth.
async fn security_middleware(
    State(state): State<ServerState>,
    request: Request,
    next: Next,
) -> Response {
    if let Err(error) = validate_request_host(request.uri(), request.headers()) {
        return error.into_response();
    }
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
            HeaderValue::from_static("GET, POST, OPTIONS"),
        );
        headers.insert(
            ACCESS_CONTROL_ALLOW_HEADERS,
            HeaderValue::from_static(
                "Authorization, Content-Type, Accept, If-None-Match, Range, Last-Event-ID, MCP-Protocol-Version, Mcp-Method, Mcp-Name",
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

/// Validates the optional `Host` header and absolute-form URI authority against loopback policy.
fn validate_request_host(uri: &Uri, headers: &HeaderMap) -> Result<(), ServerError> {
    if let Some(authority) = uri.authority() {
        if !security::is_allowed_loopback_host(authority.as_str()) {
            return Err(ServerError::ForbiddenHost);
        }
    }
    let mut values = headers.get_all(HOST).iter();
    let Some(raw_host) = values.next() else {
        return Ok(());
    };
    if values.next().is_some() {
        return Err(ServerError::ForbiddenHost);
    }
    let host_text = raw_host.to_str().map_err(|_| ServerError::ForbiddenHost)?;
    if !security::is_allowed_loopback_host(host_text) {
        return Err(ServerError::ForbiddenHost);
    }
    Ok(())
}

/// Validates the optional `Origin` header against the strict local loopback allowlist.
fn validate_request_origin(headers: &HeaderMap) -> Result<Option<String>, ServerError> {
    let mut values = headers.get_all(ORIGIN).iter();
    let Some(raw_origin) = values.next() else {
        return Ok(None);
    };
    if values.next().is_some() {
        return Err(ServerError::ForbiddenOrigin);
    }
    let origin_text = raw_origin
        .to_str()
        .map_err(|_| ServerError::ForbiddenOrigin)?;
    if !security::is_allowed_loopback_origin(origin_text) {
        return Err(ServerError::ForbiddenOrigin);
    }
    Ok(Some(origin_text.to_owned()))
}

/// Resolves as soon as the server shutdown watch flips to `true` or its sender drops.
async fn wait_for_shutdown(shutdown_receiver: &mut watch::Receiver<bool>) {
    while !*shutdown_receiver.borrow_and_update() {
        if shutdown_receiver.changed().await.is_err() {
            return;
        }
    }
}
