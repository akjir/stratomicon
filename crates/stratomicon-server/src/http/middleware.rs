// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! HTTP security middleware, bounded JSON body extractors, and shared transport utilities.

use std::env;
use std::sync::OnceLock;
use std::time::Duration;

use axum::body::{to_bytes, Bytes};
use axum::extract::{FromRequest, Request, State};
use axum::http::header::{
    HeaderValue, ACCESS_CONTROL_ALLOW_HEADERS, ACCESS_CONTROL_ALLOW_METHODS,
    ACCESS_CONTROL_ALLOW_ORIGIN, ACCESS_CONTROL_EXPOSE_HEADERS, AUTHORIZATION, CONTENT_LENGTH,
    HOST, ORIGIN, VARY, WWW_AUTHENTICATE,
};
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use serde::de::DeserializeOwned;
use serde::Deserialize;
use stratomicon_core::{
    LogLevel, LogSubsystem, MAX_CACHE_ENTRY_BYTES_CORE, MAX_VAULT_BINARY_BYTES,
};
use tokio::sync::watch;

use crate::config::LOG_LEVEL_ENV_VAR;
use crate::error::ServerError;
use crate::security;
use crate::state::ServerState;

/// Maximum time allowed to read an incoming HTTP `/api/*` or `/mcp` request body before aborting.
pub(super) const HTTP_BODY_READ_TIMEOUT: Duration = Duration::from_secs(30);

/// Maximum permitted HTTP JSON request body size for binary vault uploads (32 MiB base64 + framing).
pub(super) const MAX_BINARY_HTTP_BODY_BYTES: usize =
    MAX_VAULT_BINARY_BYTES.div_ceil(3) * 4 + 64 * 1024;

/// Maximum permitted HTTP JSON request body size for plugin cache writes (8 MiB base64 + framing).
pub(super) const MAX_CACHE_HTTP_BODY_BYTES: usize =
    MAX_CACHE_ENTRY_BYTES_CORE.div_ceil(3) * 4 + 64 * 1024;

/// Maximum permitted HTTP JSON request body size (4 MiB).
pub const MAX_HTTP_BODY_BYTES: usize = 4 * 1024 * 1024;

/// Cached flag indicating whether `STRATOMICON_LOG=debug` was enabled at process start.
static DEBUG_LOG_ENABLED: OnceLock<bool> = OnceLock::new();

/// Axum extractor reading a bounded binary-upload JSON request body up to [`MAX_BINARY_HTTP_BODY_BYTES`].
pub(super) struct BoundedBinaryJson<T>(pub(super) T);

impl<T> FromRequest<ServerState> for BoundedBinaryJson<T>
where
    T: DeserializeOwned,
{
    type Rejection = ServerError;

    async fn from_request(request: Request, state: &ServerState) -> Result<Self, Self::Rejection> {
        let mut shutdown_receiver = state.subscribe_shutdown();
        let bytes = read_bounded_body_with_timeout_and_limit(
            request,
            &mut shutdown_receiver,
            HTTP_BODY_READ_TIMEOUT,
            MAX_BINARY_HTTP_BODY_BYTES,
        )
        .await?;
        let parsed = serde_json::from_slice(&bytes).map_err(|_| ServerError::InvalidJsonPayload)?;
        Ok(Self(parsed))
    }
}

/// Axum extractor reading a bounded plugin cache JSON request body up to [`MAX_CACHE_HTTP_BODY_BYTES`].
pub(super) struct BoundedCacheJson<T>(pub(super) T);

impl<T> FromRequest<ServerState> for BoundedCacheJson<T>
where
    T: DeserializeOwned,
{
    type Rejection = ServerError;

    async fn from_request(request: Request, state: &ServerState) -> Result<Self, Self::Rejection> {
        let mut shutdown_receiver = state.subscribe_shutdown();
        let bytes = read_bounded_body_with_timeout_and_limit(
            request,
            &mut shutdown_receiver,
            HTTP_BODY_READ_TIMEOUT,
            MAX_CACHE_HTTP_BODY_BYTES,
        )
        .await?;
        let parsed = serde_json::from_slice(&bytes).map_err(|_| ServerError::InvalidJsonPayload)?;
        Ok(Self(parsed))
    }
}

/// Axum extractor reading a bounded required JSON request body up to [`MAX_HTTP_BODY_BYTES`].
pub(super) struct BoundedJson<T>(pub(super) T);

impl<T> FromRequest<ServerState> for BoundedJson<T>
where
    T: DeserializeOwned,
{
    type Rejection = ServerError;

    async fn from_request(request: Request, state: &ServerState) -> Result<Self, Self::Rejection> {
        let bytes = read_bounded_body(request, state).await?;
        let parsed = serde_json::from_slice(&bytes).map_err(|_| ServerError::InvalidJsonPayload)?;
        Ok(Self(parsed))
    }
}

