// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! HTTP routes for central vault thumbnails, cache management, and Tier B structured file previews.
//!
//! Desktop `system_fs` thumbnails and previews are intentionally excluded from the HTTP server
//! transport boundary and remain desktop Tauri IPC capabilities only.

use std::borrow::Cow;

use axum::body::Body;
use axum::extract::State;
use axum::http::header::{
    HeaderName, HeaderValue, ACCESS_CONTROL_EXPOSE_HEADERS, CACHE_CONTROL, CONTENT_LENGTH,
    CONTENT_TYPE, ETAG,
};
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;
use stratomicon_core::{CoreError, ThumbnailArtifact};
use stratomicon_library::http::{self, ACTIVE_DOCUMENT_SANDBOX_CSP};
use stratomicon_protocol::ConditionalThumbnailResponse;

use crate::error::ServerError;
use crate::security;
use crate::state::{run_blocking, ServerState};

use super::binary;
use super::middleware::{BoundedJson, BoundedOptionalJson, EmptyJsonObject, RelativePathBody};

/// Response headers exposed on `/api/thumbnails/vault/*` responses (metadata and strict error codes).
const CORS_THUMBNAIL_EXPOSE_HEADERS: &str = "ETag, Accept-Ranges, Content-Range, Content-Length, X-Stratomicon-Error-Code, X-Stratomicon-Thumbnail-Animated, X-Stratomicon-Thumbnail-Width, X-Stratomicon-Thumbnail-Height, X-Stratomicon-Thumbnail-Source-Width, X-Stratomicon-Thumbnail-Source-Height, X-Stratomicon-Thumbnail-Provider, X-Stratomicon-Thumbnail-Cache-Hit";

/// Security header applying strict sandbox CSP when thumbnail payloads carry active document MIME types.
const CSP_HEADER: HeaderName = HeaderName::from_static("content-security-policy");

/// Header reporting structured wire error codes even on bodyless `HEAD` thumbnail probes.
const ERROR_CODE_HEADER: HeaderName = HeaderName::from_static("x-stratomicon-error-code");

/// Security header disabling MIME type sniffing on served thumbnail binaries.
const NOSNIFF_HEADER: HeaderName = HeaderName::from_static("x-content-type-options");

/// Header reporting whether the underlying source image is a multi-frame animated format.
const THUMB_ANIMATED_HEADER: HeaderName =
    HeaderName::from_static("x-stratomicon-thumbnail-animated");

/// Header reporting whether the thumbnail response was satisfied directly from disk cache.
const THUMB_CACHE_HIT_HEADER: HeaderName =
    HeaderName::from_static("x-stratomicon-thumbnail-cache-hit");

/// Header reporting the rendered thumbnail height in pixels.
const THUMB_HEIGHT_HEADER: HeaderName = HeaderName::from_static("x-stratomicon-thumbnail-height");

/// Header reporting the identifier of the winning thumbnail provider (`plugin:*` or `os:*`).
const THUMB_PROVIDER_HEADER: HeaderName =
    HeaderName::from_static("x-stratomicon-thumbnail-provider");

/// Header reporting the optional natural source height in pixels.
const THUMB_SOURCE_HEIGHT_HEADER: HeaderName =
    HeaderName::from_static("x-stratomicon-thumbnail-source-height");

/// Header reporting the optional natural source width in pixels.
const THUMB_SOURCE_WIDTH_HEADER: HeaderName =
    HeaderName::from_static("x-stratomicon-thumbnail-source-width");

/// Header reporting the rendered thumbnail width in pixels.
const THUMB_WIDTH_HEADER: HeaderName = HeaderName::from_static("x-stratomicon-thumbnail-width");

/// Request wrapper for `POST /api/plugins/previews/vault`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PluginPreviewVaultFileBody {
    plugin_id: String,
    relative_path: String,
}

/// Request wrapper for `POST /api/plugins/thumbnails/vault`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PluginVaultThumbnailBody {
    plugin_id: String,
    relative_path: String,
    size: String,
}

/// Header metadata shared between bodyless `HEAD` and full `GET` thumbnail HTTP responses.
struct ThumbnailHttpHeaders<'a> {
    animated: bool,
    cache_hit: bool,
    content_length: u64,
    content_type: &'static str,
    etag: &'a str,
    height: u32,
    provider_id: &'a str,
    source_height: Option<u32>,
    source_width: Option<u32>,
    width: u32,
}

