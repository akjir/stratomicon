// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Conditional binary HTTP response builders (`ETag`, `304`, `206`, `416`, `HEAD`, active-document
//! sandbox CSP, and `nosniff`).

use axum::http::header::{
    HeaderName, HeaderValue, ACCEPT_RANGES, CACHE_CONTROL, CONTENT_LENGTH, CONTENT_RANGE,
    CONTENT_TYPE, ETAG, IF_NONE_MATCH,
};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use stratomicon_library::{encode_hex_lower, if_none_match_matches, sha256_bytes};
use stratomicon_protocol::ConditionalBinaryResponse;

/// Strict sandbox CSP applied to untrusted active document MIME types (`text/html`, `image/svg+xml`,
/// `application/xhtml+xml`) to block script execution and network exfiltration.
const ACTIVE_DOCUMENT_SANDBOX_CSP: &str = "sandbox; default-src 'none'";

/// Security header applying strict sandbox CSP on active document responses.
const CSP_HEADER: HeaderName = HeaderName::from_static("content-security-policy");

/// Byte length of the SHA-256 prefix encoded into strong HTTP `ETag` headers (128 bits).
const ETAG_DIGEST_PREFIX_BYTES: usize = 16;

/// Security header disabling MIME type sniffing on served vault and plugin assets.
const NOSNIFF_HEADER: HeaderName = HeaderName::from_static("x-content-type-options");

/// Controls whether active document MIME types receive [`ACTIVE_DOCUMENT_SANDBOX_CSP`].
#[derive(Clone, Copy, Eq, PartialEq)]
pub(super) enum ActiveDocumentCspPolicy {
    /// Omit the strict sandbox header (for `--frontend-dir` app files and verified Core Mermaid sandbox HTML).
    Exempt,
    /// Emit `Content-Security-Policy: sandbox; default-src 'none'` on active document MIME types.
    Sandbox,
}

/// Borrowed metadata applied to HTTP `206 Partial Content` headers for `GET` and `HEAD`.
struct PartialHeaderMetadata<'a> {
    content_length: &'a str,
    content_type: &'static str,
    csp_policy: ActiveDocumentCspPolicy,
    end: u64,
    etag: &'a str,
    start: u64,
    total_size: u64,
}

/// Builds a binary HTTP response for static `--frontend-dir` assets with explicit `Content-Type`,
/// `X-Content-Type-Options: nosniff`, `Cache-Control: no-cache`, strong `ETag`, and `304` support
/// without applying the untrusted-content sandbox CSP.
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
        return build_conditional_binary_response_with_policy(
            ConditionalBinaryResponse::NotModified { etag },
            ActiveDocumentCspPolicy::Exempt,
        );
    }
    build_conditional_binary_response_with_policy(
        ConditionalBinaryResponse::Full {
            body: bytes,
            content_type,
            etag,
            supports_ranges: false,
        },
        ActiveDocumentCspPolicy::Exempt,
    )
}

/// Projects an off-lock [`ConditionalBinaryResponse`] into a `200`, `206`, `304`, or `416` HTTP
/// response while always applying [`ACTIVE_DOCUMENT_SANDBOX_CSP`] to active document MIME types.
#[must_use]
pub(super) fn build_conditional_binary_response(outcome: ConditionalBinaryResponse) -> Response {
    build_conditional_binary_response_with_policy(outcome, ActiveDocumentCspPolicy::Sandbox)
}

/// Projects an off-lock [`ConditionalBinaryResponse`] into an HTTP response under `csp_policy`.
#[must_use]
pub(super) fn build_conditional_binary_response_with_policy(
    outcome: ConditionalBinaryResponse,
    csp_policy: ActiveDocumentCspPolicy,
) -> Response {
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
            apply_partial_headers(
                response.headers_mut(),
                &PartialHeaderMetadata {
                    content_length: &content_length,
                    content_type,
                    csp_policy,
                    end,
                    etag: &etag,
                    start,
                    total_size,
                },
            );
            response
        }
        ConditionalBinaryResponse::PartialHead {
            content_type,
            end,
            etag,
            start,
            total_size,
        } => {
            let content_length = end.saturating_sub(start).saturating_add(1).to_string();
            let mut response = StatusCode::PARTIAL_CONTENT.into_response();
            apply_partial_headers(
                response.headers_mut(),
                &PartialHeaderMetadata {
                    content_length: &content_length,
                    content_type,
                    csp_policy,
                    end,
                    etag: &etag,
                    start,
                    total_size,
                },
            );
            response
        }
        ConditionalBinaryResponse::Head {
            content_type,
            etag,
            supports_ranges,
            total_size,
        } => {
            let content_length = total_size.to_string();
            let mut response = StatusCode::OK.into_response();
            let headers = response.headers_mut();
            headers.insert(CONTENT_TYPE, HeaderValue::from_static(content_type));
            headers.insert(NOSNIFF_HEADER, HeaderValue::from_static("nosniff"));
            headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-cache"));
            if let Ok(length_value) = HeaderValue::from_str(&content_length) {
                headers.insert(CONTENT_LENGTH, length_value);
            }
            if supports_ranges {
                headers.insert(ACCEPT_RANGES, HeaderValue::from_static("bytes"));
            }
            if let Ok(etag_value) = HeaderValue::from_str(&etag) {
                headers.insert(ETAG, etag_value);
            }
            maybe_insert_active_document_csp(headers, content_type, csp_policy);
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
            maybe_insert_active_document_csp(headers, content_type, csp_policy);
            response
        }
    }
}

