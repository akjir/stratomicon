// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Linux-only lazy loopback HTTP/1.1 media streaming bridge for `WebKitGTK` `<video>`/`<audio>`.
//!
//! `WebKitGTK`'s `GStreamer` pipeline (`MediaPlayerPrivateGStreamer`) blocks custom URI schemes
//! such as `stratomicon-plugin://` in `isProtocolAllowed` and has no `GStreamer` URI handler for
//! custom schemes. This module starts a read-only, single-purpose loopback media streamer on
//! `127.0.0.1:0` strictly on demand when Linux media playback requests a stream origin.
//!
//! Security invariants:
//! - Loopback-only (`127.0.0.1:0`) with strict `Host: 127.0.0.1:<port>` validation.
//! - Every route requires a per-process 44-character Base62 CSPRNG `session_token` verified in
//!   constant time and registered with `CoreApi::register_log_secret`.
//! - Serves `GET` and `HEAD` only for verified `video/*` and `audio/*` files, re-checking
//!   `SystemFileGrant` identity/permissions/epoch or `CoreBridge` vault containment and
//!   `core.excluded_paths` on every request.
//! - Streams directly from disk in fixed `64 KiB` chunks (`O(1)` RAM) with full RFC 9110
//!   `200`/`206`/`304`/`416` byte-range support and bounded concurrent stream slots.

use std::collections::BTreeMap;
use std::fmt::Write as _;
use std::fs::{File, Metadata};
use std::io::{self, ErrorKind, Read, Seek, SeekFrom, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant, SystemTime};

use stratomicon_core::{
    if_none_match_matches, parse_single_byte_range, ByteRangeResult, LogLevel, PerfTraceSpan,
};
use stratomicon_library::http::ACTIVE_DOCUMENT_SANDBOX_CSP;
use stratomicon_library::{
    constant_time_eq_bytes, generate_base62_id, has_unsafe_relative_path_pattern,
    is_valid_http_field_value, is_video_container_mime, percent_decode_utf8, trim_http_ows,
    PercentDecodeError,
};

use crate::error::IpcError;
use crate::http_conditional::{
    format_http_imf_fixdate, format_weak_etag_from_metadata, matches_http_date_if_range,
    RawIfRangeHeader,
};
use crate::system_fs::is_valid_grant_token;

/// Maximum concurrent active media stream sockets handled simultaneously.
const MAX_CONCURRENT_STREAMS: usize = 16;

/// Maximum combined UTF-8 bytes accepted across all `If-None-Match` header lines.
const MAX_IF_NONE_MATCH_BYTES: usize = 8 * 1024;

/// Maximum number of `If-None-Match` header lines evaluated on one media stream request.
const MAX_IF_NONE_MATCH_HEADER_VALUES: usize = 16;

/// Maximum UTF-8 byte length accepted for a single HTTP `If-Range` header value.
const MAX_IF_RANGE_HEADER_BYTES: usize = 1024;

/// Maximum UTF-8 byte length accepted for a single HTTP `Range` header value.
const MAX_RANGE_HEADER_BYTES: usize = 1024;

/// Maximum HTTP request head bytes read from a loopback media socket (`8 KiB`).
const MAX_REQUEST_HEADER_BYTES: usize = 8 * 1024;

/// Maximum number of HTTP header lines accepted in one media stream request.
const MAX_REQUEST_HEADERS: usize = 32;

/// Exact Base62 character length for per-process media stream session secrets (~262 bits entropy).
const MEDIA_STREAM_SESSION_TOKEN_LEN: usize = 44;

/// Fixed per-connection read timeout waiting for a loopback HTTP request head.
const SOCKET_READ_TIMEOUT: Duration = Duration::from_secs(5);

/// Fixed per-connection write timeout when streaming media chunks to `WebKitGTK`.
const SOCKET_WRITE_TIMEOUT: Duration = Duration::from_secs(15);

/// Fixed streaming copy buffer size (`64 KiB`) keeping per-stream memory `O(1)`.
const STREAM_CHUNK_BYTES: usize = 64 * 1024;

/// Backend resolution and sanitized logging contract injected by `ipc::AppState` so
/// `linux_media_stream` stays strictly acyclic with zero reverse imports.
pub(crate) trait MediaStreamResolver: Send + Sync {
    /// Records one sanitized transport diagnostic event lazily (zero allocations when disabled).
    fn log_transport_event(
        &self,
        level: LogLevel,
        event: &'static str,
        build_fields: &dyn Fn(&mut BTreeMap<String, String>),
    );

    /// Opens a verified out-of-vault system capability grant file for media streaming.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] on invalid, revoked, unauthorized, or missing grants.
    fn open_system_file(&self, token: &str) -> Result<OpenedStreamMedia, IpcError>;

    /// Opens a verified active-vault file for media streaming.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] on closed vault, excluded/invalid paths, or missing files.
    fn open_vault_file(&self, relative_path: &str) -> Result<OpenedStreamMedia, IpcError>;

    /// Registers a runtime secret with the diagnostic log sanitizer for automatic redaction.
    fn register_log_secret(&self, secret: &str);

    /// Returns true when core transport logging currently accepts `level` (lock-free fast path).
    fn should_log_transport(&self, level: LogLevel) -> bool;
}

/// Lazy Linux-only loopback media stream server handle owned by `AppState`.
pub(crate) struct LinuxMediaStreamServer {
    accept_thread: Option<JoinHandle<()>>,
    listen_addr: SocketAddr,
    origin_prefix: String,
    shutdown: Arc<AtomicBool>,
}

impl LinuxMediaStreamServer {
    /// Starts a fresh loopback-only (`127.0.0.1:0`) media streaming listener authenticated by a
    /// freshly generated 44-character Base62 session secret registered for log redaction.
    ///
    /// # Errors
    ///
    /// Returns [`io::Error`] if loopback socket binding or accept-thread creation fails.
    pub(crate) fn start(resolver: Arc<dyn MediaStreamResolver>) -> io::Result<Self> {
        let listener = TcpListener::bind("127.0.0.1:0")?;
        let listen_addr = listener.local_addr()?;
        let session_token = generate_base62_id(MEDIA_STREAM_SESSION_TOKEN_LEN);
        resolver.register_log_secret(&session_token);
        let expected_host = format!("127.0.0.1:{}", listen_addr.port());
        let origin_prefix = format!("http://{expected_host}/media/{session_token}");
        let shutdown = Arc::new(AtomicBool::new(false));
        let active_connections = Arc::new(AtomicUsize::new(0));
        let shared = Arc::new(MediaStreamContext {
            active_connections,
            expected_host,
            resolver,
            session_token,
            shutdown: Arc::clone(&shutdown),
        });
        let worker_context = Arc::clone(&shared);
        let accept_thread = thread::Builder::new()
            .name("stratomicon-linux-media-stream".to_owned())
            .spawn(move || run_accept_loop(&listener, &worker_context))?;

        let port = listen_addr.port();
        shared
            .resolver
            .log_transport_event(LogLevel::Info, "media_stream.started", &|fields| {
                fields.insert("port".to_owned(), port.to_string());
            });

        Ok(Self {
            accept_thread: Some(accept_thread),
            listen_addr,
            origin_prefix,
            shutdown,
        })
    }