/// Request wrapper for `POST /api/thumbnails/vault`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct VaultThumbnailBody {
    relative_path: String,
    size: String,
}

/// Builds the sub-router for central vault thumbnail and Tier B file preview HTTP endpoints.
pub(super) fn router() -> Router<ServerState> {
    Router::new()
        .route(
            "/api/previews/vault",
            post(handle_inspect_vault_file_preview),
        )
        .route(
            "/api/plugins/previews/vault",
            post(handle_plugin_inspect_vault_file_preview),
        )
        .route(
            "/api/plugins/thumbnails/vault",
            post(handle_plugin_get_vault_thumbnail),
        )
        .route("/api/thumbnails/clear", post(handle_clear_thumbnail_cache))
        .route(
            "/api/thumbnails/stats",
            get(handle_get_thumbnail_cache_stats),
        )
        .route("/api/thumbnails/vault", post(handle_get_vault_thumbnail))
        .route(
            "/api/thumbnails/vault/{bucket}/{*relative_path}",
            get(handle_raw_vault_thumbnail),
        )
}

/// Handles `POST /api/thumbnails/clear`.
async fn handle_clear_thumbnail_cache(
    State(state): State<ServerState>,
    BoundedOptionalJson(_): BoundedOptionalJson<EmptyJsonObject>,
) -> Result<Response, ServerError> {
    let report = run_blocking(move || Ok(state.core().clear_thumbnail_cache()?)).await?;
    Ok(Json(report).into_response())
}

/// Handles `GET /api/thumbnails/stats`.
async fn handle_get_thumbnail_cache_stats(
    State(state): State<ServerState>,
) -> Result<Response, ServerError> {
    let cache_stats = run_blocking(move || Ok(state.core().get_thumbnail_cache_stats()?)).await?;
    Ok(Json(cache_stats).into_response())
}

/// Handles `POST /api/thumbnails/vault`.
async fn handle_get_vault_thumbnail(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<VaultThumbnailBody>,
) -> Result<Response, ServerError> {
    let resolved = run_blocking(move || {
        Ok(state
            .core()
            .get_vault_thumbnail(&payload.relative_path, &payload.size)?)
    })
    .await?;
    Ok(Json(resolved).into_response())
}

/// Handles `POST /api/previews/vault`.
async fn handle_inspect_vault_file_preview(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<RelativePathBody>,
) -> Result<Response, ServerError> {
    let preview = run_blocking(move || {
        Ok(state
            .core()
            .inspect_vault_file_preview(&payload.relative_path)?)
    })
    .await?;
    Ok(Json(preview).into_response())
}

/// Handles `POST /api/plugins/thumbnails/vault`, enforcing plugin `file:read` permission.
async fn handle_plugin_get_vault_thumbnail(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<PluginVaultThumbnailBody>,
) -> Result<Response, ServerError> {
    let resolved = run_blocking(move || {
        Ok(state.core().plugin_get_vault_thumbnail(
            &payload.plugin_id,
            &payload.relative_path,
            &payload.size,
        )?)
    })
    .await?;
    Ok(Json(resolved).into_response())
}

/// Handles `POST /api/plugins/previews/vault`, enforcing plugin `file:read` permission.
async fn handle_plugin_inspect_vault_file_preview(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<PluginPreviewVaultFileBody>,
) -> Result<Response, ServerError> {
    let preview = run_blocking(move || {
        Ok(state
            .core()
            .plugin_inspect_vault_file_preview(&payload.plugin_id, &payload.relative_path)?)
    })
    .await?;
    Ok(Json(preview).into_response())
}

