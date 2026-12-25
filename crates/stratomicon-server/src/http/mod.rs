// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! `axum` HTTP router exposing the Stratomicon REST API and Streamable HTTP MCP transport.

mod binary;
mod change_groups;
mod config_logs;
mod entities;
mod entity_patches;
mod files;
mod history;
mod mcp_http;
mod middleware;
mod plugins;
mod sync;
mod vaults;
mod workspace_state;

use std::net::SocketAddr;
use std::time::Duration;

use axum::extract::{DefaultBodyLimit, State};
use axum::http::header::{HeaderName, HeaderValue, CACHE_CONTROL};
use axum::http::{HeaderMap, Uri};
use axum::middleware as axum_middleware;
use axum::response::sse::{KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Serialize;
use tokio::net::TcpListener;
use tokio::sync::oneshot;
use tokio::task::JoinHandle;

use crate::error::ServerError;
use crate::events::SseEventStream;
use crate::security;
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
        .merge(config_logs::router())
        .merge(change_groups::router())
        .merge(vaults::router())
        .merge(entities::router())
        .merge(entity_patches::router())
        .merge(files::router())
        .merge(history::router())
        .merge(plugins::router())
        .merge(sync::router())
        .merge(workspace_state::router())
        .route(
            "/mcp",
            post(mcp_http::handle_mcp_post).fallback(mcp_http::handle_mcp_method_not_allowed),
        )
        .route("/", get(handle_static_index))
        .fallback(get(handle_static_asset).fallback(handle_not_found))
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

/// Handles unmatched non-`GET`/`HEAD` routes with a JSON `404 Not Found` envelope.
async fn handle_not_found() -> ServerError {
    ServerError::StaticAssetNotFound
}

/// Handles fallback `GET`/`HEAD /{*path}` for optional local static frontend debugging.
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
    Ok(binary::build_binary_response(&headers, bytes, content_type))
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
    Ok(binary::build_binary_response(&headers, bytes, content_type))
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
