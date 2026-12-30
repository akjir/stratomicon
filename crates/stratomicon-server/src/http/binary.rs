// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Conditional binary HTTP response builders (`ETag`, `304`, `206`, `416`, `HEAD`, active-document
//! sandbox CSP, and `nosniff`).

use std::borrow::Cow;

use axum::http::header::{
    HeaderName, HeaderValue, ACCEPT_RANGES, CACHE_CONTROL, CONTENT_LENGTH, CONTENT_RANGE,
    CONTENT_TYPE, ETAG, IF_NONE_MATCH, IF_RANGE, RANGE,
};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use stratomicon_library::http;
use stratomicon_library::{
    encode_hex_lower, if_none_match_matches, is_valid_http_field_value, is_valid_strong_etag,
    sha256_bytes, trim_http_ows,
};
use stratomicon_protocol::ConditionalBinaryResponse;

/// Strict sandbox CSP applied to untrusted active document MIME types (`text/html`, `image/svg+xml`,
/// `application/xhtml+xml`) to block script execution and network exfiltration.
const ACTIVE_DOCUMENT_SANDBOX_CSP: &str = "sandbox; default-src 'none'";

/// Security header applying strict sandbox CSP on active document responses.
const CSP_HEADER: HeaderName = HeaderName::from_static("content-security-policy");

/// Byte length of the SHA-256 prefix encoded into strong HTTP `ETag` headers (128 bits).
const ETAG_DIGEST_PREFIX_BYTES: usize = 16;

/// Maximum combined UTF-8 bytes accepted across all `If-None-Match` header lines.
const MAX_IF_NONE_MATCH_BYTES: usize = 8 * 1024;

/// Maximum number of `If-None-Match` header lines evaluated on one HTTP request.
const MAX_IF_NONE_MATCH_HEADER_VALUES: usize = 16;

/// Maximum UTF-8 byte length accepted for a single HTTP `If-Range` header value.
const MAX_IF_RANGE_HEADER_BYTES: usize = 1024;

/// Maximum UTF-8 byte length accepted for a single HTTP `Range` header value.
const MAX_RANGE_HEADER_BYTES: usize = 1024;

/// Security header disabling MIME type sniffing on served vault and plugin assets.
const NOSNIFF_HEADER: HeaderName = HeaderName::from_static("x-content-type-options");

/// Controls active-document sandbox CSP and executable JavaScript MIME downgrading on binaries.
#[derive(Clone, Copy, Eq, PartialEq)]
pub(super) enum BinaryContentPolicy {
    /// Plugin UI assets (`/api/plugins/*/assets/*`): sandbox active documents, preserve JavaScript modules.
    PluginAsset,
    /// Static `--frontend-dir` application assets: omit untrusted sandbox CSP and preserve MIME types.
    StaticFrontendAsset,
    /// Untrusted vault files (`/api/files/raw/*`): sandbox active documents and downgrade JavaScript MIME types.
    UntrustedFile,
}

/// Parsed RFC 9110 Section 13.1.5 `If-Range` precondition state for strong-ETag resources.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum IfRangeHeader<'a> {
    /// Request carried no `If-Range` header.
    Absent,
    /// Request carried a duplicate, oversized, malformed, weak-`ETag`, or HTTP-date `If-Range`
    /// header that can never strongly match a strong `ETag` (requiring `Range` to be ignored).
    Invalid,
    /// Request carried one well-formed strong entity-tag (`"..."`) eligible for strong comparison.
    StrongTag(&'a str),
}

/// Borrowed metadata applied to HTTP `206 Partial Content` headers for `GET` and `HEAD`.
struct PartialHeaderMetadata<'a> {
    content_length: &'a str,
    content_type: &'static str,
    end: u64,
    etag: &'a str,
    policy: BinaryContentPolicy,
    start: u64,
    total_size: u64,
}

