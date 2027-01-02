// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Synchronization status, `WebDAV` configuration, connection testing, cycle trigger, and
//! persistent conflict inspection/resolution HTTP endpoints (`/api/sync/*`).

use axum::extract::State;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::de::{DeserializeOwned, Error as DeError};
use serde::{Deserialize, Deserializer};
use serde_json::{Map as JsonMap, Value as JsonValue};
use stratomicon_protocol::{
    ConfigureWebDavSyncRequestDto, ResolveSyncConflictRequestDto, TestWebDavConnectionRequestDto,
};

use crate::error::ServerError;
use crate::state::{run_blocking, ServerState};

use super::middleware::{BoundedJson, BoundedOptionalJson, EmptyJsonObject};

/// Request body for `POST /api/sync/conflicts/get`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GetSyncConflictBody {
    conflict_id: String,
}

/// Request envelope accepting either `{ "request": T }` or a direct flattened `T` JSON object.
///
/// Unlike `#[serde(untagged)]`, any payload containing a `"request"` key decodes strictly as the
/// wrapped form and fails closed with HTTP `400` instead of falling through to default fields.
#[derive(Default)]
struct WrappedOrDirect<T>(T);

impl<'de, T> Deserialize<'de> for WrappedOrDirect<T>
where
    T: DeserializeOwned,
{
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        let mut map = JsonMap::deserialize(deserializer)?;
        if let Some(inner) = map.remove("request") {
            if !map.is_empty() {
                return Err(DeError::custom(
                    "wrapped request envelope must not contain sibling keys",
                ));
            }
            let parsed = T::deserialize(inner).map_err(DeError::custom)?;
            return Ok(Self(parsed));
        }
        let parsed = T::deserialize(JsonValue::Object(map)).map_err(DeError::custom)?;
        Ok(Self(parsed))
    }
}

/// Builds the sub-router for synchronization status, `WebDAV` config/test/trigger, and conflict endpoints.
pub(super) fn router() -> Router<ServerState> {
    Router::new()
        .route("/api/sync/conflicts", get(handle_list_sync_conflicts))
        .route("/api/sync/conflicts/get", post(handle_get_sync_conflict))
        .route(
            "/api/sync/conflicts/resolve",
            post(handle_resolve_sync_conflict),
        )
        .route("/api/sync/status", get(handle_get_sync_status))
        .route("/api/sync/trigger", post(handle_trigger_sync))
        .route(
            "/api/sync/webdav/config",
            get(handle_get_webdav_sync_config),
        )
        .route(
            "/api/sync/webdav/config/set",
            post(handle_configure_webdav_sync),
        )
        .route("/api/sync/webdav/test", post(handle_test_webdav_connection))
}

/// Handles `POST /api/sync/webdav/config/set`.
async fn handle_configure_webdav_sync(
    State(state): State<ServerState>,
    BoundedJson(WrappedOrDirect(request)): BoundedJson<
        WrappedOrDirect<ConfigureWebDavSyncRequestDto>,
    >,
) -> Result<Response, ServerError> {
    let config = run_blocking(move || Ok(state.core().configure_webdav_sync(request)?)).await?;
    Ok(Json(config).into_response())
}

/// Handles `POST /api/sync/conflicts/get`.
async fn handle_get_sync_conflict(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<GetSyncConflictBody>,
) -> Result<Response, ServerError> {
    let detail =
        run_blocking(move || Ok(state.core().get_sync_conflict(&payload.conflict_id)?)).await?;
    Ok(Json(detail).into_response())
}

/// Handles `GET /api/sync/status`.
async fn handle_get_sync_status(State(state): State<ServerState>) -> Result<Response, ServerError> {
    let status = run_blocking(move || Ok(state.core().get_sync_status()?)).await?;
    Ok(Json(status).into_response())
}

/// Handles `GET /api/sync/webdav/config`.
async fn handle_get_webdav_sync_config(
    State(state): State<ServerState>,
) -> Result<Response, ServerError> {
    let config = run_blocking(move || Ok(state.core().get_webdav_sync_config()?)).await?;
    Ok(Json(config).into_response())
}

/// Handles `GET /api/sync/conflicts`.
async fn handle_list_sync_conflicts(
    State(state): State<ServerState>,
) -> Result<Response, ServerError> {
    let conflicts = run_blocking(move || Ok(state.core().list_sync_conflicts()?)).await?;
    Ok(Json(conflicts).into_response())
}

/// Handles `POST /api/sync/conflicts/resolve`.
async fn handle_resolve_sync_conflict(
    State(state): State<ServerState>,
    BoundedJson(WrappedOrDirect(request)): BoundedJson<
        WrappedOrDirect<ResolveSyncConflictRequestDto>,
    >,
) -> Result<Response, ServerError> {
    let result = run_blocking(move || Ok(state.core().resolve_sync_conflict(request)?)).await?;
    Ok(Json(result).into_response())
}

/// Handles `POST /api/sync/webdav/test`, accepting empty/omitted, `{}` direct, or wrapped JSON bodies.
async fn handle_test_webdav_connection(
    State(state): State<ServerState>,
    BoundedOptionalJson(WrappedOrDirect(request)): BoundedOptionalJson<
        WrappedOrDirect<TestWebDavConnectionRequestDto>,
    >,
) -> Result<Response, ServerError> {
    let result = run_blocking(move || Ok(state.core().test_webdav_connection(request)?)).await?;
    Ok(Json(result).into_response())
}

/// Handles `POST /api/sync/trigger`.
async fn handle_trigger_sync(
    State(state): State<ServerState>,
    BoundedOptionalJson(_): BoundedOptionalJson<EmptyJsonObject>,
) -> Result<Response, ServerError> {
    let summary = run_blocking(move || Ok(state.core().trigger_sync()?)).await?;
    Ok(Json(summary).into_response())
}

#[cfg(test)]
mod tests {
    use axum::body::Body;
    use axum::http::{Method, Request, StatusCode};
    use stratomicon_core::RuntimeMode;
    use tower::ServiceExt;

    use super::*;

    #[tokio::test]
    async fn webdav_test_route_accepts_empty_and_whitespace_bodies_without_400_json_error() {
        let state = ServerState::new(RuntimeMode::LocalVault);
        let app = router().with_state(state);

        for raw_body in [b"".as_slice(), b"   \n\t".as_slice(), b"{}".as_slice()] {
            let request = Request::builder()
                .method(Method::POST)
                .uri("/api/sync/webdav/test")
                .body(Body::from(raw_body.to_vec()))
                .expect("build webdav test request");
            let response = app
                .clone()
                .oneshot(request)
                .await
                .expect("route handles optional body");
            // Without an open vault or configured WebDAV endpoint, core returns domain error
            // (never `invalid_json_payload` from the body extractor).
            let body_bytes = http_body_util::BodyExt::collect(response.into_body())
                .await
                .expect("collect body")
                .to_bytes();
            let parsed: JsonValue = serde_json::from_slice(&body_bytes).expect("JSON error");
            assert_ne!(
                parsed.get("code").and_then(JsonValue::as_str),
                Some("invalid_json_payload"),
                "empty/whitespace body `{raw_body:?}` must not fail JSON extraction: {parsed}"
            );
        }

        let malformed = Request::builder()
            .method(Method::POST)
            .uri("/api/sync/webdav/test")
            .body(Body::from("{invalid"))
            .expect("build malformed request");
        let malformed_response = app.oneshot(malformed).await.expect("malformed response");
        assert_eq!(malformed_response.status(), StatusCode::BAD_REQUEST);
    }
}