    /// Returns the authenticated loopback base prefix (`http://127.0.0.1:<port>/media/<session>`).
    #[must_use]
    pub(crate) fn origin_prefix(&self) -> &str {
        &self.origin_prefix
    }

    /// Signals the accept loop and active streaming workers to stop and joins the accept thread.
    pub(crate) fn shutdown(&mut self) {
        self.shutdown.store(true, Ordering::Release);
        let _ = TcpStream::connect_timeout(&self.listen_addr, Duration::from_millis(250));
        if let Some(handle) = self.accept_thread.take() {
            let _ = handle.join();
        }
    }
}

impl Drop for LinuxMediaStreamServer {
    fn drop(&mut self) {
        self.shutdown();
    }
}

/// RAII slot guard bounding active loopback media streaming worker threads.
struct ActiveConnectionGuard {
    counter: Arc<AtomicUsize>,
}

impl ActiveConnectionGuard {
    /// Atomically claims one stream slot below [`MAX_CONCURRENT_STREAMS`].
    fn try_acquire(counter: &Arc<AtomicUsize>) -> Option<Self> {
        let mut current = counter.load(Ordering::Acquire);
        loop {
            if current >= MAX_CONCURRENT_STREAMS {
                return None;
            }
            match counter.compare_exchange_weak(
                current,
                current + 1,
                Ordering::AcqRel,
                Ordering::Acquire,
            ) {
                Ok(_) => {
                    return Some(Self {
                        counter: Arc::clone(counter),
                    });
                }
                Err(observed) => current = observed,
            }
        }
    }
}

impl Drop for ActiveConnectionGuard {
    fn drop(&mut self) {
        self.counter.fetch_sub(1, Ordering::AcqRel);
    }
}

/// Immutable per-server state shared across the accept loop and bounded connection workers.
struct MediaStreamContext {
    active_connections: Arc<AtomicUsize>,
    expected_host: String,
    resolver: Arc<dyn MediaStreamResolver>,
    session_token: String,
    shutdown: Arc<AtomicBool>,
}

/// Parsed HTTP method allowed by the media stream parser.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum ParsedMethod {
    Get,
    Head,
    Other,
}

impl ParsedMethod {
    /// Returns a static uppercase method label for sanitized diagnostic logs.
    const fn label(self) -> &'static str {
        match self {
            Self::Get => "GET",
            Self::Head => "HEAD",
            Self::Other => "OTHER",
        }
    }
}

/// Validated route parsed from a loopback media stream request URI.
#[derive(Clone, Debug, Eq, PartialEq)]
enum MediaStreamRoute {
    SystemFile { token: String },
    VaultFile { relative_path: String },
}

impl MediaStreamRoute {
    /// Returns a static sanitized `route_kind` label for diagnostic logging.
    const fn route_kind(&self) -> &'static str {
        match self {
            Self::SystemFile { .. } => "system_file",
            Self::VaultFile { .. } => "vault_file",
        }
    }
}

/// Parsed HTTP/1.1 request head validated for loopback media streaming.
struct ParsedHttpRequest {
    allow_cors_origin: Option<&'static str>,
    if_none_match: Option<String>,
    if_range_invalid: bool,
    if_range_value: Option<String>,
    method: ParsedMethod,
    range: Option<String>,
    raw_target: String,
}

/// Typed HTTP request parsing failure mapping cleanly to an HTTP status and sanitized error code.
#[derive(Debug)]
struct RequestParseError {
    error_code: &'static str,
    message: &'static str,
    status: u16,
}

/// Verified opened media target or explicit MIME rejection before opening non-media descriptors.
pub(crate) enum OpenedStreamMedia {
    Opened {
        content_type: &'static str,
        file: File,
        metadata: Metadata,
    },
    UnsupportedMime,
}

/// Sanitized completion outcome recorded for `Trace` `media_stream.request` latency telemetry.
struct MediaStreamTraceOutcome {
    bytes: u64,
    method: &'static str,
    route_kind: &'static str,
    status: u16,
}

/// Parameters required to serialize an HTTP media response header block.
struct StreamHeaderSpec<'a> {
    allow_cors_origin: Option<&'static str>,
    content_length: u64,
    content_range: Option<String>,
    content_type: &'static str,
    etag: &'a str,
    last_modified: Option<&'a str>,
    status_code: u16,
    status_reason: &'static str,
}

/// Returns true when `content_type` is an allowlisted streamable video or `audio/*` MIME type.
#[must_use]
pub(crate) fn is_allowed_stream_media_mime(content_type: &str) -> bool {
    let essence = content_type.split(';').next().map_or("", str::trim);
    is_video_container_mime(essence) || essence.starts_with("audio/")
}

/// Accepts loopback TCP connections until `context.shutdown` is raised and dispatches bounded workers.
fn run_accept_loop(listener: &TcpListener, context: &Arc<MediaStreamContext>) {
    loop {
        match listener.accept() {
            Ok((mut stream, _peer)) => {
                if context.shutdown.load(Ordering::Acquire) {
                    return;
                }
                let Some(guard) = ActiveConnectionGuard::try_acquire(&context.active_connections)
                else {
                    let _ = stream.set_write_timeout(Some(Duration::from_secs(1)));
                    log_stream_failure(
                        context.resolver.as_ref(),
                        "media_stream",
                        "GET",
                        503,
                        "media_stream_busy",
                    );
                    let _ = write_simple_response(
                        &mut stream,
                        503,
                        "Service Unavailable",
                        None,
                        None,
                        b"Media stream busy.",
                        false,
                    );
                    continue;
                };
                let worker_context = Arc::clone(context);
                if thread::Builder::new()
                    .name("stratomicon-linux-media-worker".to_owned())
                    .spawn(move || {
                        let _slot_guard = guard;
                        handle_connection(stream, &worker_context);
                    })
                    .is_err()
                {
                    log_stream_failure(
                        context.resolver.as_ref(),
                        "media_stream",
                        "GET",
                        503,
                        "media_stream_spawn_failed",
                    );
                }
            }
            Err(error) if error.kind() == ErrorKind::Interrupted => {
                if context.shutdown.load(Ordering::Acquire) {
                    return;
                }
            }
            Err(_) => {
                if context.shutdown.load(Ordering::Acquire) {
                    return;
                }
                thread::sleep(Duration::from_millis(10));
            }
        }
    }
}

/// Processes a single HTTP/1.1 media stream request on `stream` with gated `Trace` latency telemetry.
fn handle_connection(mut stream: TcpStream, context: &MediaStreamContext) {
    let trace_span =
        PerfTraceSpan::start_if(context.resolver.should_log_transport(LogLevel::Trace));
    let outcome = handle_connection_inner(&mut stream, context);
    if trace_span.is_active() {
        if let Some(completed) = outcome {
            trace_span.finish_with(|duration_us, duration_ms| {
                let bytes_str = completed.bytes.to_string();
                let duration_us_str = duration_us.to_string();
                let status_str = completed.status.to_string();
                context.resolver.log_transport_event(
                    LogLevel::Trace,
                    "media_stream.request",
                    &|fields| {
                        fields.insert("bytes".to_owned(), bytes_str.clone());
                        fields.insert("duration_ms".to_owned(), duration_ms.clone());
                        fields.insert("duration_us".to_owned(), duration_us_str.clone());
                        fields.insert("method".to_owned(), completed.method.to_owned());
                        fields.insert("route_kind".to_owned(), completed.route_kind.to_owned());
                        fields.insert("status".to_owned(), status_str.clone());
                    },
                );
            });
        }
    }
}