/// Inserts common `206 Partial Content` headers for both `GET` and `HEAD` ranged responses.
fn apply_partial_headers(headers: &mut HeaderMap, meta: &PartialHeaderMetadata<'_>) {
    headers.insert(CONTENT_TYPE, HeaderValue::from_static(meta.content_type));
    headers.insert(ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    headers.insert(NOSNIFF_HEADER, HeaderValue::from_static("nosniff"));
    headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-cache"));
    if let Ok(range_value) = HeaderValue::from_str(&format!(
        "bytes {}-{}/{}",
        meta.start, meta.end, meta.total_size
    )) {
        headers.insert(CONTENT_RANGE, range_value);
    }
    if let Ok(length_value) = HeaderValue::from_str(meta.content_length) {
        headers.insert(CONTENT_LENGTH, length_value);
    }
    if let Ok(etag_value) = HeaderValue::from_str(meta.etag) {
        headers.insert(ETAG, etag_value);
    }
    maybe_insert_active_document_csp(headers, meta.content_type, meta.csp_policy);
}

/// Returns true when `content_type` carries an active document MIME type prefix before `;`.
fn is_active_document_mime(content_type: &str) -> bool {
    let essence = content_type.split(';').next().map_or("", str::trim);
    essence.eq_ignore_ascii_case("text/html")
        || essence.eq_ignore_ascii_case("image/svg+xml")
        || essence.eq_ignore_ascii_case("application/xhtml+xml")
}

/// Inserts `Content-Security-Policy: sandbox; default-src 'none'` when `csp_policy` is
/// [`ActiveDocumentCspPolicy::Sandbox`] and `content_type` is an active document MIME type.
fn maybe_insert_active_document_csp(
    headers: &mut HeaderMap,
    content_type: &str,
    csp_policy: ActiveDocumentCspPolicy,
) {
    if csp_policy == ActiveDocumentCspPolicy::Sandbox && is_active_document_mime(content_type) {
        headers.insert(
            CSP_HEADER,
            HeaderValue::from_static(ACTIVE_DOCUMENT_SANDBOX_CSP),
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn active_document_csp_matches_html_svg_xhtml_and_skips_non_active_types() {
        for mime in [
            "text/html",
            "text/html; charset=utf-8",
            "TEXT/HTML; charset=UTF-8",
            "image/svg+xml",
            "image/svg+xml; charset=utf-8",
            "application/xhtml+xml",
            "application/xhtml+xml; charset=utf-8",
        ] {
            let response = build_conditional_binary_response(ConditionalBinaryResponse::Head {
                content_type: mime,
                etag: "\"abc\"".to_owned(),
                supports_ranges: true,
                total_size: 42,
            });
            assert_eq!(
                response
                    .headers()
                    .get(&CSP_HEADER)
                    .and_then(|value| value.to_str().ok()),
                Some(ACTIVE_DOCUMENT_SANDBOX_CSP),
                "expected sandbox CSP for `{mime}`"
            );
            assert_eq!(
                response
                    .headers()
                    .get(CONTENT_LENGTH)
                    .and_then(|value| value.to_str().ok()),
                Some("42")
            );
        }

        for safe_mime in [
            "application/pdf",
            "text/javascript; charset=utf-8",
            "text/plain; charset=utf-8",
            "image/png",
        ] {
            let response = build_conditional_binary_response(ConditionalBinaryResponse::Head {
                content_type: safe_mime,
                etag: "\"abc\"".to_owned(),
                supports_ranges: true,
                total_size: 10,
            });
            assert!(
                response.headers().get(&CSP_HEADER).is_none(),
                "unexpected CSP for `{safe_mime}`"
            );
        }
    }
}