/// Builds a binary HTTP response for static `--frontend-dir` assets with explicit `Content-Type`,
/// `X-Content-Type-Options: nosniff`, `Cache-Control: no-cache`, strong `ETag`, `HEAD`, and `304`
/// support without applying the untrusted-content sandbox CSP.
#[must_use]
pub(super) fn build_binary_response(
    request_headers: &HeaderMap,
    bytes: Vec<u8>,
    content_type: &'static str,
    is_head: bool,
) -> Response {
    let digest = sha256_bytes(&bytes);
    let prefix = digest.get(..ETAG_DIGEST_PREFIX_BYTES).unwrap_or(&digest);
    let etag = format!("\"{}\"", encode_hex_lower(prefix));
    let raw_if_none_match = extract_if_none_match_header(request_headers);

    if if_none_match_matches(raw_if_none_match.as_deref(), &etag) {
        return build_conditional_binary_response_with_policy(
            ConditionalBinaryResponse::NotModified { etag },
            BinaryContentPolicy::StaticFrontendAsset,
        );
    }
    if is_head {
        let total_size = u64::try_from(bytes.len()).unwrap_or(u64::MAX);
        return build_conditional_binary_response_with_policy(
            ConditionalBinaryResponse::Head {
                content_type,
                etag,
                supports_ranges: false,
                total_size,
            },
            BinaryContentPolicy::StaticFrontendAsset,
        );
    }
    build_conditional_binary_response_with_policy(
        ConditionalBinaryResponse::Full {
            body: bytes,
            content_type,
            etag,
            supports_ranges: false,
        },
        BinaryContentPolicy::StaticFrontendAsset,
    )
}

/// Projects an off-lock untrusted vault file [`ConditionalBinaryResponse`] into a `200`, `206`,
/// `304`, or `416` HTTP response, applying [`ACTIVE_DOCUMENT_SANDBOX_CSP`] to active documents and
/// downgrading executable JavaScript MIME types to `text/plain; charset=utf-8`.
#[must_use]
pub(super) fn build_conditional_binary_response(outcome: ConditionalBinaryResponse) -> Response {
    build_conditional_binary_response_with_policy(outcome, BinaryContentPolicy::UntrustedFile)
}

/// Projects an off-lock [`ConditionalBinaryResponse`] into an HTTP response under `policy`.
#[must_use]
pub(super) fn build_conditional_binary_response_with_policy(
    outcome: ConditionalBinaryResponse,
    policy: BinaryContentPolicy,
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
            let effective_mime = effective_content_type(content_type, policy);
            let mut response = (StatusCode::PARTIAL_CONTENT, body).into_response();
            apply_partial_headers(
                response.headers_mut(),
                &PartialHeaderMetadata {
                    content_length: &content_length,
                    content_type: effective_mime,
                    end,
                    etag: &etag,
                    policy,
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
            let effective_mime = effective_content_type(content_type, policy);
            let mut response = StatusCode::PARTIAL_CONTENT.into_response();
            apply_partial_headers(
                response.headers_mut(),
                &PartialHeaderMetadata {
                    content_length: &content_length,
                    content_type: effective_mime,
                    end,
                    etag: &etag,
                    policy,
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
            let effective_mime = effective_content_type(content_type, policy);
            let mut response = StatusCode::OK.into_response();
            let headers = response.headers_mut();
            headers.insert(CONTENT_TYPE, HeaderValue::from_static(effective_mime));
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
            maybe_insert_active_document_csp(headers, effective_mime, policy);
            response
        }
        ConditionalBinaryResponse::Full {
            body,
            content_type,
            etag,
            supports_ranges,
        } => {
            let effective_mime = effective_content_type(content_type, policy);
            let mut response = (StatusCode::OK, body).into_response();
            let headers = response.headers_mut();
            headers.insert(CONTENT_TYPE, HeaderValue::from_static(effective_mime));
            headers.insert(NOSNIFF_HEADER, HeaderValue::from_static("nosniff"));
            headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-cache"));
            if supports_ranges {
                headers.insert(ACCEPT_RANGES, HeaderValue::from_static("bytes"));
            }
            if let Ok(etag_value) = HeaderValue::from_str(&etag) {
                headers.insert(ETAG, etag_value);
            }
            maybe_insert_active_document_csp(headers, effective_mime, policy);
            response
        }
    }
}

/// Projects an off-lock verified plugin asset [`ConditionalBinaryResponse`] into an HTTP response,
/// applying [`ACTIVE_DOCUMENT_SANDBOX_CSP`] to active documents while preserving JavaScript modules.
#[must_use]
pub(super) fn build_plugin_asset_binary_response(outcome: ConditionalBinaryResponse) -> Response {
    build_conditional_binary_response_with_policy(outcome, BinaryContentPolicy::PluginAsset)
}

/// Extracts and combines all `If-None-Match` header field lines per RFC 9110 Section 5.3 with
/// strict header-count, byte-length, and RFC 9110 field-value bounds.
///
/// Returns `None` when absent, malformed, or exceeding bounds so callers fall back safely to `200`.
#[must_use]
pub(super) fn extract_if_none_match_header(headers: &HeaderMap) -> Option<Cow<'_, str>> {
    let mut count: usize = 0;
    let mut total_bytes: usize = 0;
    let mut single_value: Option<&str> = None;
    let mut combined: Option<String> = None;

    for raw_value in headers.get_all(IF_NONE_MATCH) {
        count += 1;
        if count > MAX_IF_NONE_MATCH_HEADER_VALUES
            || !is_valid_http_field_value(raw_value.as_bytes())
        {
            return None;
        }
        let text = raw_value.to_str().ok()?;
        let trimmed = trim_http_ows(text);
        if trimmed.is_empty() {
            continue;
        }
        if let Some(buffer) = combined.as_mut() {
            total_bytes = total_bytes.saturating_add(2).saturating_add(trimmed.len());
            if total_bytes > MAX_IF_NONE_MATCH_BYTES {
                return None;
            }
            buffer.push_str(", ");
            buffer.push_str(trimmed);
        } else if let Some(first) = single_value {
            total_bytes = first.len().saturating_add(2).saturating_add(trimmed.len());
            if total_bytes > MAX_IF_NONE_MATCH_BYTES {
                return None;
            }
            let mut buffer = String::with_capacity(total_bytes);
            buffer.push_str(first);
            buffer.push_str(", ");
            buffer.push_str(trimmed);
            combined = Some(buffer);
        } else {
            total_bytes = trimmed.len();
            if total_bytes > MAX_IF_NONE_MATCH_BYTES {
                return None;
            }
            single_value = Some(trimmed);
        }
    }

    if let Some(owned) = combined {
        Some(Cow::Owned(owned))
    } else {
        single_value.map(Cow::Borrowed)
    }
}

/// Extracts and validates an optional single RFC 9110 Section 13.1.5 `If-Range` header for
/// strong-ETag resources that do not emit `Last-Modified`.
///
/// Any duplicate, oversized, malformed, weak (`W/"..."`), or HTTP-date `If-Range` value returns
/// [`IfRangeHeader::Invalid`] so callers suppress `Range` and return `200 OK` full content.
#[must_use]
pub(super) fn extract_if_range_header(headers: &HeaderMap) -> IfRangeHeader<'_> {
    let mut values = headers.get_all(IF_RANGE).iter();
    let Some(first) = values.next() else {
        return IfRangeHeader::Absent;
    };
    if values.next().is_some()
        || first.len() > MAX_IF_RANGE_HEADER_BYTES
        || !is_valid_http_field_value(first.as_bytes())
    {
        return IfRangeHeader::Invalid;
    }
    let Ok(text) = first.to_str() else {
        return IfRangeHeader::Invalid;
    };
    let trimmed = trim_http_ows(text);
    if is_valid_strong_etag(trimmed) {
        IfRangeHeader::StrongTag(trimmed)
    } else {
        IfRangeHeader::Invalid
    }
}