/// Inner HTTP/1.1 media stream request processor returning sanitized trace metadata when a request
/// was processed on `stream`.
fn handle_connection_inner(
    stream: &mut TcpStream,
    context: &MediaStreamContext,
) -> Option<MediaStreamTraceOutcome> {
    let _ = stream.set_read_timeout(Some(SOCKET_READ_TIMEOUT));
    let _ = stream.set_write_timeout(Some(SOCKET_WRITE_TIMEOUT));

    let request = match read_and_parse_request(stream, &context.expected_host) {
        Ok(Some(parsed)) => parsed,
        Ok(None) => return None,
        Err(parse_error) => {
            log_stream_failure(
                context.resolver.as_ref(),
                "invalid_request",
                "UNKNOWN",
                parse_error.status,
                parse_error.error_code,
            );
            let _ = write_simple_response(
                stream,
                parse_error.status,
                reason_phrase(parse_error.status),
                None,
                None,
                parse_error.message.as_bytes(),
                false,
            );
            return Some(MediaStreamTraceOutcome {
                bytes: u64::try_from(parse_error.message.len()).unwrap_or(0),
                method: "UNKNOWN",
                route_kind: "invalid_request",
                status: parse_error.status,
            });
        }
    };

    if request.method == ParsedMethod::Other {
        log_stream_failure(
            context.resolver.as_ref(),
            "invalid_method",
            request.method.label(),
            405,
            "method_not_allowed",
        );
        let body = b"Method not allowed.";
        let _ = write_simple_response(
            stream,
            405,
            "Method Not Allowed",
            request.allow_cors_origin,
            Some(("Allow", "GET, HEAD")),
            body,
            false,
        );
        return Some(MediaStreamTraceOutcome {
            bytes: u64::try_from(body.len()).unwrap_or(0),
            method: request.method.label(),
            route_kind: "invalid_method",
            status: 405,
        });
    }

    let is_head = request.method == ParsedMethod::Head;
    let route = match parse_media_stream_route(&request.raw_target, &context.session_token) {
        Ok(parsed) => parsed,
        Err((status, error_code, message)) => {
            log_stream_failure(
                context.resolver.as_ref(),
                "invalid_route",
                request.method.label(),
                status,
                error_code,
            );
            let _ = write_simple_response(
                stream,
                status,
                reason_phrase(status),
                request.allow_cors_origin,
                None,
                message.as_bytes(),
                is_head,
            );
            return Some(MediaStreamTraceOutcome {
                bytes: if is_head {
                    0
                } else {
                    u64::try_from(message.len()).unwrap_or(0)
                },
                method: request.method.label(),
                route_kind: "invalid_route",
                status,
            });
        }
    };

    let route_kind = route.route_kind();
    let opened = match route {
        MediaStreamRoute::SystemFile { token } => context.resolver.open_system_file(&token),
        MediaStreamRoute::VaultFile { relative_path } => {
            context.resolver.open_vault_file(&relative_path)
        }
    };

    let (file, metadata, content_type) = match opened {
        Ok(OpenedStreamMedia::Opened {
            content_type,
            file,
            metadata,
        }) => (file, metadata, content_type),
        Ok(OpenedStreamMedia::UnsupportedMime) => {
            log_stream_failure(
                context.resolver.as_ref(),
                route_kind,
                request.method.label(),
                403,
                "media_stream_unsupported_mime",
            );
            let body = b"Unsupported media type.";
            let _ = write_simple_response(
                stream,
                403,
                "Forbidden",
                request.allow_cors_origin,
                None,
                body,
                is_head,
            );
            return Some(MediaStreamTraceOutcome {
                bytes: if is_head {
                    0
                } else {
                    u64::try_from(body.len()).unwrap_or(0)
                },
                method: request.method.label(),
                route_kind,
                status: 403,
            });
        }
        Err(error) => {
            let status = error.http_status_code();
            log_stream_failure(
                context.resolver.as_ref(),
                route_kind,
                request.method.label(),
                status,
                error.code(),
            );
            let body = error.public_message().as_bytes();
            let _ = write_simple_response(
                stream,
                status,
                reason_phrase(status),
                request.allow_cors_origin,
                None,
                body,
                is_head,
            );
            return Some(MediaStreamTraceOutcome {
                bytes: if is_head {
                    0
                } else {
                    u64::try_from(body.len()).unwrap_or(0)
                },
                method: request.method.label(),
                route_kind,
                status,
            });
        }
    };

    let (status, bytes) = serve_opened_media_file(
        stream,
        context,
        route_kind,
        &request,
        file,
        &metadata,
        content_type,
    );
    Some(MediaStreamTraceOutcome {
        bytes,
        method: request.method.label(),
        route_kind,
        status,
    })
}

/// Serves an already-verified media file descriptor with conditional `304`, `416`, `206`, or `200`,
/// returning `(status_code, body_bytes_written)`.
fn serve_opened_media_file(
    stream: &mut TcpStream,
    context: &MediaStreamContext,
    route_kind: &'static str,
    request: &ParsedHttpRequest,
    mut file: File,
    metadata: &Metadata,
    content_type: &'static str,
) -> (u16, u64) {
    let is_head = request.method == ParsedMethod::Head;
    let resolver = context.resolver.as_ref();
    let shutdown = &context.shutdown;
    let (etag, total_size) = format_weak_etag_from_metadata(metadata);
    let modified = metadata.modified().ok();
    let last_modified = modified.and_then(format_http_imf_fixdate);

    if if_none_match_matches(request.if_none_match.as_deref(), &etag) {
        if let Err(error) = write_not_modified_response(
            stream,
            &etag,
            last_modified.as_deref(),
            request.allow_cors_origin,
        ) {
            if !is_expected_client_disconnect(&error) {
                log_stream_write_error(resolver, route_kind, &error, 0);
            }
        }
        return (304, 0);
    }

    let raw_if_range = if request.if_range_invalid {
        RawIfRangeHeader::Invalid
    } else if let Some(candidate) = request.if_range_value.as_deref() {
        RawIfRangeHeader::Present(candidate)
    } else {
        RawIfRangeHeader::Absent
    };
    let effective_range = match raw_if_range {
        RawIfRangeHeader::Absent => request.range.as_deref(),
        RawIfRangeHeader::Invalid => None,
        RawIfRangeHeader::Present(candidate) => {
            if matches_http_date_if_range(
                candidate,
                modified,
                last_modified.as_deref(),
                SystemTime::now(),
            ) {
                request.range.as_deref()
            } else {
                None
            }
        }
    };

    if let Some(raw_range) = effective_range {
        match parse_single_byte_range(raw_range, total_size, u64::MAX) {
            ByteRangeResult::Ignore => {}
            ByteRangeResult::Unsatisfiable => {
                log_stream_failure(
                    resolver,
                    route_kind,
                    request.method.label(),
                    416,
                    "range_not_satisfiable",
                );
                let range_header = format!("bytes */{total_size}");
                let _ = write_simple_response(
                    stream,
                    416,
                    "Range Not Satisfiable",
                    request.allow_cors_origin,
                    Some(("Content-Range", range_header.as_str())),
                    b"",
                    true,
                );
                return (416, 0);
            }
            ByteRangeResult::Satisfied { end, start } => {
                let slice_len = end.saturating_sub(start).saturating_add(1);
                if !is_head && file.seek(SeekFrom::Start(start)).is_err() {
                    log_stream_failure(
                        resolver,
                        route_kind,
                        request.method.label(),
                        500,
                        "io_error",
                    );
                    let body = b"Could not read media file.";
                    let _ = write_simple_response(
                        stream,
                        500,
                        "Internal Server Error",
                        request.allow_cors_origin,
                        None,
                        body,
                        false,
                    );
                    return (500, u64::try_from(body.len()).unwrap_or(0));
                }
                let header_spec = StreamHeaderSpec {
                    allow_cors_origin: request.allow_cors_origin,
                    content_length: slice_len,
                    content_range: Some(format!("bytes {start}-{end}/{total_size}")),
                    content_type,
                    etag: &etag,
                    last_modified: last_modified.as_deref(),
                    status_code: 206,
                    status_reason: "Partial Content",
                };
                if let Err(error) = write_media_headers(stream, &header_spec) {
                    if !is_expected_client_disconnect(&error) {
                        log_stream_write_error(resolver, route_kind, &error, slice_len);
                    }
                    return (206, 0);
                }
                if is_head {
                    return (206, 0);
                }
                let written =
                    stream_file_range(stream, &mut file, slice_len, shutdown, resolver, route_kind);
                return (206, written);
            }
        }
    }

    let header_spec = StreamHeaderSpec {
        allow_cors_origin: request.allow_cors_origin,
        content_length: total_size,
        content_range: None,
        content_type,
        etag: &etag,
        last_modified: last_modified.as_deref(),
        status_code: 200,
        status_reason: "OK",
    };
    if let Err(error) = write_media_headers(stream, &header_spec) {
        if !is_expected_client_disconnect(&error) {
            log_stream_write_error(resolver, route_kind, &error, total_size);
        }
        return (200, 0);
    }
    if is_head {
        return (200, 0);
    }
    let written = stream_file_range(
        stream, &mut file, total_size, shutdown, resolver, route_kind,
    );
    (200, written)
}

