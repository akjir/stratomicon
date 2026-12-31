// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! `axum` HTTP router exposing the Stratomicon REST API and Streamable HTTP MCP transport.

mod binary;
mod cache;
mod change_groups;
mod entities;
mod entity_patches;
mod files;
mod history;
mod mcp_http;
mod middleware;
mod plugins;
mod settings_logs;
mod sync;
mod thumbnails;
mod vaults;
mod workspace_state;

use std::borrow::Cow;
use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr};
use std::time::Duration;

use axum::body::Body;
use axum::extract::{DefaultBodyLimit, State};
use axum::http::header::{HeaderName, HeaderValue, ALLOW, CACHE_CONTROL};
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::middleware as axum_middleware;
use axum::response::sse::{KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get};
use axum::{Json, Router};
use serde::Serialize;
use tokio::net::TcpListener;
use tokio::sync::{oneshot, watch};
use tokio::task::JoinHandle;

use crate::error::ServerError;
use crate::events::SseEventStream;
use crate::state::{run_blocking, ServerState};

pub use self::middleware::MAX_HTTP_BODY_BYTES;

/// Canonical application name included in liveness responses.
const APPLICATION_NAME: &str = "Stratomicon";

/// Standard Server-Sent Events header carrying the last sequence ID seen by a reconnecting client.
const LAST_EVENT_ID_HEADER: HeaderName = HeaderName::from_static("last-event-id");

/// Maximum time `RunningServerHandle::stop` waits for stalled connections before aborting.
const SERVER_STOP_GRACE_PERIOD: Duration = Duration::from_secs(2);

/// Reverse-proxy header disabling response buffering for Server-Sent Events streams.
const SSE_BUFFERING_HEADER: HeaderName = HeaderName::from_static("x-accel-buffering");

/// Handle controlling a running background `axum` HTTP/MCP server task (for embedded desktop mode).
pub struct RunningServerHandle {
    generation: u64,
    join_handle: Option<JoinHandle<()>>,
    listener_shutdown_sender: watch::Sender<bool>,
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
        let _ = self.listener_shutdown_sender.send_replace(true);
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
            }
        }
        self.state
            .clear_listen_address_for_generation(self.generation);
    }
}