/// Axum extractor reading a bounded optional JSON request body up to [`MAX_HTTP_BODY_BYTES`],
/// defaulting to `T::default()` when the body is empty or ASCII whitespace.
pub(super) struct BoundedOptionalJson<T>(pub(super) T);

impl<T> FromRequest<ServerState> for BoundedOptionalJson<T>
where
    T: Default + DeserializeOwned,
{
    type Rejection = ServerError;

    async fn from_request(request: Request, state: &ServerState) -> Result<Self, Self::Rejection> {
        let bytes = read_bounded_body(request, state).await?;
        if bytes.iter().all(u8::is_ascii_whitespace) {
            return Ok(Self(T::default()));
        }
        let parsed = serde_json::from_slice(&bytes).map_err(|_| ServerError::InvalidJsonPayload)?;
        Ok(Self(parsed))
    }
}

/// Strict empty JSON object `{}` accepted by zero-argument `POST` routes alongside empty bodies.
#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct EmptyJsonObject {}

/// Request wrapper for endpoints accepting a single `relativePath` string.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RelativePathBody {
    /// Vault-relative target path.
    pub relative_path: String,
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

/// Reads at most [`MAX_HTTP_BODY_BYTES`] bytes from `request`, enforcing [`HTTP_BODY_READ_TIMEOUT`]
/// and cancelling promptly on server shutdown.
pub(super) async fn read_bounded_body(
    request: Request,
    state: &ServerState,
) -> Result<Bytes, ServerError> {
    let mut shutdown_receiver = state.subscribe_shutdown();
    read_bounded_body_with_timeout(request, &mut shutdown_receiver, HTTP_BODY_READ_TIMEOUT).await
}

/// Enforces loopback `Host`/`Origin` DNS-rebinding protection, CORS preflight, and optional bearer auth.
pub(super) async fn security_middleware(
    State(state): State<ServerState>,
    request: Request,
    next: Next,
) -> Response {
    let method = request.method().clone();
    let route_group = classify_http_route_group(request.uri().path());

    if let Err(error) = validate_request_host(request.uri(), request.headers()) {
        let log_method = method.clone();
        state.log_event_lazy_async(
            LogLevel::Warn,
            LogSubsystem::Transport,
            "server.http.host_denied",
            None,
            move |fields| {
                fields.insert("method".to_owned(), log_method.as_str().to_owned());
                fields.insert("route".to_owned(), route_group.to_owned());
                fields.insert("status".to_owned(), "421".to_owned());
            },
        );
        return error.into_response();
    }
    let validated_origin = match validate_request_origin(request.headers()) {
        Ok(origin) => origin,
        Err(error) => {
            let log_method = method.clone();
            state.log_event_lazy_async(
                LogLevel::Warn,
                LogSubsystem::Transport,
                "server.http.origin_denied",
                None,
                move |fields| {
                    fields.insert("method".to_owned(), log_method.as_str().to_owned());
                    fields.insert("route".to_owned(), route_group.to_owned());
                    fields.insert("status".to_owned(), "403".to_owned());
                },
            );
            return error.into_response();
        }
    };

    if method == Method::OPTIONS {
        let mut preflight = StatusCode::NO_CONTENT.into_response();
        let headers = preflight.headers_mut();
        apply_loopback_cors_headers(headers, validated_origin.as_deref());
        headers.insert(
            ACCESS_CONTROL_ALLOW_METHODS,
            HeaderValue::from_static("GET, HEAD, POST, OPTIONS"),
        );
        headers.insert(
            ACCESS_CONTROL_ALLOW_HEADERS,
            HeaderValue::from_static(
                "Authorization, Content-Type, Accept, If-None-Match, If-Range, Range, Last-Event-ID, MCP-Protocol-Version, Mcp-Method, Mcp-Name",
            ),
        );
        return preflight;
    }

    let bearer_token = match extract_single_bearer_token(request.headers()) {
        Ok(token) => token,
        Err(error) => {
            log_auth_denied(&state, &method, route_group, "duplicate_authorization");
            return build_unauthorized_response(error, validated_origin.as_deref());
        }
    };
    if state.requires_auth()
        && is_auth_protected_path(request.uri().path())
        && !state.verify_auth_token(bearer_token)
    {
        let reason = if bearer_token.is_none() {
            "missing_bearer_token"
        } else {
            "invalid_bearer_token"
        };
        log_auth_denied(&state, &method, route_group, reason);
        return build_unauthorized_response(ServerError::AuthRequired, validated_origin.as_deref());
    }

    let mut response = next.run(request).await;
    if response.status().is_server_error() {
        let status_code = response.status().as_u16();
        state.log_event_lazy_async(
            LogLevel::Error,
            LogSubsystem::Transport,
            "server.http.server_error",
            None,
            move |fields| {
                fields.insert("method".to_owned(), method.as_str().to_owned());
                fields.insert("route".to_owned(), route_group.to_owned());
                fields.insert("status".to_owned(), status_code.to_string());
            },
        );
    }
    apply_loopback_cors_headers(response.headers_mut(), validated_origin.as_deref());
    response
}