/// Copies up to `remaining_bytes` from `file` into `stream` using a fixed `64 KiB` heap buffer,
/// exiting cleanly on client seek disconnects (`BrokenPipe`/`ConnectionReset`) or shutdown and
/// logging sanitized transport errors on unexpected disk or socket write failures.
fn stream_file_range(
    stream: &mut TcpStream,
    file: &mut File,
    mut remaining_bytes: u64,
    shutdown: &AtomicBool,
    resolver: &dyn MediaStreamResolver,
    route_kind: &'static str,
) -> u64 {
    let mut buffer = vec![0_u8; STREAM_CHUNK_BYTES];
    let mut bytes_written = 0_u64;
    while remaining_bytes > 0 && !shutdown.load(Ordering::Acquire) {
        let to_read = usize::try_from(remaining_bytes)
            .map_or(STREAM_CHUNK_BYTES, |value| value.min(STREAM_CHUNK_BYTES));
        let read_count = match file.read(&mut buffer[..to_read]) {
            Ok(0) => {
                resolver.log_transport_event(
                    LogLevel::Warn,
                    "media_stream.truncated_eof",
                    &|fields| {
                        fields.insert("remaining_bytes".to_owned(), remaining_bytes.to_string());
                        fields.insert("route_kind".to_owned(), route_kind.to_owned());
                    },
                );
                return bytes_written;
            }
            Ok(count) => count,
            Err(error) if error.kind() == ErrorKind::Interrupted => continue,
            Err(error) => {
                let error_kind = error.kind();
                resolver.log_transport_event(
                    LogLevel::Error,
                    "media_stream.read_failed",
                    &|fields| {
                        fields.insert("io_error_kind".to_owned(), format!("{error_kind:?}"));
                        fields.insert("remaining_bytes".to_owned(), remaining_bytes.to_string());
                        fields.insert("route_kind".to_owned(), route_kind.to_owned());
                    },
                );
                return bytes_written;
            }
        };
        if let Err(error) = stream.write_all(&buffer[..read_count]) {
            if !is_expected_client_disconnect(&error) {
                log_stream_write_error(resolver, route_kind, &error, remaining_bytes);
            }
            return bytes_written;
        }
        let consumed = u64::try_from(read_count).unwrap_or(0);
        bytes_written = bytes_written.saturating_add(consumed);
        remaining_bytes = remaining_bytes.saturating_sub(consumed);
    }
    if let Err(error) = stream.flush() {
        if !is_expected_client_disconnect(&error) {
            log_stream_write_error(resolver, route_kind, &error, remaining_bytes);
        }
    }
    bytes_written
}

/// Reads a bounded HTTP/1.1 request head (`<= 8 KiB`) and validates host, origin, and headers.
fn read_and_parse_request(
    stream: &mut TcpStream,
    expected_host: &str,
) -> Result<Option<ParsedHttpRequest>, RequestParseError> {
    let raw_head = read_bounded_request_head(stream)?;
    if raw_head.is_empty() {
        return Ok(None);
    }
    parse_http_request_head(&raw_head, expected_host).map(Some)
}

/// Reads from `stream` until `\r\n\r\n` or [`MAX_REQUEST_HEADER_BYTES`] under one cumulative
/// [`SOCKET_READ_TIMEOUT`] deadline so trickle Slowloris clients cannot pin worker threads.
fn read_bounded_request_head(stream: &mut TcpStream) -> Result<Vec<u8>, RequestParseError> {
    read_bounded_request_head_with_timeout(stream, SOCKET_READ_TIMEOUT)
}

