// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Conditional binary HTTP response builders (`ETag`, `304`, `206`, `416`, `HEAD`, active-document
//! sandbox CSP, and `nosniff`).

use std::borrow::Cow;
use std::fs::{File, Metadata};
use std::io::{Error as IoError, ErrorKind, Read, Seek, SeekFrom};
use std::path::Path;
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::body::{Body, Bytes};
use axum::http::header::{
    HeaderName, HeaderValue, ACCEPT_RANGES, CACHE_CONTROL, CONTENT_DISPOSITION, CONTENT_LENGTH,
    CONTENT_RANGE, CONTENT_TYPE, ETAG, IF_NONE_MATCH, IF_RANGE, LAST_MODIFIED, RANGE,
};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use futures_core::Stream;
use stratomicon_core::{CoreError, LogLevel, LogSubsystem};
use stratomicon_library::http::{self, ACTIVE_DOCUMENT_SANDBOX_CSP};
use stratomicon_library::{
    if_none_match_matches, is_valid_http_field_value, is_valid_strong_etag,
    parse_single_byte_range, trim_http_ows, ByteRangeResult, MAX_HTTP_RANGE_CHUNK_BYTES,
};
use stratomicon_protocol::{ConditionalBinaryResponse, CoreBridge};
use tokio::fs::File as AsyncFile;
use tokio::io::AsyncReadExt;
use tokio::sync::{mpsc, Semaphore};

use crate::error::ServerError;
use crate::security;

/// Security header applying strict sandbox CSP on active document responses.
const CSP_HEADER: HeaderName = HeaderName::from_static("content-security-policy");

/// Maximum combined UTF-8 bytes accepted across all `If-None-Match` header lines.
const MAX_IF_NONE_MATCH_BYTES: usize = 8 * 1024;

/// Maximum number of `If-None-Match` header lines evaluated on one HTTP request.
const MAX_IF_NONE_MATCH_HEADER_VALUES: usize = 16;

/// Maximum UTF-8 byte length accepted for a single HTTP `If-Range` header value.
const MAX_IF_RANGE_HEADER_BYTES: usize = 1024;

/// Maximum Unix timestamp (`9999-12-31T23:59:59Z`) representable as a 4-digit RFC 9110 `IMF-fixdate`.
const MAX_IMF_FIXDATE_UNIX_SECS: u64 = 253_402_300_799;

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

/// Bounded `futures_core::Stream` delivering file chunks over Tokio async file I/O without full
/// buffering or pinning blocking threads across paused consumer backpressure.
struct FileChunkStream {
    first_chunk: Option<Bytes>,
    receiver: mpsc::Receiver<Result<Bytes, IoError>>,
}