/// Attaches safe loopback CORS headers onto `headers` when a validated origin is supplied.
fn apply_loopback_cors_headers(headers: &mut HeaderMap, origin: Option<&str>) {
    headers.insert(VARY, HeaderValue::from_static("Origin"));
    headers
        .entry(ACCESS_CONTROL_EXPOSE_HEADERS)
        .or_insert_with(|| {
            HeaderValue::from_static("ETag, Accept-Ranges, Content-Range, Content-Length")
        });
    if let Some(allowed_origin) = origin {
        if let Ok(value) = HeaderValue::from_str(allowed_origin) {
            headers.insert(ACCESS_CONTROL_ALLOW_ORIGIN, value);
        }
    }
}

/// Builds a `401 Unauthorized` response with `WWW-Authenticate: Bearer` and loopback CORS headers.
fn build_unauthorized_response(error: ServerError, origin: Option<&str>) -> Response {
    let mut unauthorized = error.into_response();
    unauthorized
        .headers_mut()
        .insert(WWW_AUTHENTICATE, HeaderValue::from_static("Bearer"));
    apply_loopback_cors_headers(unauthorized.headers_mut(), origin);
    unauthorized
}

/// Rejects requests whose declared `Content-Length` already exceeds `limit_bytes`.
fn check_declared_content_length(
    headers: &HeaderMap,
    limit_bytes: usize,
) -> Result<(), ServerError> {
    let Some(raw_length) = headers.get(CONTENT_LENGTH) else {
        return Ok(());
    };
    let max_bytes = u64::try_from(limit_bytes).unwrap_or(u64::MAX);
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

/// Classifies a request URI path into a static coarse route label without logging private vault
/// filenames, query parameters, or raw tokens.
fn classify_http_route_group(path: &str) -> &'static str {
    if path == "/mcp" {
        "/mcp"
    } else if path == "/health" {
        "/health"
    } else if path == "/api/events" {
        "/api/events"
    } else if path.starts_with("/api/files/raw/") {
        "/api/files/raw"
    } else if path.starts_with("/api/files") {
        "/api/files"
    } else if path.starts_with("/api/plugins") {
        "/api/plugins"
    } else if path.starts_with("/api/entities") {
        "/api/entities"
    } else if path.starts_with("/api/vault") || path.starts_with("/api/runtime") {
        "/api/vault"
    } else if path.starts_with("/api/settings") || path.starts_with("/api/logs") {
        "/api/settings"
    } else if path.starts_with("/api/sync") {
        "/api/sync"
    } else if path.starts_with("/api/thumbnails") {
        "/api/thumbnails"
    } else if path.starts_with("/api/") {
        "/api"
    } else {
        "/static"
    }
}

/// Extracts at most one bearer token from `headers`, rejecting duplicate `Authorization` headers.
fn extract_single_bearer_token(headers: &HeaderMap) -> Result<Option<&str>, ServerError> {
    let mut values = headers.get_all(AUTHORIZATION).iter();
    let Some(first) = values.next() else {
        return Ok(None);
    };
    if values.next().is_some() {
        return Err(ServerError::AuthRequired);
    }
    Ok(first.to_str().ok().and_then(security::extract_bearer_token))
}

/// Returns true when the requested URI path requires bearer authentication if configured.
fn is_auth_protected_path(path: &str) -> bool {
    path == "/mcp" || path == "/api" || path.starts_with("/api/")
}

/// Records a sanitized `Warn` diagnostic entry when HTTP bearer authentication is denied.
fn log_auth_denied(
    state: &ServerState,
    method: &Method,
    route_group: &'static str,
    reason: &'static str,
) {
    let log_method = method.clone();
    state.log_event_lazy_async(
        LogLevel::Warn,
        LogSubsystem::Transport,
        "server.http.auth_denied",
        None,
        move |fields| {
            fields.insert("method".to_owned(), log_method.as_str().to_owned());
            fields.insert("reason".to_owned(), reason.to_owned());
            fields.insert("route".to_owned(), route_group.to_owned());
            fields.insert("status".to_owned(), "401".to_owned());
        },
    );
}