/// Reads from `stream` until `\r\n\r\n` or [`MAX_REQUEST_HEADER_BYTES`] within a single cumulative
/// wall-clock deadline `timeout`.
fn read_bounded_request_head_with_timeout(
    stream: &mut TcpStream,
    timeout: Duration,
) -> Result<Vec<u8>, RequestParseError> {
    let mut buffer = Vec::with_capacity(512);
    let mut chunk = [0_u8; 1024];
    let deadline = Instant::now() + timeout;
    loop {
        let Some(remaining_timeout) = deadline.checked_duration_since(Instant::now()) else {
            return timeout_request_head_outcome(&buffer);
        };
        if remaining_timeout.is_zero() {
            return timeout_request_head_outcome(&buffer);
        }
        let _ = stream.set_read_timeout(Some(remaining_timeout));
        let remaining = MAX_REQUEST_HEADER_BYTES.saturating_sub(buffer.len());
        let to_read = remaining.min(chunk.len());
        if to_read == 0 {
            return Err(RequestParseError {
                error_code: "request_headers_too_large",
                message: "Request headers exceed maximum size.",
                status: 431,
            });
        }
        let read_count = match stream.read(&mut chunk[..to_read]) {
            Ok(0) => {
                if buffer.is_empty() {
                    return Ok(buffer);
                }
                return Err(RequestParseError {
                    error_code: "malformed_http_request",
                    message: "Incomplete HTTP request.",
                    status: 400,
                });
            }
            Ok(count) => count,
            Err(error) if error.kind() == ErrorKind::Interrupted => continue,
            Err(error) if matches!(error.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => {
                return timeout_request_head_outcome(&buffer);
            }
            Err(error) if error.kind() == ErrorKind::ConnectionReset => return Ok(Vec::new()),
            Err(_) => {
                return Err(RequestParseError {
                    error_code: "malformed_http_request",
                    message: "Could not read HTTP request.",
                    status: 400,
                });
            }
        };
        let search_start = buffer.len().saturating_sub(3);
        buffer.extend_from_slice(&chunk[..read_count]);
        if let Some(end_offset) = find_header_terminator(&buffer[search_start..]) {
            buffer.truncate(search_start + end_offset);
            return Ok(buffer);
        }
    }
}

/// Maps a cumulative header-read timeout to clean close when idle or `408 Request Timeout` on partial headers.
fn timeout_request_head_outcome(buffer: &[u8]) -> Result<Vec<u8>, RequestParseError> {
    if buffer.is_empty() {
        Ok(Vec::new())
    } else {
        Err(RequestParseError {
            error_code: "request_timeout",
            message: "HTTP request header read timed out.",
            status: 408,
        })
    }
}

/// Parses raw HTTP/1.1 request head bytes (`<request-line>\r\n<headers>`) enforcing strict security checks.
fn parse_http_request_head(
    raw_head: &[u8],
    expected_host: &str,
) -> Result<ParsedHttpRequest, RequestParseError> {
    let head_text = std::str::from_utf8(raw_head).map_err(|_| RequestParseError {
        error_code: "malformed_http_request",
        message: "HTTP request headers must be valid UTF-8.",
        status: 400,
    })?;
    let mut lines = head_text.split("\r\n");
    let request_line = lines.next().ok_or(RequestParseError {
        error_code: "malformed_http_request",
        message: "Missing HTTP request line.",
        status: 400,
    })?;
    let (method, raw_target) = parse_request_line(request_line)?;

    let mut host_header: Option<&str> = None;
    let mut allow_cors_origin: Option<&'static str> = None;
    let mut seen_origin = false;
    let mut range_header: Option<String> = None;
    let mut duplicate_range = false;
    let mut if_range_value: Option<String> = None;
    let mut if_range_invalid = false;
    let mut if_none_match_combined: Option<String> = None;
    let mut if_none_match_count: usize = 0;
    let mut if_none_match_invalid = false;
    let mut header_count: usize = 0;

    for line in lines {
        if line.is_empty() {
            continue;
        }
        header_count += 1;
        if header_count > MAX_REQUEST_HEADERS {
            return Err(RequestParseError {
                error_code: "request_headers_too_large",
                message: "Too many HTTP request headers.",
                status: 431,
            });
        }
        if line.contains('\n') || line.contains('\r') {
            return Err(RequestParseError {
                error_code: "malformed_http_request",
                message: "Invalid line break in HTTP header.",
                status: 400,
            });
        }
        let Some((raw_name, raw_value)) = line.split_once(':') else {
            return Err(RequestParseError {
                error_code: "malformed_http_request",
                message: "Malformed HTTP header line.",
                status: 400,
            });
        };
        let name = raw_name.trim();
        if name.is_empty() || !is_valid_http_field_value(raw_value.as_bytes()) {
            return Err(RequestParseError {
                error_code: "malformed_http_request",
                message: "Invalid HTTP header field.",
                status: 400,
            });
        }
        let value = trim_http_ows(raw_value);
        if name.eq_ignore_ascii_case("host") {
            if host_header.is_some() {
                return Err(RequestParseError {
                    error_code: "duplicate_host_header",
                    message: "Duplicate Host header.",
                    status: 400,
                });
            }
            host_header = Some(value);
        } else if name.eq_ignore_ascii_case("origin") {
            let Some(allowed_origin) = allowed_webview_origin(value) else {
                return Err(RequestParseError {
                    error_code: "origin_denied",
                    message: "Origin denied.",
                    status: 403,
                });
            };
            if seen_origin {
                return Err(RequestParseError {
                    error_code: "origin_denied",
                    message: "Origin denied.",
                    status: 403,
                });
            }
            seen_origin = true;
            allow_cors_origin = Some(allowed_origin);
        } else if name.eq_ignore_ascii_case("transfer-encoding") {
            return Err(RequestParseError {
                error_code: "unexpected_request_body",
                message: "Request body is not allowed.",
                status: 400,
            });
        } else if name.eq_ignore_ascii_case("content-length") {
            if value != "0" {
                return Err(RequestParseError {
                    error_code: "unexpected_request_body",
                    message: "Non-empty request body is not allowed.",
                    status: 400,
                });
            }
        } else if name.eq_ignore_ascii_case("range") {
            if range_header.is_some() || duplicate_range || value.len() > MAX_RANGE_HEADER_BYTES {
                duplicate_range = true;
                range_header = None;
            } else if !value.is_empty() {
                range_header = Some(value.to_owned());
            }
        } else if name.eq_ignore_ascii_case("if-range") {
            if if_range_value.is_some()
                || if_range_invalid
                || value.is_empty()
                || value.len() > MAX_IF_RANGE_HEADER_BYTES
            {
                if_range_invalid = true;
                if_range_value = None;
            } else {
                if_range_value = Some(value.to_owned());
            }
        } else if name.eq_ignore_ascii_case("if-none-match") {
            append_if_none_match_header(
                value,
                &mut if_none_match_count,
                &mut if_none_match_combined,
                &mut if_none_match_invalid,
            );
        }
    }

    match host_header {
        Some(host) if host.eq_ignore_ascii_case(expected_host) => {}
        _ => {
            return Err(RequestParseError {
                error_code: "host_denied",
                message: "Invalid Host header.",
                status: 403,
            });
        }
    }

    Ok(ParsedHttpRequest {
        allow_cors_origin,
        if_none_match: if if_none_match_invalid {
            None
        } else {
            if_none_match_combined
        },
        if_range_invalid,
        if_range_value,
        method,
        range: range_header,
        raw_target,
    })
}

/// Parses an HTTP/1.x request line into `(ParsedMethod, request_target)`.
fn parse_request_line(request_line: &str) -> Result<(ParsedMethod, String), RequestParseError> {
    if request_line.contains('\n') || request_line.contains('\r') {
        return Err(RequestParseError {
            error_code: "malformed_http_request",
            message: "Invalid HTTP request line.",
            status: 400,
        });
    }
    let mut parts = request_line.split(' ');
    let Some(raw_method) = parts.next().filter(|segment| !segment.is_empty()) else {
        return Err(RequestParseError {
            error_code: "malformed_http_request",
            message: "Missing HTTP method.",
            status: 400,
        });
    };
    let Some(raw_target) = parts.next().filter(|segment| segment.starts_with('/')) else {
        return Err(RequestParseError {
            error_code: "malformed_http_request",
            message: "Request target must be an origin-form path.",
            status: 400,
        });
    };
    let Some(version) = parts.next() else {
        return Err(RequestParseError {
            error_code: "malformed_http_request",
            message: "Missing HTTP version.",
            status: 400,
        });
    };
    if parts.next().is_some() || (version != "HTTP/1.1" && version != "HTTP/1.0") {
        return Err(RequestParseError {
            error_code: "malformed_http_request",
            message: "Unsupported HTTP version.",
            status: 400,
        });
    }
    let method = match raw_method {
        "GET" => ParsedMethod::Get,
        "HEAD" => ParsedMethod::Head,
        _ => ParsedMethod::Other,
    };
    Ok((method, raw_target.to_owned()))
}

/// Combines bounded `If-None-Match` header field lines per RFC 9110 Section 5.3.
fn append_if_none_match_header(
    value: &str,
    count: &mut usize,
    combined: &mut Option<String>,
    invalid: &mut bool,
) {
    if *invalid {
        return;
    }
    *count += 1;
    if *count > MAX_IF_NONE_MATCH_HEADER_VALUES {
        *invalid = true;
        *combined = None;
        return;
    }
    if value.is_empty() {
        return;
    }
    if let Some(buffer) = combined.as_mut() {
        let next_len = buffer.len().saturating_add(2).saturating_add(value.len());
        if next_len > MAX_IF_NONE_MATCH_BYTES {
            *invalid = true;
            *combined = None;
            return;
        }
        buffer.push_str(", ");
        buffer.push_str(value);
    } else {
        if value.len() > MAX_IF_NONE_MATCH_BYTES {
            *invalid = true;
            return;
        }
        *combined = Some(value.to_owned());
    }
}

/// Parses `/media/<session_token>/(system-file/<grant_token>|vault/<relative_path>)` with
/// constant-time session token verification and strict traversal rejection.
fn parse_media_stream_route(
    raw_target: &str,
    expected_session_token: &str,
) -> Result<MediaStreamRoute, (u16, &'static str, &'static str)> {
    if raw_target.contains('#') {
        return Err((400, "invalid_media_route", "URI fragment is not allowed."));
    }
    let path_without_query = raw_target.split('?').next().unwrap_or(raw_target);
    let Some(after_media) = path_without_query.strip_prefix("/media/") else {
        return Err((404, "media_route_not_found", "Not found."));
    };
    let Some((provided_session, remainder)) = after_media.split_once('/') else {
        return Err((404, "media_route_not_found", "Not found."));
    };
    if !constant_time_eq_bytes(
        provided_session.as_bytes(),
        expected_session_token.as_bytes(),
    ) {
        return Err((404, "media_route_not_found", "Not found."));
    }
    let Some((domain, tail)) = remainder.split_once('/') else {
        return Err((404, "media_route_not_found", "Not found."));
    };
    match domain {
        "system-file" => {
            if !is_valid_grant_token(tail) {
                return Err((
                    400,
                    "system_fs_invalid_path",
                    "System file grant token is invalid.",
                ));
            }
            Ok(MediaStreamRoute::SystemFile {
                token: tail.to_owned(),
            })
        }
        "vault" => {
            let relative_path = percent_decode_utf8(tail).map_err(|error| match error {
                PercentDecodeError::MalformedEscape => (
                    400,
                    "invalid_relative_vault_path",
                    "Malformed percent-encoding in URI.",
                ),
                PercentDecodeError::NullByte => (
                    400,
                    "invalid_relative_vault_path",
                    "Null byte rejected in URI.",
                ),
                PercentDecodeError::InvalidUtf8 => (
                    400,
                    "invalid_relative_vault_path",
                    "URI path must be valid UTF-8.",
                ),
            })?;
            if relative_path.is_empty() || has_unsafe_relative_path_pattern(&relative_path) {
                return Err((
                    400,
                    "invalid_relative_vault_path",
                    "Vault file path is invalid.",
                ));
            }
            Ok(MediaStreamRoute::VaultFile { relative_path })
        }
        _ => Err((404, "media_route_not_found", "Not found.")),
    }
}

/// Returns the validated Tauri `WebView` origin permitted on loopback media requests, matching
/// `protocol.rs`'s `/vault/*` origin allowlist (`tauri://localhost`, `http://tauri.localhost`,
/// `https://tauri.localhost`).
fn allowed_webview_origin(raw_origin: &str) -> Option<&'static str> {
    match raw_origin.trim() {
        "tauri://localhost" => Some("tauri://localhost"),
        "http://tauri.localhost" => Some("http://tauri.localhost"),
        "https://tauri.localhost" => Some("https://tauri.localhost"),
        _ => None,
    }
}

