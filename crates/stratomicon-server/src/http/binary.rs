// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Conditional binary HTTP response builders (`ETag`, `304`, `206`, `416`, `HEAD`, active-document
//! sandbox CSP, and `nosniff`).

use std::borrow::Cow;
use std::fs::{File, Metadata};
use std::io::{Error as IoError, ErrorKind, Read, Seek, SeekFrom};
use std::pin::Pin;
use std::task::{Context, Poll};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::body::{Body, Bytes};
use axum::http::header::{
    HeaderName, HeaderValue, ACCEPT_RANGES, CACHE_CONTROL, CONTENT_LENGTH, CONTENT_RANGE,
    CONTENT_TYPE, ETAG, IF_NONE_MATCH, IF_RANGE, LAST_MODIFIED, RANGE,
};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use futures_core::Stream;
use stratomicon_core::CoreError;
use stratomicon_library::http;
use stratomicon_library::{
    civil_from_days, encode_hex_lower, if_none_match_matches, is_valid_http_field_value,
    is_valid_strong_etag, parse_single_byte_range, sha256_bytes, trim_http_ows, ByteRangeResult,
    MAX_HTTP_RANGE_CHUNK_BYTES,
};
use stratomicon_protocol::ConditionalBinaryResponse;
use tokio::sync::mpsc;

use crate::error::ServerError;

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

/// Maximum queued 64 KiB chunks buffered in memory per active streaming file response (256 KiB cap).
const STREAM_FILE_CHANNEL_CAPACITY: usize = 4;

/// Bounded per-chunk read size used while streaming raw vault files over HTTP (`64 KiB`).
const STREAM_FILE_CHUNK_BYTES: usize = 64 * 1024;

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

/// Owned RFC 9110 `If-Range` header extraction for resources validating HTTP-date `Last-Modified`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) enum RawIfRangeHeader {
    /// Request carried no `If-Range` header.
    Absent,
    /// Request carried duplicate, oversized, or syntactically invalid `If-Range` field bytes.
    Invalid,
    /// Request carried one bounded trimmed `If-Range` field value.
    Present(String),
}

/// Prepared off-lock outcome for streaming `GET`/`HEAD /api/files/raw/*` responses without
/// buffering large media files in RAM.
pub(super) enum PreparedVaultFileStream {
    /// Complete regular file streamed from an open descriptor (`200 OK`).
    FullStream {
        content_type: &'static str,
        etag: String,
        file: File,
        last_modified: Option<String>,
        total_size: u64,
    },
    /// Small complete regular file already read in one bounded step (`200 OK`).
    FullInline {
        body: Bytes,
        content_type: &'static str,
        etag: String,
        last_modified: Option<String>,
    },
    /// Zero-body metadata response for full `HEAD` requests (`200 OK`).
    Head {
        content_type: &'static str,
        etag: String,
        last_modified: Option<String>,
        total_size: u64,
    },
    /// Client validator matched without reading file bytes (`304 Not Modified`).
    NotModified {
        etag: String,
        last_modified: Option<String>,
    },
    /// Zero-body metadata response for ranged `HEAD` requests (`206 Partial Content`).
    PartialHead {
        content_type: &'static str,
        end: u64,
        etag: String,
        last_modified: Option<String>,
        start: u64,
        total_size: u64,
    },
    /// Single satisfied byte range (`206 Partial Content`), streaming remaining bytes when needed.
    PartialStream {
        content_type: &'static str,
        end: u64,
        etag: String,
        file: Option<File>,
        first_chunk: Bytes,
        last_modified: Option<String>,
        remaining: u64,
        start: u64,
        total_size: u64,
    },
    /// Requested byte range fell outside resource bounds (`416 Range Not Satisfiable`).
    RangeNotSatisfiable { total_size: u64 },
}

/// Bounded `futures_core::Stream` delivering file chunks from a blocking reader without full buffering.
struct FileChunkStream {
    first_chunk: Option<Bytes>,
    receiver: mpsc::Receiver<Result<Bytes, IoError>>,
}