/// Handles `GET` and `HEAD /api/thumbnails/vault/{bucket}/{*relative_path}` with strong `ETag`
/// (`304 Not Modified`), `image/png`, `nosniff`, metadata headers, and strict error propagation.
async fn handle_raw_vault_thumbnail(
    State(state): State<ServerState>,
    method: Method,
    headers: HeaderMap,
    uri: Uri,
) -> Result<Response, ServerError> {
    let is_head = method == Method::HEAD;
    let Some(remainder) = uri.path().strip_prefix("/api/thumbnails/vault/") else {
        return Ok(build_thumbnail_error_response(
            ServerError::InvalidPathSegment,
            None,
            is_head,
        ));
    };
    let Some((bucket_segment, raw_relative)) = remainder.split_once('/') else {
        return Ok(build_thumbnail_error_response(
            ServerError::InvalidPathSegment,
            None,
            is_head,
        ));
    };
    let bucket_name = bucket_segment.to_owned();
    let relative_path = match security::percent_decode_relative_path(raw_relative) {
        Ok(decoded) => decoded,
        Err(error) => return Ok(build_thumbnail_error_response(error, None, is_head)),
    };
    let if_none_match = binary::extract_if_none_match_header(&headers).map(Cow::into_owned);

    let outcome = match run_blocking(move || {
        if is_head {
            Ok(state.core().head_vault_thumbnail_conditional(
                &relative_path,
                &bucket_name,
                if_none_match.as_deref(),
            )?)
        } else {
            Ok(state.core().resolve_vault_thumbnail_conditional(
                &relative_path,
                &bucket_name,
                if_none_match.as_deref(),
            )?)
        }
    })
    .await
    {
        Ok(value) => value,
        Err(error) => return Ok(build_thumbnail_error_response(error, None, is_head)),
    };

    match outcome {
        ConditionalThumbnailResponse::Head {
            animated,
            cache_hit,
            content_length,
            content_type,
            etag,
            height,
            provider_id,
            source_height,
            source_width,
            width,
        } => Ok(build_thumbnail_metadata_response(
            &ThumbnailHttpHeaders {
                animated,
                cache_hit,
                content_length,
                content_type,
                etag: &etag,
                height,
                provider_id: &provider_id,
                source_height,
                source_width,
                width,
            },
            None,
        )),
        ConditionalThumbnailResponse::NotModified { etag } => {
            let mut not_modified = StatusCode::NOT_MODIFIED.into_response();
            let response_headers = not_modified.headers_mut();
            response_headers.insert(
                ACCESS_CONTROL_EXPOSE_HEADERS,
                HeaderValue::from_static(CORS_THUMBNAIL_EXPOSE_HEADERS),
            );
            response_headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-cache"));
            response_headers.insert(NOSNIFF_HEADER, HeaderValue::from_static("nosniff"));
            if let Ok(etag_value) = HeaderValue::from_str(&etag) {
                response_headers.insert(ETAG, etag_value);
            }
            Ok(not_modified)
        }
        ConditionalThumbnailResponse::Ready(artifact) => {
            Ok(build_thumbnail_png_response(artifact, is_head))
        }
        ConditionalThumbnailResponse::Unsupported { animated, .. } => {
            Ok(build_thumbnail_error_response(
                ServerError::Core(CoreError::ThumbnailUnsupportedType),
                Some(animated),
                is_head,
            ))
        }
    }
}

/// Attaches `X-Stratomicon-Error-Code` (and optional animated hint) to a thumbnail HTTP error so
/// bodyless `HEAD` probes preserve exact backend failure codes across HTTP and Tauri parity.
fn build_thumbnail_error_response(
    error: ServerError,
    animated: Option<bool>,
    is_head: bool,
) -> Response {
    let error_code = error.code();
    let mut response = error.into_response();
    let headers = response.headers_mut();
    headers.insert(
        ACCESS_CONTROL_EXPOSE_HEADERS,
        HeaderValue::from_static(CORS_THUMBNAIL_EXPOSE_HEADERS),
    );
    headers.insert(NOSNIFF_HEADER, HeaderValue::from_static("nosniff"));
    if let Ok(code_value) = HeaderValue::from_str(error_code) {
        headers.insert(ERROR_CODE_HEADER, code_value);
    }
    if let Some(is_animated) = animated {
        headers.insert(
            THUMB_ANIMATED_HEADER,
            HeaderValue::from_static(if is_animated { "true" } else { "false" }),
        );
    }
    if is_head {
        let (parts, _body) = response.into_parts();
        return Response::from_parts(parts, Body::empty());
    }
    response
}

/// Builds a `200 OK` sanitized PNG thumbnail response carrying structured thumbnail metadata headers.
fn build_thumbnail_png_response(artifact: ThumbnailArtifact, is_head: bool) -> Response {
    let content_length = u64::try_from(artifact.bytes.len()).unwrap_or(u64::MAX);
    let headers = ThumbnailHttpHeaders {
        animated: artifact.animated,
        cache_hit: artifact.cache_hit,
        content_length,
        content_type: artifact.content_type,
        etag: &artifact.etag,
        height: artifact.height,
        provider_id: &artifact.provider_id,
        source_height: artifact.source_height,
        source_width: artifact.source_width,
        width: artifact.width,
    };
    let body = if is_head { None } else { Some(artifact.bytes) };
    build_thumbnail_metadata_response(&headers, body)
}