impl Drop for RunningServerHandle {
    fn drop(&mut self) {
        let _ = self.listener_shutdown_sender.send_replace(true);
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
    index_status: Option<&'static str>,
    status: &'static str,
    vault_open: bool,
}

/// Builds the complete `axum` router for `/health`, `/api/*`, `/mcp`, and optional frontend assets.
#[must_use = "serve or mount the configured Stratomicon HTTP/MCP router"]
pub fn build_router(state: ServerState) -> Router {
    Router::new()
        .route("/health", get(handle_health))
        .route("/api/events", get(handle_events_sse))
        .merge(settings_logs::router())
        .merge(cache::router())
        .merge(change_groups::router())
        .merge(vaults::router())
        .merge(entities::router())
        .merge(entity_patches::router())
        .merge(files::router())
        .merge(history::router())
        .merge(plugins::router())
        .merge(sync::router())
        .merge(thumbnails::router())
        .merge(workspace_state::router())
        .merge(mcp_http::router())
        .route("/", any(handle_root_route))
        .fallback(handle_fallback_route)
        .layer(DefaultBodyLimit::disable())
        .layer(axum_middleware::from_fn_with_state(
            state.clone(),
            middleware::security_middleware,
        ))
        .with_state(state)
}

/// Binds a TCP listener and runs the `axum` HTTP server until shutdown signal.
///
/// # Errors
///
/// Returns [`ServerError`] if `bind_address` is non-loopback or binding or serving fails.
pub async fn run_http_server(
    bind_address: SocketAddr,
    state: ServerState,
) -> Result<(), ServerError> {
    ensure_loopback_bind_address(bind_address)?;
    let listener = TcpListener::bind(bind_address).await?;
    let local_address = listener.local_addr()?;
    let generation = state.register_listener(local_address);
    let (listener_shutdown_sender, _) = watch::channel(false);
    eprintln!(
        "[info][transport] Stratomicon HTTP and MCP server listening on http://{local_address}"
    );
    let router = build_router(state.with_listener_shutdown(listener_shutdown_sender.clone()));
    let signal_shutdown_sender = listener_shutdown_sender.clone();
    let serve_result = axum::serve(listener, router)
        .with_graceful_shutdown(async move {
            shutdown_signal().await;
            let _ = signal_shutdown_sender.send_replace(true);
        })
        .await;
    let _ = listener_shutdown_sender.send_replace(true);
    state.clear_listen_address_for_generation(generation);
    serve_result?;
    Ok(())
}

/// Binds a TCP listener and spawns the `axum` HTTP/MCP server in a background task with graceful shutdown.
///
/// # Errors
///
/// Returns [`ServerError`] if `bind_address` is non-loopback or binding the socket fails.
pub async fn spawn_http_server(
    bind_address: SocketAddr,
    state: ServerState,
) -> Result<RunningServerHandle, ServerError> {
    ensure_loopback_bind_address(bind_address)?;
    let listener = TcpListener::bind(bind_address).await?;
    let local_address = listener.local_addr()?;
    let generation = state.register_listener(local_address);
    let (listener_shutdown_sender, _) = watch::channel(false);
    let router = build_router(state.with_listener_shutdown(listener_shutdown_sender.clone()));
    let (shutdown_sender, shutdown_receiver) = oneshot::channel::<()>();
    let handle_state = state.clone();
    let handle_listener_shutdown = listener_shutdown_sender.clone();
    let task_signal_shutdown = listener_shutdown_sender.clone();

    let join_handle = tokio::spawn(async move {
        let _ = axum::serve(listener, router)
            .with_graceful_shutdown(async move {
                let _ = shutdown_receiver.await;
                let _ = task_signal_shutdown.send_replace(true);
            })
            .await;
        let _ = listener_shutdown_sender.send_replace(true);
        state.clear_listen_address_for_generation(generation);
    });

    Ok(RunningServerHandle {
        generation,
        join_handle: Some(join_handle),
        listener_shutdown_sender: handle_listener_shutdown,
        local_address,
        shutdown_sender: Some(shutdown_sender),
        state: handle_state,
    })
}

/// Enforces that `bind_address` targets canonical local loopback (`127.0.0.1` or unscoped `[::1]`).
fn ensure_loopback_bind_address(bind_address: SocketAddr) -> Result<(), ServerError> {
    let is_loopback = match bind_address {
        SocketAddr::V4(v4) => *v4.ip() == Ipv4Addr::LOCALHOST,
        SocketAddr::V6(v6) => *v6.ip() == Ipv6Addr::LOCALHOST && v6.scope_id() == 0,
    };
    if is_loopback {
        Ok(())
    } else {
        Err(ServerError::BadRequest {
            code: "invalid_bind_address",
            message: "Bind address must be a loopback IP address.",
        })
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
    middleware::log_debug("transport", "Opened GET /api/events SSE stream.");
    Ok(response)
}

/// Handles fallback routes: serves static frontend assets for `GET`/`HEAD` when configured,
/// and returns a JSON `404 Not Found` envelope without spurious `Allow` headers otherwise.
async fn handle_fallback_route(
    State(state): State<ServerState>,
    method: Method,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    if !matches!(method, Method::GET | Method::HEAD) {
        return ServerError::StaticAssetNotFound.into_response();
    }
    let Some(canonical_root) = state.canonical_frontend_dir() else {
        return strip_body_if_head(&method, ServerError::StaticAssetNotFound.into_response());
    };
    let raw_path = uri.path().trim_start_matches('/').to_owned();
    if raw_path.starts_with("api/") || raw_path == "api" || raw_path == "mcp" {
        return strip_body_if_head(&method, ServerError::StaticAssetNotFound.into_response());
    }
    let if_none_match = binary::extract_if_none_match_header(&headers).map(Cow::into_owned);
    let is_head = method == Method::HEAD;
    match run_blocking(move || {
        binary::prepare_static_frontend_response(
            &canonical_root,
            &raw_path,
            if_none_match.as_deref(),
            is_head,
        )
    })
    .await
    {
        Ok(outcome) => binary::build_static_frontend_binary_response(outcome),
        Err(error) => strip_body_if_head(&method, error.into_response()),
    }
}

/// Handles `GET /health` using a single core lock read.
async fn handle_health(State(state): State<ServerState>) -> Result<Response, ServerError> {
    let runtime = run_blocking(move || state.get_runtime_status()).await?;
    let vault_open = runtime.vault_state == "open";
    let index_status = runtime.index_health.as_ref().map(|health| health.status);
    Ok(Json(HealthResponse {
        application_name: APPLICATION_NAME,
        core_version: runtime.core_version,
        index_status,
        status: runtime.health,
        vault_open,
    })
    .into_response())
}

/// Handles `/` by serving `index.html` for `GET`/`HEAD`, returning `405` (`Allow: GET, HEAD`)
/// for other methods when `--frontend-dir` is configured, or JSON `404` when unconfigured.
async fn handle_root_route(
    State(state): State<ServerState>,
    method: Method,
    headers: HeaderMap,
) -> Response {
    let Some(canonical_root) = state.canonical_frontend_dir() else {
        return strip_body_if_head(&method, ServerError::StaticAssetNotFound.into_response());
    };
    if !matches!(method, Method::GET | Method::HEAD) {
        let mut response = StatusCode::METHOD_NOT_ALLOWED.into_response();
        response
            .headers_mut()
            .insert(ALLOW, HeaderValue::from_static("GET, HEAD"));
        return response;
    }
    let if_none_match = binary::extract_if_none_match_header(&headers).map(Cow::into_owned);
    let is_head = method == Method::HEAD;
    match run_blocking(move || {
        binary::prepare_static_frontend_response(
            &canonical_root,
            "index.html",
            if_none_match.as_deref(),
            is_head,
        )
    })
    .await
    {
        Ok(outcome) => binary::build_static_frontend_binary_response(outcome),
        Err(error) => strip_body_if_head(&method, error.into_response()),
    }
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

/// Resolves when the process receives Ctrl+C to support graceful HTTP server shutdown.
async fn shutdown_signal() {
    let _ = tokio::signal::ctrl_c().await;
}

/// Strips the HTTP response body for `HEAD` requests while preserving status and headers.
fn strip_body_if_head(method: &Method, response: Response) -> Response {
    if *method != Method::HEAD {
        return response;
    }
    let (parts, _body) = response.into_parts();
    Response::from_parts(parts, Body::empty())
}