impl FileChunkStream {
    /// Spawns a bounded blocking chunk reader streaming `remaining` bytes from `file`.
    fn spawn(file: File, first_chunk: Option<Bytes>, remaining: u64) -> Self {
        let (sender, receiver) = mpsc::channel(STREAM_FILE_CHANNEL_CAPACITY);
        drop(tokio::task::spawn_blocking(move || {
            stream_opened_file_chunks(file, remaining, &sender);
        }));
        Self {
            first_chunk,
            receiver,
        }
    }
}

impl Stream for FileChunkStream {
    type Item = Result<Bytes, IoError>;

    fn poll_next(mut self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        if let Some(chunk) = self.first_chunk.take() {
            return Poll::Ready(Some(Ok(chunk)));
        }
        self.receiver.poll_recv(context)
    }
}

/// Borrowed metadata applied to HTTP `206 Partial Content` headers for `GET` and `HEAD`.
struct PartialHeaderMetadata<'a> {
    content_length: &'a str,
    content_type: &'static str,
    end: u64,
    etag: &'a str,
    last_modified: Option<&'a str>,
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
#[cfg(test)]
#[must_use]
fn build_conditional_binary_response(outcome: ConditionalBinaryResponse) -> Response {
    build_conditional_binary_response_with_policy(outcome, BinaryContentPolicy::UntrustedFile)
}

/// Projects an off-lock [`ConditionalBinaryResponse`] into an HTTP response under `policy`.
#[must_use]
fn build_conditional_binary_response_with_policy(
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
                    last_modified: None,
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
                    last_modified: None,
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

/// Builds a streaming HTTP response (`200`, `206`, `304`, `416`) for `/api/files/raw/*`
/// applying untrusted-file MIME downgrading, active-document sandbox CSP, `Last-Modified`, and
/// bounded-chunk body streaming without buffering large media files in RAM.
#[must_use]
pub(super) fn build_streaming_vault_file_response(prepared: PreparedVaultFileStream) -> Response {
    let policy = BinaryContentPolicy::UntrustedFile;
    match prepared {
        PreparedVaultFileStream::NotModified {
            etag,
            last_modified,
        } => {
            let mut not_modified = StatusCode::NOT_MODIFIED.into_response();
            let headers = not_modified.headers_mut();
            headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-cache"));
            if let Ok(etag_value) = HeaderValue::from_str(&etag) {
                headers.insert(ETAG, etag_value);
            }
            maybe_insert_last_modified(headers, last_modified.as_deref());
            not_modified
        }
        PreparedVaultFileStream::RangeNotSatisfiable { total_size } => {
            let mut unsatisfiable = StatusCode::RANGE_NOT_SATISFIABLE.into_response();
            let headers = unsatisfiable.headers_mut();
            headers.insert(NOSNIFF_HEADER, HeaderValue::from_static("nosniff"));
            if let Ok(range_value) = HeaderValue::from_str(&format!("bytes */{total_size}")) {
                headers.insert(CONTENT_RANGE, range_value);
            }
            unsatisfiable
        }
        PreparedVaultFileStream::Head {
            content_type,
            etag,
            last_modified,
            total_size,
        } => {
            let effective_mime = effective_content_type(content_type, policy);
            let mut response = StatusCode::OK.into_response();
            apply_full_vault_file_headers(
                response.headers_mut(),
                effective_mime,
                total_size,
                &etag,
                last_modified.as_deref(),
            );
            response
        }
        PreparedVaultFileStream::FullInline {
            body,
            content_type,
            etag,
            last_modified,
        } => {
            let total_size = u64::try_from(body.len()).unwrap_or(u64::MAX);
            let effective_mime = effective_content_type(content_type, policy);
            let mut response = Response::new(Body::from(body));
            *response.status_mut() = StatusCode::OK;
            apply_full_vault_file_headers(
                response.headers_mut(),
                effective_mime,
                total_size,
                &etag,
                last_modified.as_deref(),
            );
            response
        }
        PreparedVaultFileStream::FullStream {
            content_type,
            etag,
            file,
            last_modified,
            total_size,
        } => {
            let effective_mime = effective_content_type(content_type, policy);
            let stream = FileChunkStream::spawn(file, None, total_size);
            let mut response = Response::new(Body::from_stream(stream));
            *response.status_mut() = StatusCode::OK;
            apply_full_vault_file_headers(
                response.headers_mut(),
                effective_mime,
                total_size,
                &etag,
                last_modified.as_deref(),
            );
            response
        }
        PreparedVaultFileStream::PartialHead {
            content_type,
            end,
            etag,
            last_modified,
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
                    last_modified: last_modified.as_deref(),
                    policy,
                    start,
                    total_size,
                },
            );
            response
        }
        PreparedVaultFileStream::PartialStream {
            content_type,
            end,
            etag,
            file,
            first_chunk,
            last_modified,
            remaining,
            start,
            total_size,
        } => {
            let content_length = end.saturating_sub(start).saturating_add(1).to_string();
            let effective_mime = effective_content_type(content_type, policy);
            let body = if remaining > 0 {
                if let Some(opened_file) = file {
                    Body::from_stream(FileChunkStream::spawn(
                        opened_file,
                        Some(first_chunk),
                        remaining,
                    ))
                } else {
                    Body::from(first_chunk)
                }
            } else {
                Body::from(first_chunk)
            };
            let mut response = Response::new(body);
            *response.status_mut() = StatusCode::PARTIAL_CONTENT;
            apply_partial_headers(
                response.headers_mut(),
                &PartialHeaderMetadata {
                    content_length: &content_length,
                    content_type: effective_mime,
                    end,
                    etag: &etag,
                    last_modified: last_modified.as_deref(),
                    policy,
                    start,
                    total_size,
                },
            );
            response
        }
    }
}