/// Projects validated thumbnail metadata and an optional PNG body into an `axum` `200 OK` response.
fn build_thumbnail_metadata_response(
    metadata: &ThumbnailHttpHeaders<'_>,
    body: Option<Vec<u8>>,
) -> Response {
    let body_length = metadata.content_length.to_string();
    let mut response = match body {
        Some(bytes) => (StatusCode::OK, Body::from(bytes)).into_response(),
        None => StatusCode::OK.into_response(),
    };
    let headers = response.headers_mut();
    headers.insert(
        ACCESS_CONTROL_EXPOSE_HEADERS,
        HeaderValue::from_static(CORS_THUMBNAIL_EXPOSE_HEADERS),
    );
    headers.insert(
        CONTENT_TYPE,
        HeaderValue::from_static(metadata.content_type),
    );
    headers.insert(NOSNIFF_HEADER, HeaderValue::from_static("nosniff"));
    headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-cache"));
    if let Ok(length_value) = HeaderValue::from_str(&body_length) {
        headers.insert(CONTENT_LENGTH, length_value);
    }
    if let Ok(etag_value) = HeaderValue::from_str(metadata.etag) {
        headers.insert(ETAG, etag_value);
    }
    headers.insert(
        THUMB_ANIMATED_HEADER,
        HeaderValue::from_static(if metadata.animated { "true" } else { "false" }),
    );
    headers.insert(
        THUMB_CACHE_HIT_HEADER,
        HeaderValue::from_static(if metadata.cache_hit { "true" } else { "false" }),
    );
    if let Ok(width_value) = HeaderValue::from_str(&metadata.width.to_string()) {
        headers.insert(THUMB_WIDTH_HEADER, width_value);
    }
    if let Ok(height_value) = HeaderValue::from_str(&metadata.height.to_string()) {
        headers.insert(THUMB_HEIGHT_HEADER, height_value);
    }
    if let Some(source_width) = metadata.source_width {
        if let Ok(value) = HeaderValue::from_str(&source_width.to_string()) {
            headers.insert(THUMB_SOURCE_WIDTH_HEADER, value);
        }
    }
    if let Some(source_height) = metadata.source_height {
        if let Ok(value) = HeaderValue::from_str(&source_height.to_string()) {
            headers.insert(THUMB_SOURCE_HEIGHT_HEADER, value);
        }
    }
    if let Ok(provider_value) = HeaderValue::from_str(metadata.provider_id) {
        headers.insert(THUMB_PROVIDER_HEADER, provider_value);
    }
    if http::is_active_document_mime(metadata.content_type) {
        headers.insert(
            CSP_HEADER,
            HeaderValue::from_static(ACTIVE_DOCUMENT_SANDBOX_CSP),
        );
    }
    response
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn thumbnail_metadata_response_applies_sandbox_csp_only_for_active_document_mimes() {
        let svg_headers = ThumbnailHttpHeaders {
            animated: false,
            cache_hit: true,
            content_length: 11,
            content_type: "image/svg+xml",
            etag: "\"svgthumb\"",
            height: 64,
            provider_id: "plugin:test",
            source_height: Some(64),
            source_width: Some(64),
            width: 64,
        };
        let svg_response = build_thumbnail_metadata_response(&svg_headers, None);
        assert_eq!(
            svg_response
                .headers()
                .get(&CSP_HEADER)
                .and_then(|value| value.to_str().ok()),
            Some(ACTIVE_DOCUMENT_SANDBOX_CSP)
        );
        assert_eq!(
            svg_response
                .headers()
                .get(&NOSNIFF_HEADER)
                .and_then(|value| value.to_str().ok()),
            Some("nosniff")
        );

        let png_headers = ThumbnailHttpHeaders {
            content_type: "image/png",
            ..svg_headers
        };
        let png_response = build_thumbnail_metadata_response(&png_headers, None);
        assert!(png_response.headers().get(&CSP_HEADER).is_none());
    }
}
