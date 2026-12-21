// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Conditional binary HTTP response builders (`ETag`, `304`, `206`, `416`, and `nosniff`).

use axum::http::header::{
    HeaderName, HeaderValue, ACCEPT_RANGES, CACHE_CONTROL, CONTENT_LENGTH, CONTENT_RANGE,
    CONTENT_TYPE, ETAG, IF_NONE_MATCH,
};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use stratomicon_library::{encode_hex_lower, if_none_match_matches, sha256_bytes};
use stratomicon_protocol::ConditionalBinaryResponse;

/// Byte length of the SHA-256 prefix encoded into strong HTTP `ETag` headers (128 bits).
const ETAG_DIGEST_PREFIX_BYTES: usize = 16;

/// Security header disabling MIME type sniffing on served vault and plugin assets.
const NOSNIFF_HEADER: HeaderName = HeaderName::from_static("x-content-type-options");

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