/// Finds the offset of `\r\n\r\n` inside `bytes`.
fn find_header_terminator(bytes: &[u8]) -> Option<usize> {
    bytes.windows(4).position(|window| window == b"\r\n\r\n")
}

/// Returns true for expected client disconnect errors emitted when `WebKitGTK` seeks or closes a stream.
fn is_expected_client_disconnect(error: &io::Error) -> bool {
    matches!(
        error.kind(),
        ErrorKind::BrokenPipe | ErrorKind::ConnectionReset | ErrorKind::ConnectionAborted
    )
}

/// Writes an HTTP `200 OK` or `206 Partial Content` media response header block.
fn write_media_headers(stream: &mut TcpStream, spec: &StreamHeaderSpec<'_>) -> io::Result<()> {
    let mut response = String::with_capacity(384);
    let _ = write!(
        response,
        "HTTP/1.1 {} {}\r\nContent-Type: {}\r\nAccept-Ranges: bytes\r\nContent-Length: {}\r\nCache-Control: no-store\r\nETag: {}\r\nX-Content-Type-Options: nosniff\r\nContent-Security-Policy: {}\r\nVary: Origin\r\nConnection: close\r\n",
        spec.status_code,
        spec.status_reason,
        spec.content_type,
        spec.content_length,
        spec.etag,
        ACTIVE_DOCUMENT_SANDBOX_CSP,
    );
    if let Some(content_range) = spec.content_range.as_deref() {
        let _ = write!(response, "Content-Range: {content_range}\r\n");
    }
    if let Some(last_modified) = spec.last_modified {
        let _ = write!(response, "Last-Modified: {last_modified}\r\n");
    }
    if let Some(origin) = spec.allow_cors_origin {
        let _ = write!(response, "Access-Control-Allow-Origin: {origin}\r\n");
    }
    response.push_str("\r\n");
    stream.write_all(response.as_bytes())
}

/// Writes an HTTP `304 Not Modified` response with validator and hardening headers.
fn write_not_modified_response(
    stream: &mut TcpStream,
    etag: &str,
    last_modified: Option<&str>,
    allow_cors_origin: Option<&'static str>,
) -> io::Result<()> {
    let mut response = String::with_capacity(256);
    let _ = write!(
        response,
        "HTTP/1.1 304 Not Modified\r\nCache-Control: no-store\r\nETag: {etag}\r\nX-Content-Type-Options: nosniff\r\nVary: Origin\r\nConnection: close\r\n",
    );
    if let Some(date) = last_modified {
        let _ = write!(response, "Last-Modified: {date}\r\n");
    }
    if let Some(origin) = allow_cors_origin {
        let _ = write!(response, "Access-Control-Allow-Origin: {origin}\r\n");
    }
    response.push_str("\r\n");
    stream.write_all(response.as_bytes())
}