/// Extracts a single bounded RFC 9110 `Range` header value.
///
/// Returns `None` when absent, when multiple `Range` header lines are present (falling back to
/// `200 OK` full content per RFC 9110 Sections 5.3 and 14.1.2), or when invalid/oversized.
#[must_use]
pub(super) fn extract_single_range_header(headers: &HeaderMap) -> Option<&str> {
    let mut values = headers.get_all(RANGE).iter();
    let first = values.next()?;
    if values.next().is_some() {
        return None;
    }
    if first.len() > MAX_RANGE_HEADER_BYTES || !is_valid_http_field_value(first.as_bytes()) {
        return None;
    }
    first.to_str().ok()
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
    maybe_insert_active_document_csp(headers, meta.content_type, meta.policy);
}

/// Resolves the emitted `Content-Type` under `policy`, downgrading executable JavaScript MIME
/// types to `text/plain; charset=utf-8` for untrusted vault files only.
fn effective_content_type(content_type: &'static str, policy: BinaryContentPolicy) -> &'static str {
    if policy == BinaryContentPolicy::UntrustedFile {
        http::safe_untrusted_file_mime(content_type)
    } else {
        content_type
    }
}

/// Returns true when `content_type` carries an active document MIME type prefix before `;`.
fn is_active_document_mime(content_type: &str) -> bool {
    let essence = content_type.split(';').next().map_or("", str::trim);
    essence.eq_ignore_ascii_case("text/html")
        || essence.eq_ignore_ascii_case("image/svg+xml")
        || essence.eq_ignore_ascii_case("application/xhtml+xml")
}

/// Inserts `Content-Security-Policy: sandbox; default-src 'none'` when `policy` sandboxes
/// active documents and `content_type` is an active document MIME type.
fn maybe_insert_active_document_csp(
    headers: &mut HeaderMap,
    content_type: &str,
    policy: BinaryContentPolicy,
) {
    if policy != BinaryContentPolicy::StaticFrontendAsset && is_active_document_mime(content_type) {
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

    #[test]
    fn extract_if_range_header_enforces_single_bounded_strong_etag_rules() {
        let empty_headers = HeaderMap::new();
        assert_eq!(
            extract_if_range_header(&empty_headers),
            IfRangeHeader::Absent
        );

        let mut strong_headers = HeaderMap::new();
        strong_headers.insert(IF_RANGE, HeaderValue::from_static(" \t\"abc123\"\t "));
        assert_eq!(
            extract_if_range_header(&strong_headers),
            IfRangeHeader::StrongTag("\"abc123\"")
        );

        let mut duplicate_headers = HeaderMap::new();
        duplicate_headers.append(IF_RANGE, HeaderValue::from_static("\"abc123\""));
        duplicate_headers.append(IF_RANGE, HeaderValue::from_static("\"def456\""));
        assert_eq!(
            extract_if_range_header(&duplicate_headers),
            IfRangeHeader::Invalid
        );

        for rejected in [
            "W/\"abc123\"",
            "Wed, 21 Oct 2026 07:28:00 GMT",
            "*",
            "",
            "   ",
            "unquoted-tag",
        ] {
            let mut headers = HeaderMap::new();
            headers.insert(
                IF_RANGE,
                HeaderValue::from_str(rejected).expect("header value"),
            );
            assert_eq!(
                extract_if_range_header(&headers),
                IfRangeHeader::Invalid,
                "expected IfRangeHeader::Invalid for `{rejected}`"
            );
        }

        let oversized_tag = format!("\"{}\"", "a".repeat(MAX_IF_RANGE_HEADER_BYTES));
        let mut oversized_headers = HeaderMap::new();
        oversized_headers.insert(
            IF_RANGE,
            HeaderValue::from_str(&oversized_tag).expect("oversized header value"),
        );
        assert_eq!(
            extract_if_range_header(&oversized_headers),
            IfRangeHeader::Invalid
        );
    }

    #[test]
    fn untrusted_binary_responses_downgrade_javascript_mimes_while_plugin_and_static_preserve() {
        for js_mime in [
            "text/javascript",
            "text/javascript; charset=utf-8",
            "application/javascript",
            "application/ecmascript",
        ] {
            for outcome in [
                ConditionalBinaryResponse::Full {
                    body: b"console.log(1);".to_vec(),
                    content_type: js_mime,
                    etag: "\"abc\"".to_owned(),
                    supports_ranges: true,
                },
                ConditionalBinaryResponse::Head {
                    content_type: js_mime,
                    etag: "\"abc\"".to_owned(),
                    supports_ranges: true,
                    total_size: 15,
                },
                ConditionalBinaryResponse::Partial {
                    body: b"console".to_vec(),
                    content_type: js_mime,
                    end: 6,
                    etag: "\"abc\"".to_owned(),
                    start: 0,
                    total_size: 15,
                },
                ConditionalBinaryResponse::PartialHead {
                    content_type: js_mime,
                    end: 6,
                    etag: "\"abc\"".to_owned(),
                    start: 0,
                    total_size: 15,
                },
            ] {
                let untrusted = build_conditional_binary_response(outcome);
                assert_eq!(
                    untrusted
                        .headers()
                        .get(CONTENT_TYPE)
                        .and_then(|value| value.to_str().ok()),
                    Some("text/plain; charset=utf-8"),
                    "untrusted route must downgrade `{js_mime}` to text/plain"
                );
                assert_eq!(
                    untrusted
                        .headers()
                        .get(&NOSNIFF_HEADER)
                        .and_then(|value| value.to_str().ok()),
                    Some("nosniff")
                );
            }

            let plugin_response =
                build_plugin_asset_binary_response(ConditionalBinaryResponse::Full {
                    body: b"export default 1;".to_vec(),
                    content_type: js_mime,
                    etag: "\"abc\"".to_owned(),
                    supports_ranges: true,
                });
            assert_eq!(
                plugin_response
                    .headers()
                    .get(CONTENT_TYPE)
                    .and_then(|value| value.to_str().ok()),
                Some(js_mime),
                "plugin asset route must preserve `{js_mime}`"
            );
        }

        let static_response = build_binary_response(
            &HeaderMap::new(),
            b"export const ok = true;".to_vec(),
            "text/javascript; charset=utf-8",
            false,
        );
        assert_eq!(
            static_response
                .headers()
                .get(CONTENT_TYPE)
                .and_then(|value| value.to_str().ok()),
            Some("text/javascript; charset=utf-8"),
            "static frontend asset must preserve text/javascript"
        );
    }
}