/// Extracts and validates an optional single bounded `If-Range` header value for HTTP-date validation.
#[must_use]
pub(super) fn extract_raw_if_range_header(headers: &HeaderMap) -> RawIfRangeHeader {
    let mut values = headers.get_all(IF_RANGE).iter();
    let Some(first) = values.next() else {
        return RawIfRangeHeader::Absent;
    };
    if values.next().is_some()
        || first.len() > MAX_IF_RANGE_HEADER_BYTES
        || !is_valid_http_field_value(first.as_bytes())
    {
        return RawIfRangeHeader::Invalid;
    }
    let Ok(text) = first.to_str() else {
        return RawIfRangeHeader::Invalid;
    };
    let trimmed = trim_http_ows(text);
    if trimmed.is_empty() {
        RawIfRangeHeader::Invalid
    } else {
        RawIfRangeHeader::Present(trimmed.to_owned())
    }
}

/// Formats a [`SystemTime`] as an RFC 9110 Section 5.6.7 `IMF-fixdate`
/// (`Day, DD Mon YYYY HH:MM:SS GMT`), returning `None` for pre-epoch or >9999 timestamps.
#[must_use]
pub(super) fn format_http_imf_fixdate(modified: SystemTime) -> Option<String> {
    const WEEKDAYS: [&str; 7] = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    const MONTHS: [&str; 12] = [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ];
    let unix_seconds = modified.duration_since(UNIX_EPOCH).ok()?.as_secs();
    let days = i64::try_from(unix_seconds / 86_400).ok()?;
    let (year, month, day) = civil_from_days(days);
    if !(1970..=9999).contains(&year) {
        return None;
    }
    let weekday_index = usize::try_from((days + 4).rem_euclid(7)).ok()?;
    let month_index = usize::from(month).checked_sub(1)?;
    let weekday = *WEEKDAYS.get(weekday_index)?;
    let month_name = *MONTHS.get(month_index)?;
    let seconds_in_day = unix_seconds % 86_400;
    let hour = seconds_in_day / 3_600;
    let minute = (seconds_in_day % 3_600) / 60;
    let second = seconds_in_day % 60;
    Some(format!(
        "{weekday}, {day:02} {month_name} {year:04} {hour:02}:{minute:02}:{second:02} GMT"
    ))
}

/// Evaluates an RFC 9110 Section 13.1.5 HTTP-date `If-Range` validator against `modified` and its
/// formatted `last_modified` string, enforcing RFC 9110 Section 8.8.2.2's `>= 1s` age guard.
#[must_use]
pub(super) fn matches_http_date_if_range(
    raw_if_range: &str,
    modified: Option<SystemTime>,
    last_modified: Option<&str>,
    now: SystemTime,
) -> bool {
    let (Some(modified_time), Some(expected_date)) = (modified, last_modified) else {
        return false;
    };
    let Ok(age) = now.duration_since(modified_time) else {
        return false;
    };
    if age < Duration::from_secs(1) {
        return false;
    }
    trim_http_ows(raw_if_range) == expected_date
}