/// Writes a small plain-text HTTP error or status response.
fn write_simple_response(
    stream: &mut TcpStream,
    status_code: u16,
    reason: &'static str,
    allow_cors_origin: Option<&'static str>,
    extra_header: Option<(&'static str, &str)>,
    body: &[u8],
    is_head: bool,
) -> io::Result<()> {
    let mut response = String::with_capacity(256);
    let _ = write!(
        response,
        "HTTP/1.1 {status_code} {reason}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nContent-Security-Policy: {ACTIVE_DOCUMENT_SANDBOX_CSP}\r\nVary: Origin\r\nConnection: close\r\n",
        body.len(),
    );
    if let Some((header_name, header_value)) = extra_header {
        let _ = write!(response, "{header_name}: {header_value}\r\n");
    }
    if let Some(origin) = allow_cors_origin {
        let _ = write!(response, "Access-Control-Allow-Origin: {origin}\r\n");
    }
    response.push_str("\r\n");
    stream.write_all(response.as_bytes())?;
    if !is_head && !body.is_empty() {
        stream.write_all(body)?;
    }
    stream.flush()
}

/// Maps HTTP status codes produced by the media streamer to canonical RFC 9110 reason phrases.
const fn reason_phrase(status: u16) -> &'static str {
    match status {
        400 => "Bad Request",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        408 => "Request Timeout",
        409 => "Conflict",
        413 => "Payload Too Large",
        416 => "Range Not Satisfiable",
        422 => "Unprocessable Content",
        431 => "Request Header Fields Too Large",
        502 => "Bad Gateway",
        503 => "Service Unavailable",
        504 => "Gateway Timeout",
        _ => "Internal Server Error",
    }
}

/// Records a sanitized diagnostic log entry for non-`2xx`/`304` media stream outcomes without
/// ever logging paths, grant tokens, or the per-process session secret.
fn log_stream_failure(
    resolver: &dyn MediaStreamResolver,
    route_kind: &'static str,
    method: &'static str,
    status: u16,
    error_code: &str,
) {
    let level = match status {
        500..=599 => LogLevel::Error,
        400 | 403 | 405 | 408 | 413 | 431 => LogLevel::Warn,
        _ => LogLevel::Debug,
    };
    resolver.log_transport_event(level, "media_stream.request_failed", &|fields| {
        fields.insert("error_code".to_owned(), error_code.to_owned());
        fields.insert("method".to_owned(), method.to_owned());
        fields.insert("route_kind".to_owned(), route_kind.to_owned());
        fields.insert("status".to_owned(), status.to_string());
    });
}