impl FileChunkStream {
    /// Spawns a bounded async chunk reader streaming `remaining` bytes from `file` under
    /// `stream_semaphore`, logging mid-stream disk read failures or unexpected truncations via
    /// `log_bridge` without holding blocking OS threads during downstream backpressure.
    fn spawn(
        file: File,
        first_chunk: Option<Bytes>,
        remaining: u64,
        log_bridge: Option<CoreBridge>,
        stream_semaphore: Arc<Semaphore>,
    ) -> Self {
        let (sender, receiver) = mpsc::channel(STREAM_FILE_CHANNEL_CAPACITY);
        drop(tokio::spawn(stream_opened_file_chunks_async(
            file,
            remaining,
            sender,
            log_bridge,
            stream_semaphore,
        )));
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

/// Projects a prepared static `--frontend-dir` [`ConditionalBinaryResponse`] into an HTTP response
/// with explicit `Content-Type`, `X-Content-Type-Options: nosniff`, `Cache-Control: no-cache`,
/// weak `ETag`, `HEAD`, and `304` support without applying the untrusted-content sandbox CSP.
#[must_use]
pub(super) fn build_static_frontend_binary_response(
    outcome: ConditionalBinaryResponse,
) -> Response {
    build_conditional_binary_response_with_policy(outcome, BinaryContentPolicy::StaticFrontendAsset)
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
            headers.insert(NOSNIFF_HEADER, HeaderValue::from_static("nosniff"));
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
/// applying untrusted-file MIME downgrading, active-document sandbox CSP, `Content-Disposition`
/// defense-in-depth, `Last-Modified`, and bounded-chunk async body streaming without buffering
/// large media files in RAM or pinning blocking threads.
#[must_use]
pub(super) fn build_streaming_vault_file_response(
    prepared: PreparedVaultFileStream,
    core: &CoreBridge,
    stream_semaphore: Arc<Semaphore>,
) -> Response {
    let policy = BinaryContentPolicy::UntrustedFile;
    match prepared {
        PreparedVaultFileStream::NotModified {
            etag,
            last_modified,
        } => {
            let mut not_modified = StatusCode::NOT_MODIFIED.into_response();
            let headers = not_modified.headers_mut();
            headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-cache"));
            headers.insert(NOSNIFF_HEADER, HeaderValue::from_static("nosniff"));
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
            let stream = FileChunkStream::spawn(
                file,
                None,
                total_size,
                Some(core.clone()),
                stream_semaphore,
            );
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
                        Some(core.clone()),
                        stream_semaphore,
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
    let unix_seconds = modified.duration_since(UNIX_EPOCH).ok()?.as_secs();
    if unix_seconds > MAX_IMF_FIXDATE_UNIX_SECS {
        return None;
    }
    let unix_secs = i64::try_from(unix_seconds).ok()?;
    Some(http::format_http_imf_fixdate(unix_secs))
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

/// Evaluates conditional static `--frontend-dir` headers (`If-None-Match` -> `304`, `HEAD` -> `200`)
/// against a metadata-derived weak `ETag` before reading up to 4 MiB body bytes.
///
/// # Errors
///
/// Returns [`ServerError`] when containment, regular-file validation, size bounds, or reading fails.
pub(super) fn prepare_static_frontend_response(
    canonical_root: &Path,
    relative_path: &str,
    if_none_match: Option<&str>,
    is_head: bool,
) -> Result<ConditionalBinaryResponse, ServerError> {
    let (file, open_metadata, content_type) =
        security::open_contained_static_file_from_canonical(canonical_root, relative_path)?;
    let (etag, total_size) = format_weak_etag_from_metadata(&open_metadata);
    if if_none_match_matches(if_none_match, &etag) {
        return Ok(ConditionalBinaryResponse::NotModified { etag });
    }
    if is_head {
        return Ok(ConditionalBinaryResponse::Head {
            content_type,
            etag,
            supports_ranges: false,
            total_size,
        });
    }
    let body = security::read_bounded_static_file(file, &open_metadata)?;
    Ok(ConditionalBinaryResponse::Full {
        body,
        content_type,
        etag,
        supports_ranges: false,
    })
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

/// Formats a lightweight weak `ETag` validator (`W/"<mtime_hex>-<size_hex>"`) from file metadata.
fn format_weak_etag_from_metadata(metadata: &Metadata) -> (String, u64) {
    let size_bytes = metadata.len();
    let mtime_ns = metadata
        .modified()
        .ok()
        .and_then(|modified| modified.duration_since(UNIX_EPOCH).ok())
        .map_or(0_u128, |duration| duration.as_nanos());
    (
        http::format_weak_mtime_etag(mtime_ns, size_bytes),
        size_bytes,
    )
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

/// Offloads a mid-stream truncation or disk-read error diagnostic onto Tokio's blocking pool
/// when core logging accepts `level`, keeping async worker threads lock-free.
async fn log_stream_diagnostic_async(
    log_bridge: Option<&CoreBridge>,
    level: LogLevel,
    event: &'static str,
    io_error_kind: Option<ErrorKind>,
    remaining: u64,
) {
    let Some(bridge) = log_bridge else {
        return;
    };
    if !bridge.should_log_core(level) {
        return;
    }
    let worker_bridge = bridge.clone();
    let _ = tokio::task::spawn_blocking(move || {
        let _ =
            worker_bridge.log_event_lazy(level, LogSubsystem::Transport, event, None, |fields| {
                if let Some(kind) = io_error_kind {
                    fields.insert("io_error_kind".to_owned(), format!("{kind:?}"));
                }
                fields.insert("remaining_bytes".to_owned(), remaining.to_string());
            });
    })
    .await;
}

/// Streams up to `remaining` bytes from `file` into `sender` in zero-copy 64 KiB async chunks
/// under `stream_semaphore`, releasing blocking threads between reads so paused consumers never
/// exhaust the Tokio blocking pool.
async fn stream_opened_file_chunks_async(
    file: File,
    mut remaining: u64,
    sender: mpsc::Sender<Result<Bytes, IoError>>,
    log_bridge: Option<CoreBridge>,
    stream_semaphore: Arc<Semaphore>,
) {
    let _permit = tokio::select! {
        biased;
        () = sender.closed() => return,
        acquired = stream_semaphore.acquire_owned() => match acquired {
            Ok(permit) => permit,
            Err(_) => return,
        },
    };
    let mut async_file = AsyncFile::from_std(file);
    while remaining > 0 {
        let chunk_limit = usize::try_from(remaining)
            .unwrap_or(STREAM_FILE_CHUNK_BYTES)
            .min(STREAM_FILE_CHUNK_BYTES);
        let mut chunk = Vec::with_capacity(chunk_limit);
        let limit_u64 = u64::try_from(chunk_limit).unwrap_or(u64::MAX);
        let mut limited = (&mut async_file).take(limit_u64);
        let read_result = tokio::select! {
            biased;
            () = sender.closed() => break,
            outcome = limited.read_buf(&mut chunk) => outcome,
        };
        match read_result {
            Ok(0) => {
                log_stream_diagnostic_async(
                    log_bridge.as_ref(),
                    LogLevel::Warn,
                    "server.media_stream.truncated_eof",
                    None,
                    remaining,
                )
                .await;
                let _ = sender
                    .send(Err(IoError::new(
                        ErrorKind::UnexpectedEof,
                        "Vault file truncated while streaming.",
                    )))
                    .await;
                break;
            }
            Ok(bytes_read) => {
                let consumed = u64::try_from(bytes_read).unwrap_or(u64::MAX);
                remaining = remaining.saturating_sub(consumed);
                if sender.send(Ok(Bytes::from(chunk))).await.is_err() {
                    break;
                }
            }
            Err(error) if error.kind() == ErrorKind::Interrupted => {}
            Err(error) => {
                let error_kind = error.kind();
                log_stream_diagnostic_async(
                    log_bridge.as_ref(),
                    LogLevel::Error,
                    "server.media_stream.read_failed",
                    Some(error_kind),
                    remaining,
                )
                .await;
                let _ = sender.send(Err(error)).await;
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

/// Returns true when an untrusted active document MIME type should carry `Content-Disposition: attachment`
/// defense-in-depth, keeping `image/svg+xml` inline so sandboxed `<img>` SVG previews continue working.
fn is_attachment_active_document_mime(content_type: &str) -> bool {
    let essence = content_type.split(';').next().map_or("", str::trim);
    if essence.eq_ignore_ascii_case("image/svg+xml") {
        return false;
    }
    http::is_active_document_mime(content_type)
}

/// Inserts `Content-Security-Policy: sandbox; default-src 'none'` on active documents and
/// `Content-Disposition: attachment` on untrusted non-SVG HTML/XHTML/XML documents.
fn maybe_insert_active_document_csp(
    headers: &mut HeaderMap,
    content_type: &str,
    policy: BinaryContentPolicy,
) {
    if policy != BinaryContentPolicy::StaticFrontendAsset
        && http::is_active_document_mime(content_type)
    {
        headers.insert(
            CSP_HEADER,
            HeaderValue::from_static(ACTIVE_DOCUMENT_SANDBOX_CSP),
        );
        if policy == BinaryContentPolicy::UntrustedFile
            && is_attachment_active_document_mime(content_type)
        {
            headers.insert(CONTENT_DISPOSITION, HeaderValue::from_static("attachment"));
        }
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

        let static_response =
            build_static_frontend_binary_response(ConditionalBinaryResponse::Full {
                body: b"export const ok = true;".to_vec(),
                content_type: "text/javascript; charset=utf-8",
                etag: "W/\"1-17\"".to_owned(),
                supports_ranges: false,
            });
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

        let bridge = CoreBridge::new(
            stratomicon_core::RuntimeMode::LocalVault,
            stratomicon_core::MutationSource::Api,
        );
        let logging_scope = stratomicon_protocol::SettingsScopeDto {
            kind: "global".to_owned(),
            name: "logging".to_owned(),
        };
        let _ = bridge
            .settings_set(stratomicon_protocol::SettingsSetRequestDto {
                bucket: "device".to_owned(),
                expected_vault_epoch: None,
                key: "enabled".to_owned(),
                scope: logging_scope.clone(),
                value: serde_json::Value::Bool(true),
            })
            .expect("enable logging");
        let _ = bridge
            .settings_set(stratomicon_protocol::SettingsSetRequestDto {
                bucket: "device".to_owned(),
                expected_vault_epoch: None,
                key: "level".to_owned(),
                scope: logging_scope,
                value: serde_json::Value::String("warn".to_owned()),
            })
            .expect("set warn log level");

        let semaphore = Arc::new(Semaphore::new(4));
        let mut stream =
            FileChunkStream::spawn(opened, None, expected_len, Some(bridge.clone()), semaphore);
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
        let logs = bridge.get_logs().expect("read logs");
        assert!(
            logs.lines.iter().any(|line| {
                line.event.as_deref() == Some("server.media_stream.truncated_eof")
                    && line.level == Some("warn")
                    && line.fields.get("remaining_bytes").map(String::as_str)
                        == Some(&(initial_len - 1024).to_string())
            }),
            "expected server.media_stream.truncated_eof diagnostic log: {:?}",
            logs.lines
        );
    }

    #[test]
    fn not_modified_responses_include_nosniff_and_untrusted_active_docs_add_attachment_except_svg()
    {
        let conditional_304 =
            build_conditional_binary_response(ConditionalBinaryResponse::NotModified {
                etag: "W/\"1-2\"".to_owned(),
            });
        assert_eq!(conditional_304.status(), StatusCode::NOT_MODIFIED);
        assert_eq!(
            conditional_304
                .headers()
                .get(&NOSNIFF_HEADER)
                .and_then(|value| value.to_str().ok()),
            Some("nosniff")
        );

        let bridge = CoreBridge::new(
            stratomicon_core::RuntimeMode::LocalVault,
            stratomicon_core::MutationSource::Api,
        );
        let stream_304 = build_streaming_vault_file_response(
            PreparedVaultFileStream::NotModified {
                etag: "W/\"1-2\"".to_owned(),
                last_modified: Some("Thu, 01 Jan 1970 00:00:00 GMT".to_owned()),
            },
            &bridge,
            Arc::new(Semaphore::new(2)),
        );
        assert_eq!(stream_304.status(), StatusCode::NOT_MODIFIED);
        assert_eq!(
            stream_304
                .headers()
                .get(&NOSNIFF_HEADER)
                .and_then(|value| value.to_str().ok()),
            Some("nosniff")
        );

        for attachment_mime in [
            "text/html",
            "text/html; charset=utf-8",
            "application/xhtml+xml",
            "text/xml",
            "application/xml",
        ] {
            let response = build_conditional_binary_response(ConditionalBinaryResponse::Full {
                body: b"<html></html>".to_vec(),
                content_type: attachment_mime,
                etag: "\"doc\"".to_owned(),
                supports_ranges: true,
            });
            assert_eq!(
                response
                    .headers()
                    .get(&CSP_HEADER)
                    .and_then(|value| value.to_str().ok()),
                Some(ACTIVE_DOCUMENT_SANDBOX_CSP),
                "expected sandbox CSP for `{attachment_mime}`"
            );
            assert_eq!(
                response
                    .headers()
                    .get(CONTENT_DISPOSITION)
                    .and_then(|value| value.to_str().ok()),
                Some("attachment"),
                "untrusted `{attachment_mime}` must carry Content-Disposition: attachment"
            );
        }

        let svg_response = build_conditional_binary_response(ConditionalBinaryResponse::Full {
            body: b"<svg></svg>".to_vec(),
            content_type: "image/svg+xml",
            etag: "\"svg\"".to_owned(),
            supports_ranges: true,
        });
        assert_eq!(
            svg_response
                .headers()
                .get(&CSP_HEADER)
                .and_then(|value| value.to_str().ok()),
            Some(ACTIVE_DOCUMENT_SANDBOX_CSP)
        );
        assert!(
            svg_response.headers().get(CONTENT_DISPOSITION).is_none(),
            "image/svg+xml must stay inline with sandbox CSP so <img> SVG previews render"
        );

        let static_html = build_static_frontend_binary_response(ConditionalBinaryResponse::Full {
            body: b"<!doctype html>".to_vec(),
            content_type: "text/html; charset=utf-8",
            etag: "\"idx\"".to_owned(),
            supports_ranges: false,
        });
        assert!(static_html.headers().get(&CSP_HEADER).is_none());
        assert!(static_html.headers().get(CONTENT_DISPOSITION).is_none());
    }

    #[test]
    fn stalled_file_chunk_streams_do_not_pin_blocking_threads_and_release_semaphore_permits() {
        use std::fs;
        use std::future::poll_fn;
        use std::process;
        use std::sync::atomic::{AtomicU64, Ordering};

        static BACKPRESSURE_TEST_SEQ: AtomicU64 = AtomicU64::new(0);

        let sequence = BACKPRESSURE_TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let file_path = std::env::temp_dir().join(format!(
            "stratomicon-binary-backpressure-{}-{nanos}-{sequence}.bin",
            process::id()
        ));
        let payload_len = STREAM_FILE_CHUNK_BYTES * 8;
        fs::write(&file_path, vec![0x5A_u8; payload_len]).expect("write 512 KiB fixture");

        // Configure a runtime with exactly ONE blocking thread so any stream pinning a blocking
        // thread across channel backpressure would immediately deadlock spawn_blocking below.
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(1)
            .max_blocking_threads(1)
            .enable_all()
            .build()
            .expect("build single-blocking-thread runtime");

        runtime.block_on(async {
            let semaphore = Arc::new(Semaphore::new(4));
            let expected_len = u64::try_from(payload_len).expect("u64 len");
            let mut stalled_streams = Vec::with_capacity(4);
            for _ in 0..4 {
                let opened = File::open(&file_path).expect("open fixture");
                stalled_streams.push(FileChunkStream::spawn(
                    opened,
                    None,
                    expected_len,
                    None,
                    Arc::clone(&semaphore),
                ));
            }

            // Let all 4 async producers saturate their bounded mpsc channels and park on backpressure.
            tokio::time::sleep(Duration::from_millis(40)).await;

            // The single blocking thread must remain free while all 4 streams are stalled.
            let blocking_check = tokio::time::timeout(
                Duration::from_secs(2),
                tokio::task::spawn_blocking(|| 42_u32),
            )
            .await
            .expect("stalled FileChunkStream consumers must not pin Tokio blocking threads")
            .expect("blocking task must succeed");
            assert_eq!(blocking_check, 42);

            // Drain one stream completely to verify zero-copy byte integrity, drop the other three.
            let mut first = stalled_streams.remove(0);
            let mut total_received: usize = 0;
            while let Some(item) = poll_fn(|context| Pin::new(&mut first).poll_next(context)).await
            {
                let chunk = item.expect("valid stream chunk");
                total_received = total_received.saturating_add(chunk.len());
            }
            assert_eq!(total_received, payload_len);

            drop(stalled_streams);
            let permits_restored = tokio::time::timeout(Duration::from_secs(2), async {
                while semaphore.available_permits() < 4 {
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
            })
            .await;
            assert!(
                permits_restored.is_ok(),
                "dropping stalled FileChunkStreams must release all active-stream semaphore permits"
            );
        });

        let _ = fs::remove_file(&file_path);
    }
}