/// Evaluates `If-None-Match`, HTTP-date `If-Range`, and `Range` against one verified open vault
/// file descriptor without buffering large bodies in memory.
///
/// # Errors
///
/// Returns [`ServerError::Core`] (`Io`) when seeking or reading the leading slice fails.
pub(super) fn prepare_vault_file_stream_response(
    mut file: File,
    metadata: &Metadata,
    content_type: &'static str,
    is_head: bool,
    if_none_match: Option<&str>,
    if_range: &RawIfRangeHeader,
    range_header: Option<&str>,
) -> Result<PreparedVaultFileStream, ServerError> {
    let (etag, total_size) = format_weak_etag_from_metadata(metadata);
    let modified = metadata.modified().ok();
    let last_modified = modified.and_then(format_http_imf_fixdate);
    if if_none_match_matches(if_none_match, &etag) {
        return Ok(PreparedVaultFileStream::NotModified {
            etag,
            last_modified,
        });
    }

    let effective_range = match if_range {
        RawIfRangeHeader::Absent => range_header,
        RawIfRangeHeader::Invalid => None,
        RawIfRangeHeader::Present(candidate) => {
            if matches_http_date_if_range(
                candidate,
                modified,
                last_modified.as_deref(),
                SystemTime::now(),
            ) {
                range_header
            } else {
                None
            }
        }
    };

    if let Some(raw_range) = effective_range {
        let max_chunk = u64::try_from(MAX_HTTP_RANGE_CHUNK_BYTES).unwrap_or(2 * 1024 * 1024);
        match parse_single_byte_range(raw_range, total_size, max_chunk) {
            ByteRangeResult::Ignore => {}
            ByteRangeResult::Unsatisfiable => {
                return Ok(PreparedVaultFileStream::RangeNotSatisfiable { total_size });
            }
            ByteRangeResult::Satisfied { end, start } => {
                if is_head {
                    return Ok(PreparedVaultFileStream::PartialHead {
                        content_type,
                        end,
                        etag,
                        last_modified,
                        start,
                        total_size,
                    });
                }
                let slice_len = end.saturating_sub(start).saturating_add(1);
                file.seek(SeekFrom::Start(start))
                    .map_err(|error| ServerError::Core(CoreError::Io(error)))?;
                let first_limit = usize::try_from(slice_len)
                    .unwrap_or(STREAM_FILE_CHUNK_BYTES)
                    .min(STREAM_FILE_CHUNK_BYTES);
                let first_bytes = read_up_to_bytes(&mut file, first_limit)
                    .map_err(|error| ServerError::Core(CoreError::Io(error)))?;
                if first_bytes.is_empty() {
                    let actual_size = file.metadata().map_or(total_size, |meta| meta.len());
                    return Ok(PreparedVaultFileStream::RangeNotSatisfiable {
                        total_size: actual_size,
                    });
                }
                let first_len = u64::try_from(first_bytes.len()).unwrap_or(0);
                let hit_short_eof = first_bytes.len() < first_limit;
                let (actual_end, remaining, stream_file) =
                    if hit_short_eof || first_len >= slice_len {
                        let clamped_end = start.saturating_add(first_len.saturating_sub(1));
                        (clamped_end, 0_u64, None)
                    } else {
                        (end, slice_len.saturating_sub(first_len), Some(file))
                    };
                return Ok(PreparedVaultFileStream::PartialStream {
                    content_type,
                    end: actual_end,
                    etag,
                    file: stream_file,
                    first_chunk: Bytes::from(first_bytes),
                    last_modified,
                    remaining,
                    start,
                    total_size,
                });
            }
        }
    }

    if is_head {
        return Ok(PreparedVaultFileStream::Head {
            content_type,
            etag,
            last_modified,
            total_size,
        });
    }
    let inline_threshold = u64::try_from(STREAM_FILE_CHUNK_BYTES).unwrap_or(64 * 1024);
    if total_size <= inline_threshold {
        let cap = usize::try_from(total_size).unwrap_or(0);
        let bytes = read_up_to_bytes(&mut file, cap)
            .map_err(|error| ServerError::Core(CoreError::Io(error)))?;
        return Ok(PreparedVaultFileStream::FullInline {
            body: Bytes::from(bytes),
            content_type,
            etag,
            last_modified,
        });
    }
    Ok(PreparedVaultFileStream::FullStream {
        content_type,
        etag,
        file,
        last_modified,
        total_size,
    })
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

/// Inserts common `200 OK` headers for full vault file `GET` and `HEAD` responses.
fn apply_full_vault_file_headers(
    headers: &mut HeaderMap,
    effective_mime: &'static str,
    total_size: u64,
    etag: &str,
    last_modified: Option<&str>,
) {
    headers.insert(CONTENT_TYPE, HeaderValue::from_static(effective_mime));
    headers.insert(ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    headers.insert(NOSNIFF_HEADER, HeaderValue::from_static("nosniff"));
    headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-cache"));
    if let Ok(length_value) = HeaderValue::from_str(&total_size.to_string()) {
        headers.insert(CONTENT_LENGTH, length_value);
    }
    if let Ok(etag_value) = HeaderValue::from_str(etag) {
        headers.insert(ETAG, etag_value);
    }
    maybe_insert_last_modified(headers, last_modified);
    maybe_insert_active_document_csp(headers, effective_mime, BinaryContentPolicy::UntrustedFile);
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
    maybe_insert_last_modified(headers, meta.last_modified);
    maybe_insert_active_document_csp(headers, meta.content_type, meta.policy);
}

/// Formats a lightweight weak `ETag` validator matching `stratomicon-core` (`W/"<mtime_hex>-<len_hex>"`).
fn format_weak_etag_from_metadata(metadata: &Metadata) -> (String, u64) {
    let size_bytes = metadata.len();
    let mtime_ns = metadata
        .modified()
        .ok()
        .and_then(|modified| modified.duration_since(UNIX_EPOCH).ok())
        .map_or(0_u128, |duration| duration.as_nanos());
    (format!("W/\"{mtime_ns:x}-{size_bytes:x}\""), size_bytes)
}

/// Inserts a `Last-Modified` header when a valid RFC 9110 `IMF-fixdate` is available.
fn maybe_insert_last_modified(headers: &mut HeaderMap, last_modified: Option<&str>) {
    if let Some(date_value) = last_modified {
        if let Ok(header_value) = HeaderValue::from_str(date_value) {
            headers.insert(LAST_MODIFIED, header_value);
        }
    }
}

/// Reads up to `limit` bytes from `file`, retrying `EINTR` without failing on short EOF reads.
fn read_up_to_bytes(file: &mut File, limit: usize) -> Result<Vec<u8>, IoError> {
    if limit == 0 {
        return Ok(Vec::new());
    }
    let mut output = Vec::with_capacity(limit);
    file.by_ref()
        .take(u64::try_from(limit).unwrap_or(u64::MAX))
        .read_to_end(&mut output)?;
    Ok(output)
}

/// Streams up to `remaining` bytes from `file` into `sender` in bounded 64 KiB chunks.
fn stream_opened_file_chunks(
    mut file: File,
    mut remaining: u64,
    sender: &mpsc::Sender<Result<Bytes, IoError>>,
) {
    let mut buffer = vec![0_u8; STREAM_FILE_CHUNK_BYTES];
    while remaining > 0 {
        let chunk_limit = usize::try_from(remaining)
            .unwrap_or(STREAM_FILE_CHUNK_BYTES)
            .min(STREAM_FILE_CHUNK_BYTES);
        let Some(target) = buffer.get_mut(..chunk_limit) else {
            break;
        };
        match file.read(target) {
            Ok(0) => {
                let _ = sender.blocking_send(Err(IoError::new(
                    ErrorKind::UnexpectedEof,
                    "Vault file truncated while streaming.",
                )));
                break;
            }
            Ok(bytes_read) => {
                let consumed = u64::try_from(bytes_read).unwrap_or(u64::MAX);
                remaining = remaining.saturating_sub(consumed);
                if let Some(slice) = target.get(..bytes_read) {
                    if sender
                        .blocking_send(Ok(Bytes::copy_from_slice(slice)))
                        .is_err()
                    {
                        break;
                    }
                }
            }
            Err(error) if error.kind() == ErrorKind::Interrupted => {}
            Err(error) => {
                let _ = sender.blocking_send(Err(error));
                break;
            }
        }
    }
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

    #[test]
    fn http_imf_fixdate_and_if_range_age_guard_enforce_rfc9110_rules() {
        let epoch_text = format_http_imf_fixdate(UNIX_EPOCH).expect("epoch formats");
        assert_eq!(epoch_text, "Thu, 01 Jan 1970 00:00:00 GMT");

        let oct_2026_days = u64::try_from(stratomicon_library::days_from_civil(2026, 10, 21))
            .expect("positive days");
        let oct_2026 =
            UNIX_EPOCH + Duration::from_secs(oct_2026_days * 86_400 + 7 * 3600 + 28 * 60);
        let oct_text = format_http_imf_fixdate(oct_2026).expect("2026 date formats");
        assert_eq!(oct_text, "Wed, 21 Oct 2026 07:28:00 GMT");

        // Age < 1s or future mtime must fail strong HTTP-date If-Range comparison.
        assert!(!matches_http_date_if_range(
            &oct_text,
            Some(oct_2026),
            Some(&oct_text),
            oct_2026
        ));
        assert!(!matches_http_date_if_range(
            &oct_text,
            Some(oct_2026),
            Some(&oct_text),
            oct_2026 + Duration::from_millis(999)
        ));
        assert!(!matches_http_date_if_range(
            &oct_text,
            Some(oct_2026 + Duration::from_secs(5)),
            Some(&oct_text),
            oct_2026
        ));

        // Age >= 1s with exact date match (optional OWS) passes; mismatched date or ETag fails.
        let aged_now = oct_2026 + Duration::from_secs(1);
        assert!(matches_http_date_if_range(
            &oct_text,
            Some(oct_2026),
            Some(&oct_text),
            aged_now
        ));
        assert!(matches_http_date_if_range(
            &format!(" \t{oct_text}\t "),
            Some(oct_2026),
            Some(&oct_text),
            aged_now
        ));
        assert!(!matches_http_date_if_range(
            "Wed, 21 Oct 2026 07:27:59 GMT",
            Some(oct_2026),
            Some(&oct_text),
            aged_now
        ));
        assert!(!matches_http_date_if_range(
            "W/\"1234-5678\"",
            Some(oct_2026),
            Some(&oct_text),
            aged_now
        ));
    }

    #[tokio::test]
    async fn file_chunk_stream_signals_unexpected_eof_when_opened_file_is_truncated() {
        use std::fs::{self, OpenOptions};
        use std::future::poll_fn;
        use std::process;
        use std::sync::atomic::{AtomicU64, Ordering};

        static TRUNCATE_TEST_SEQ: AtomicU64 = AtomicU64::new(0);

        let sequence = TRUNCATE_TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let file_path = std::env::temp_dir().join(format!(
            "stratomicon-binary-truncate-{}-{nanos}-{sequence}.bin",
            process::id()
        ));
        let initial_len = STREAM_FILE_CHUNK_BYTES + 16 * 1024;
        fs::write(&file_path, vec![0xAB_u8; initial_len]).expect("write >64 KiB file");

        let opened = File::open(&file_path).expect("open file for streaming");
        let expected_len = u64::try_from(initial_len).expect("u64 len");

        // Truncate the file after opening so streaming hits EOF while remaining > 0.
        let writer = OpenOptions::new()
            .write(true)
            .open(&file_path)
            .expect("open file for truncation");
        writer.set_len(1024).expect("truncate file");
        drop(writer);

        let mut stream = FileChunkStream::spawn(opened, None, expected_len);
        let mut received_bytes: usize = 0;
        let mut observed_error: Option<ErrorKind> = None;
        while let Some(item) = poll_fn(|context| Pin::new(&mut stream).poll_next(context)).await {
            match item {
                Ok(chunk) => received_bytes = received_bytes.saturating_add(chunk.len()),
                Err(error) => {
                    observed_error = Some(error.kind());
                    break;
                }
            }
        }

        let _ = fs::remove_file(&file_path);
        assert_eq!(received_bytes, 1024);
        assert_eq!(
            observed_error,
            Some(ErrorKind::UnexpectedEof),
            "FileChunkStream must yield UnexpectedEof when file shrinks mid-stream"
        );
    }
}