/// Logs unexpected (non-client-disconnect) loopback socket write or flush failures.
fn log_stream_write_error(
    resolver: &dyn MediaStreamResolver,
    route_kind: &'static str,
    error: &io::Error,
    remaining_bytes: u64,
) {
    let error_kind = error.kind();
    resolver.log_transport_event(LogLevel::Warn, "media_stream.write_failed", &|fields| {
        fields.insert("io_error_kind".to_owned(), format!("{error_kind:?}"));
        fields.insert("remaining_bytes".to_owned(), remaining_bytes.to_string());
        fields.insert("route_kind".to_owned(), route_kind.to_owned());
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allowed_stream_media_mime_accepts_only_video_and_audio() {
        assert!(is_allowed_stream_media_mime("video/x-matroska"));
        assert!(is_allowed_stream_media_mime("video/x-ms-wmv"));
        assert!(is_allowed_stream_media_mime("video/x-msvideo"));
        assert!(is_allowed_stream_media_mime("video/mpeg"));
        assert!(is_allowed_stream_media_mime("video/3gpp"));
        assert!(is_allowed_stream_media_mime("application/vnd.rn-realmedia"));
        assert!(is_allowed_stream_media_mime("video/mp4; codecs=avc1"));
        assert!(is_allowed_stream_media_mime("audio/mpeg"));
        assert!(!is_allowed_stream_media_mime("image/png"));
        assert!(!is_allowed_stream_media_mime("text/html"));
        assert!(!is_allowed_stream_media_mime("text/javascript"));
        assert!(!is_allowed_stream_media_mime("application/pdf"));
        assert!(!is_allowed_stream_media_mime("application/octet-stream"));
    }

    #[test]
    fn parse_media_stream_route_enforces_session_secret_and_rejects_traversal() {
        let session = "S".repeat(MEDIA_STREAM_SESSION_TOKEN_LEN);
        let grant = "G".repeat(44);
        assert_eq!(
            parse_media_stream_route(&format!("/media/{session}/system-file/{grant}"), &session),
            Ok(MediaStreamRoute::SystemFile {
                token: grant.clone()
            })
        );
        assert_eq!(
            parse_media_stream_route(
                &format!("/media/{session}/vault/clips/a%20b.mkv?v=3"),
                &session
            ),
            Ok(MediaStreamRoute::VaultFile {
                relative_path: "clips/a b.mkv".to_owned()
            })
        );
        assert_eq!(
            parse_media_stream_route(
                &format!(
                    "/media/{}/system-file/{grant}",
                    "X".repeat(MEDIA_STREAM_SESSION_TOKEN_LEN)
                ),
                &session
            )
            .expect_err("wrong session must fail")
            .0,
            404
        );
        assert_eq!(
            parse_media_stream_route(&format!("/media/{session}/vault/../secret.nom"), &session)
                .expect_err("traversal must fail")
                .0,
            400
        );
        assert_eq!(
            parse_media_stream_route(&format!("/media/{session}/system-file/short"), &session)
                .expect_err("invalid grant token must fail")
                .0,
            400
        );
    }

    #[test]
    fn parse_http_request_head_enforces_host_origin_smuggling_and_header_bounds() {
        let ok = parse_http_request_head(
            b"GET /media/x HTTP/1.1\r\nHost: 127.0.0.1:43210\r\nOrigin: tauri://localhost\r\nRange: bytes=0-9\r\n",
            "127.0.0.1:43210",
        )
        .expect("valid request head");
        assert_eq!(ok.method, ParsedMethod::Get);
        assert_eq!(ok.allow_cors_origin, Some("tauri://localhost"));
        assert_eq!(ok.range.as_deref(), Some("bytes=0-9"));

        for origin in [
            "tauri://localhost",
            "http://tauri.localhost",
            "https://tauri.localhost",
        ] {
            let raw =
                format!("GET /media/x HTTP/1.1\r\nHost: 127.0.0.1:43210\r\nOrigin: {origin}\r\n");
            let parsed =
                parse_http_request_head(raw.as_bytes(), "127.0.0.1:43210").expect("allowed origin");
            assert_eq!(parsed.allow_cors_origin, Some(origin));
        }

        assert_eq!(
            parse_http_request_head(
                b"GET /media/x HTTP/1.1\r\nHost: evil.example\r\n",
                "127.0.0.1:43210"
            )
            .err()
            .expect("bad host")
            .status,
            403
        );
        assert_eq!(
            parse_http_request_head(
                b"GET /media/x HTTP/1.1\r\nHost: 127.0.0.1:43210\r\nOrigin: https://evil.example\r\n",
                "127.0.0.1:43210"
            )
            .err()
            .expect("bad origin")
            .status,
            403
        );
        assert_eq!(
            parse_http_request_head(
                b"GET /media/x HTTP/1.1\r\nHost: 127.0.0.1:43210\r\nTransfer-Encoding: chunked\r\n",
                "127.0.0.1:43210"
            )
            .err()
            .expect("transfer encoding")
            .status,
            400
        );
        assert_eq!(
            parse_http_request_head(
                b"GET /media/x HTTP/1.1\r\nHost: 127.0.0.1:43210\r\nContent-Length: 5\r\n",
                "127.0.0.1:43210"
            )
            .err()
            .expect("nonzero content-length")
            .status,
            400
        );
    }

    #[test]
    fn stream_file_range_logs_truncated_eof_without_leaking_paths() {
        use std::fs::{self, OpenOptions};
        use std::sync::Mutex;
        use std::time::UNIX_EPOCH;

        type RecordedStreamEvent = (LogLevel, &'static str, BTreeMap<String, String>);

        struct RecordingResolver {
            events: Mutex<Vec<RecordedStreamEvent>>,
        }

        impl MediaStreamResolver for RecordingResolver {
            fn log_transport_event(
                &self,
                level: LogLevel,
                event: &'static str,
                build_fields: &dyn Fn(&mut BTreeMap<String, String>),
            ) {
                let mut fields = BTreeMap::new();
                build_fields(&mut fields);
                self.events
                    .lock()
                    .expect("events lock")
                    .push((level, event, fields));
            }

            fn open_system_file(&self, _token: &str) -> Result<OpenedStreamMedia, IpcError> {
                Err(IpcError::SystemFsNotFound)
            }

            fn open_vault_file(&self, _relative_path: &str) -> Result<OpenedStreamMedia, IpcError> {
                Err(IpcError::Core(stratomicon_core::CoreError::FileNotFound))
            }

            fn register_log_secret(&self, _secret: &str) {}

            fn should_log_transport(&self, _level: LogLevel) -> bool {
                true
            }
        }

        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let file_path = std::env::temp_dir().join(format!(
            "stratomicon-linux-stream-trunc-{}-{nanos}.mp4",
            std::process::id()
        ));
        fs::write(&file_path, vec![0x55_u8; 4096]).expect("write fixture");
        let mut reader = File::open(&file_path).expect("open reader");
        let writer = OpenOptions::new()
            .write(true)
            .open(&file_path)
            .expect("open writer");
        writer.set_len(512).expect("truncate file");
        drop(writer);

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let addr = listener.local_addr().expect("local addr");
        let drain_thread = thread::spawn(move || {
            if let Ok((mut client, _)) = listener.accept() {
                let mut sink = Vec::new();
                let _ = client.read_to_end(&mut sink);
            }
        });
        let mut socket = TcpStream::connect(addr).expect("connect loopback");
        let shutdown = AtomicBool::new(false);
        let resolver = RecordingResolver {
            events: Mutex::new(Vec::new()),
        };

        stream_file_range(
            &mut socket,
            &mut reader,
            4096,
            &shutdown,
            &resolver,
            "vault_file",
        );
        drop(socket);
        let _ = drain_thread.join();
        let _ = fs::remove_file(&file_path);

        let recorded = resolver.events.lock().expect("recorded events");
        assert!(
            recorded.iter().any(|(level, event, fields)| {
                *level == LogLevel::Warn
                    && *event == "media_stream.truncated_eof"
                    && fields.get("route_kind").map(String::as_str) == Some("vault_file")
                    && fields.get("remaining_bytes").map(String::as_str) == Some("3584")
            }),
            "expected media_stream.truncated_eof warning: {:?}",
            *recorded
        );
    }

    #[test]
    fn read_bounded_request_head_enforces_cumulative_slowloris_deadline() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let addr = listener.local_addr().expect("local addr");
        let slow_client = thread::spawn(move || {
            if let Ok(mut client) = TcpStream::connect(addr) {
                for byte in b"GET /media/slow HTTP/1.1\r\nHost: 127.0.0.1:1\r\n" {
                    if client.write_all(&[*byte]).is_err() {
                        break;
                    }
                    thread::sleep(Duration::from_millis(35));
                }
            }
        });

        let (mut server_stream, _) = listener.accept().expect("accept slowloris client");
        let started = Instant::now();
        let outcome =
            read_bounded_request_head_with_timeout(&mut server_stream, Duration::from_millis(120));
        let elapsed = started.elapsed();
        drop(server_stream);
        let _ = slow_client.join();

        let error = outcome.expect_err("trickling Slowloris client must hit cumulative timeout");
        assert_eq!(error.status, 408);
        assert_eq!(error.error_code, "request_timeout");
        assert!(
            elapsed < Duration::from_secs(1),
            "cumulative deadline must bound trickle reads tightly; elapsed={elapsed:?}"
        );
    }

    #[test]
    fn handle_connection_emits_media_stream_request_trace_when_trace_logging_is_enabled() {
        use std::sync::Mutex;

        type RecordedEvent = (LogLevel, &'static str, BTreeMap<String, String>);

        struct TraceResolver {
            events: Mutex<Vec<RecordedEvent>>,
        }

        impl MediaStreamResolver for TraceResolver {
            fn log_transport_event(
                &self,
                level: LogLevel,
                event: &'static str,
                build_fields: &dyn Fn(&mut BTreeMap<String, String>),
            ) {
                let mut fields = BTreeMap::new();
                build_fields(&mut fields);
                self.events
                    .lock()
                    .expect("events lock")
                    .push((level, event, fields));
            }

            fn open_system_file(&self, _token: &str) -> Result<OpenedStreamMedia, IpcError> {
                Err(IpcError::SystemFsNotFound)
            }

            fn open_vault_file(&self, _relative_path: &str) -> Result<OpenedStreamMedia, IpcError> {
                Err(IpcError::Core(stratomicon_core::CoreError::FileNotFound))
            }

            fn register_log_secret(&self, _secret: &str) {}

            fn should_log_transport(&self, level: LogLevel) -> bool {
                level == LogLevel::Trace || level == LogLevel::Debug || level == LogLevel::Warn
            }
        }

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let addr = listener.local_addr().expect("local addr");
        let expected_host = format!("127.0.0.1:{}", addr.port());
        let session = "S".repeat(MEDIA_STREAM_SESSION_TOKEN_LEN);
        let request_bytes = format!(
            "GET /media/{session}/vault/missing.mp4 HTTP/1.1\r\nHost: {expected_host}\r\nOrigin: https://tauri.localhost\r\n\r\n"
        );
        let client_thread = thread::spawn(move || {
            let mut client = TcpStream::connect(addr).expect("connect");
            client
                .write_all(request_bytes.as_bytes())
                .expect("write request");
            let mut response = Vec::new();
            let _ = client.read_to_end(&mut response);
            response
        });

        let (server_stream, _) = listener.accept().expect("accept");
        let resolver = Arc::new(TraceResolver {
            events: Mutex::new(Vec::new()),
        });
        let context = MediaStreamContext {
            active_connections: Arc::new(AtomicUsize::new(1)),
            expected_host,
            resolver: Arc::clone(&resolver) as Arc<dyn MediaStreamResolver>,
            session_token: session,
            shutdown: Arc::new(AtomicBool::new(false)),
        };
        handle_connection(server_stream, &context);
        let raw_response = client_thread.join().expect("join client");
        assert!(
            String::from_utf8_lossy(&raw_response).starts_with("HTTP/1.1 404 Not Found"),
            "expected 404 response"
        );

        let recorded = resolver.events.lock().expect("recorded");
        assert!(
            recorded.iter().any(|(level, event, fields)| {
                *level == LogLevel::Trace
                    && *event == "media_stream.request"
                    && fields.get("route_kind").map(String::as_str) == Some("vault_file")
                    && fields.get("method").map(String::as_str) == Some("GET")
                    && fields.get("status").map(String::as_str) == Some("404")
                    && fields.contains_key("duration_ms")
                    && fields.contains_key("duration_us")
                    && fields.contains_key("bytes")
            }),
            "expected media_stream.request trace telemetry event: {:?}",
            *recorded
        );
    }
}