/// Reads at most [`MAX_HTTP_BODY_BYTES`] bytes from `request` under `timeout` and shutdown watch.
async fn read_bounded_body_with_timeout(
    request: Request,
    shutdown_receiver: &mut watch::Receiver<bool>,
    timeout: Duration,
) -> Result<Bytes, ServerError> {
    read_bounded_body_with_timeout_and_limit(
        request,
        shutdown_receiver,
        timeout,
        MAX_HTTP_BODY_BYTES,
    )
    .await
}

/// Reads at most `limit_bytes` from `request` under `timeout` and shutdown watch.
async fn read_bounded_body_with_timeout_and_limit(
    request: Request,
    shutdown_receiver: &mut watch::Receiver<bool>,
    timeout: Duration,
    limit_bytes: usize,
) -> Result<Bytes, ServerError> {
    check_declared_content_length(request.headers(), limit_bytes)?;
    let bytes = tokio::select! {
        biased;
        () = wait_for_shutdown(shutdown_receiver) => {
            return Err(ServerError::StateUnavailable);
        }
        read_result = tokio::time::timeout(
            timeout,
            to_bytes(request.into_body(), limit_bytes.saturating_add(1)),
        ) => {
            let inner = read_result.map_err(|_| ServerError::RequestTimeout)?;
            inner.map_err(|error| classify_body_read_error(&error))?
        }
    };
    if bytes.len() > limit_bytes {
        return Err(ServerError::PayloadTooLarge);
    }
    Ok(bytes)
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

#[cfg(test)]
mod tests {
    use std::pin::Pin;
    use std::task::{Context, Poll};

    use axum::body::Body;
    use futures_core::Stream;

    use super::*;

    struct PendingBodyStream;

    impl Stream for PendingBodyStream {
        type Item = Result<Bytes, std::io::Error>;

        fn poll_next(self: Pin<&mut Self>, _context: &mut Context<'_>) -> Poll<Option<Self::Item>> {
            Poll::Pending
        }
    }

    #[tokio::test]
    async fn read_bounded_body_with_timeout_maps_stalled_streams_to_408_request_timeout() {
        let (_shutdown_tx, mut shutdown_rx) = watch::channel(false);
        let stalled_request = Request::builder()
            .method(Method::POST)
            .uri("/api/entities/list")
            .body(Body::from_stream(PendingBodyStream))
            .expect("build stalled request");

        let error = read_bounded_body_with_timeout(
            stalled_request,
            &mut shutdown_rx,
            Duration::from_millis(25),
        )
        .await
        .expect_err("stalled body read must time out");
        assert!(matches!(error, ServerError::RequestTimeout));
        assert_eq!(error.status_code(), StatusCode::REQUEST_TIMEOUT);
        assert_eq!(error.code(), "request_timeout");
    }

    #[tokio::test]
    async fn read_bounded_body_with_timeout_cancels_immediately_on_shutdown() {
        let (shutdown_tx, mut shutdown_rx) = watch::channel(false);
        let stalled_request = Request::builder()
            .method(Method::POST)
            .uri("/api/entities/list")
            .body(Body::from_stream(PendingBodyStream))
            .expect("build stalled request");

        let _ = shutdown_tx.send(true);
        let error = read_bounded_body_with_timeout(
            stalled_request,
            &mut shutdown_rx,
            Duration::from_secs(30),
        )
        .await
        .expect_err("shutdown must cancel stalled body read");
        assert!(matches!(error, ServerError::StateUnavailable));
    }

    #[tokio::test]
    async fn options_preflight_allows_head_alongside_get_post_and_options() {
        use axum::routing::get;
        use axum::Router;
        use stratomicon_core::RuntimeMode;
        use tower::ServiceExt;

        let state = ServerState::new(RuntimeMode::LocalVault);
        let router = Router::new()
            .route("/health", get(|| async { StatusCode::OK }))
            .layer(axum::middleware::from_fn_with_state(
                state.clone(),
                security_middleware,
            ))
            .with_state(state);

        let request = Request::builder()
            .method(Method::OPTIONS)
            .uri("/api/files/raw/demo.mp4")
            .header(HOST, "127.0.0.1:3847")
            .header(ORIGIN, "http://127.0.0.1:3847")
            .body(Body::empty())
            .expect("build OPTIONS preflight");
        let response = router.oneshot(request).await.expect("middleware response");
        assert_eq!(response.status(), StatusCode::NO_CONTENT);
        assert_eq!(
            response
                .headers()
                .get(ACCESS_CONTROL_ALLOW_METHODS)
                .and_then(|value| value.to_str().ok()),
            Some("GET, HEAD, POST, OPTIONS")
        );
    }
}
