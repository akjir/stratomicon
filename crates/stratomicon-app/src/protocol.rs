// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Safe URI parsing and response building for the `stratomicon-plugin://` custom protocol.
//!
//! Supported routes:
//! - `/plugins/<plugin_id>/<asset_path>` -> read-only plugin UI JS/CSS assets contained in plugin root
//! - `/sandbox` -> immutable static HTML loader for isolated external UI plugin iframes
//! - `/system-file/<grant_token>` -> read-only host-brokered single-file system grants
//! - `/thumb/system/<grant_token>` -> read-only host-brokered desktop system file thumbnails
//! - `/thumb/vault/<bucket>/<relative_vault_path>` -> sanitized PNG thumbnails for vault files
//! - `/vault/<relative_vault_path>` -> read-only vault files (for example `.pdf`) contained in vault root

use std::borrow::Cow;
use std::io::{Read, Seek, SeekFrom};
#[cfg(target_os = "android")]
use std::sync::{Arc, Condvar, Mutex, OnceLock};
#[cfg(not(target_os = "android"))]
use std::sync::{Arc, OnceLock};
use std::time::SystemTime;

use stratomicon_core::{
    if_none_match_matches, parse_single_byte_range, ByteRangeResult, CoreError, LogLevel,
    LogSubsystem, PerfTraceSpan, ThumbnailArtifact, MAX_HTTP_RANGE_CHUNK_BYTES,
    MAX_VAULT_BINARY_BYTES,
};
use stratomicon_library::http::{self, ACTIVE_DOCUMENT_SANDBOX_CSP};
use stratomicon_library::{
    encode_base64, has_unsafe_relative_path_pattern, is_valid_http_field_value, is_valid_plugin_id,
    is_valid_strong_etag, percent_decode_utf8, sha256_bytes, trim_http_ows, PercentDecodeError,
};
use stratomicon_protocol::{ConditionalBinaryResponse, ConditionalThumbnailResponse};
use tauri::http::header::{IF_NONE_MATCH, IF_RANGE, ORIGIN, RANGE};
use tauri::http::{HeaderMap, Method as HttpMethod, Response as HttpResponse};
#[cfg(not(target_os = "android"))]
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

use crate::error::IpcError;
use crate::http_conditional::{
    format_http_imf_fixdate, format_weak_etag_from_metadata, matches_http_date_if_range,
    RawIfRangeHeader,
};
use crate::ipc::AppState;
use crate::system_fs::is_valid_grant_token;
#[cfg(not(target_os = "android"))]
use crate::thumbnails_system::SystemThumbnailProtocolResponse;

/// Custom protocol scheme registered by the Tauri v2 shell for plugin assets and vault previews.
pub const PLUGIN_PROTOCOL_SCHEME: &str = "stratomicon-plugin";

/// Maximum concurrent non-`/sandbox`, non-`OPTIONS` `stratomicon-plugin://` media/file tasks so
/// gallery loads cannot starve Tauri IPC handlers on the bounded desktop blocking pool.
pub(crate) const MAX_CONCURRENT_PROTOCOL_MEDIA_REQUESTS: usize = 8;

/// Maximum estimated in-flight response byte budget (`64 MiB`) across concurrent
/// `stratomicon-plugin://` media/file requests so burst gallery loads stay memory-bounded.
pub(crate) const MAX_PROTOCOL_INFLIGHT_BYTES: usize = 64 * 1024 * 1024;

/// Allowed request headers exposed for `stratomicon-plugin://` CORS preflight checks.
const CORS_ALLOW_HEADERS: &str = "Range, If-None-Match, If-Range";

/// Allowed HTTP methods exposed for `stratomicon-plugin://` CORS preflight checks.
const CORS_ALLOW_METHODS: &str = "GET, HEAD, OPTIONS";

/// Response headers exposed across `stratomicon-plugin://` CORS boundaries.
const CORS_EXPOSE_HEADERS: &str = "ETag, Accept-Ranges, Content-Range, Content-Length";

/// Response headers exposed on `/thumb/*` custom-protocol responses (metadata and strict error codes).
const CORS_THUMBNAIL_EXPOSE_HEADERS: &str = "ETag, Accept-Ranges, Content-Range, Content-Length, X-Stratomicon-Error-Code, X-Stratomicon-Thumbnail-Animated, X-Stratomicon-Thumbnail-Width, X-Stratomicon-Thumbnail-Height, X-Stratomicon-Thumbnail-Source-Width, X-Stratomicon-Thumbnail-Source-Height, X-Stratomicon-Thumbnail-Provider, X-Stratomicon-Thumbnail-Cache-Hit";

/// Maximum combined UTF-8 bytes accepted across all `If-None-Match` header lines.
const MAX_IF_NONE_MATCH_BYTES: usize = 8 * 1024;

/// Maximum number of `If-None-Match` header lines evaluated on one custom-protocol request.
const MAX_IF_NONE_MATCH_HEADER_VALUES: usize = 16;

/// Maximum UTF-8 byte length accepted for a single HTTP `If-Range` header value.
const MAX_IF_RANGE_HEADER_BYTES: usize = 1024;

/// Maximum UTF-8 byte length accepted for a single HTTP `Range` header value.
const MAX_RANGE_HEADER_BYTES: usize = 1024;

/// Accounting quantum (`64 KiB`) used to represent the `stratomicon-plugin://` in-flight byte budget.
const PROTOCOL_BUDGET_QUANTUM_BYTES: usize = 64 * 1024;

/// Estimated in-flight byte reservation (`32 MiB`) for full non-ranged `/vault/*` or `/system-file/*` `GET`s.
const PROTOCOL_FULL_MEDIA_BUDGET_BYTES: usize = 32 * 1024 * 1024;

/// Estimated in-flight byte reservation (`2 MiB`) for ranged reads, `/plugins/*`, and `/thumb/vault/*`.
const PROTOCOL_RANGE_AND_THUMB_BUDGET_BYTES: usize = 2 * 1024 * 1024;

/// Estimated in-flight byte reservation (`16 MiB`) for `/thumb/system/*` (which may preserve animated sources).
const PROTOCOL_SYSTEM_THUMB_BUDGET_BYTES: usize = 16 * 1024 * 1024;

/// Allowed HTTP methods exposed in `Allow` headers on `/sandbox` `405` responses.
const SANDBOX_HOST_ALLOW_METHODS: &str = "GET, HEAD";

/// Lazily initialized immutable `/sandbox` HTML body, `Content-Length`, and hash-pinned CSP header.
static SANDBOX_HOST_PAYLOAD: OnceLock<SandboxHostPayload> = OnceLock::new();

/// Static inline bootstrap loader script served inside `/sandbox`, pinned by its exact SHA-256 CSP
/// digest. Intentionally preserves `#nonce=` in `window.location.hash` for `runSandboxBootstrap`.
const SANDBOX_HOST_SCRIPT: &str = r##"(() => {
"use strict";
const suppressContextMenu = (event) => {
    if (event && !event.defaultPrevented) event.preventDefault();
};
window.addEventListener("contextmenu", suppressContextMenu);
const PROTOCOL = "plugin-bridge/1";
const rawHash = String(window.location.hash || "");
if (!rawHash.startsWith("#nonce=")) return;
const nonce = rawHash.slice(7);
if (!/^[0-9a-f]{32,64}$/.test(nonce) || !window.parent || window.parent === window) return;
const onMessage = (event) => {
    if (
        event.source !== window.parent ||
        !event.data ||
        event.data.protocol !== PROTOCOL ||
        event.data.type !== "host:bootstrap" ||
        event.data.nonce !== nonce ||
        typeof event.data.bootstrapSource !== "string"
    ) return;
    window.removeEventListener("message", onMessage);
    if (typeof event.data.baseStyles === "string" && event.data.baseStyles.length > 0) {
        const styleElement = document.createElement("style");
        styleElement.textContent = event.data.baseStyles;
        document.head.appendChild(styleElement);
    }
    const blobUrl = URL.createObjectURL(
        new Blob([event.data.bootstrapSource], { type: "text/javascript;charset=utf-8" })
    );
    const scriptElement = document.createElement("script");
    const cleanup = () => { try { URL.revokeObjectURL(blobUrl); } catch {} };
    scriptElement.onload = () => {
        window.removeEventListener("contextmenu", suppressContextMenu);
        cleanup();
    };
    scriptElement.onerror = cleanup;
    scriptElement.src = blobUrl;
    document.body.appendChild(scriptElement);
};
window.addEventListener("message", onMessage);
window.parent.postMessage({ nonce, protocol: PROTOCOL, type: "sandbox:loader-ready" }, "*");
})();"##;

/// Decoded protocol route targeting a plugin asset, the static sandbox loader, or a vault file.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum PluginProtocolRoute {
    /// Read-only asset inside a registered plugin directory.
    PluginAsset {
        /// Normalized relative path inside the plugin root.
        asset_path: String,
        /// Registered plugin identifier.
        plugin_id: String,
    },
    /// Immutable static HTML loader document for isolated external UI plugin iframes.
    SandboxHost,
    /// Read-only host-brokered out-of-vault desktop file addressed by an unguessable capability token.
    SystemFile {
        /// Exact 44-character Base62 grant token.
        token: String,
    },
    /// Read-only host-brokered out-of-vault desktop file thumbnail addressed by a capability token.
    SystemThumbnail {
        /// Exact 44-character Base62 grant token.
        token: String,
    },
    /// Read-only file inside the currently open vault.
    VaultFile {
        /// Normalized relative path inside the active vault.
        relative_path: String,
    },
    /// Sanitized PNG thumbnail for a non-`.nom` file inside the currently open vault.
    VaultThumbnail {
        /// Requested discrete thumbnail size bucket (`sm`, `md`, `lg`, `xl`).
        bucket: String,
        /// Normalized relative path inside the active vault.
        relative_path: String,
    },
}

/// Parsed RFC 9110 Section 13.1.5 `If-Range` precondition state for strong-ETag resources.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum IfRangeHeader<'a> {
    /// Request carried no `If-Range` header.
    Absent,
    /// Request carried a duplicate, oversized, malformed, weak-`ETag`, or HTTP-date `If-Range`
    /// header that can never strongly match a strong `ETag` (requiring `Range` to be ignored).
    Invalid,
    /// Request carried one well-formed strong entity-tag (`"..."`) eligible for strong comparison.
    StrongTag(&'a str),
}

/// RAII guard holding one concurrency slot and estimated in-flight byte budget for a
/// `stratomicon-plugin://` request until the response is handed back to the `WebView`.
#[cfg(not(target_os = "android"))]
pub(crate) struct ProtocolMediaPermit {
    _byte_budget: Option<OwnedSemaphorePermit>,
    _concurrency: OwnedSemaphorePermit,
}

/// Bounded concurrency and in-flight byte-budget limiter isolating heavy `stratomicon-plugin://`
/// media/file I/O from Tauri IPC worker threads and capping peak gallery RSS.
#[cfg(not(target_os = "android"))]
pub(crate) struct ProtocolMediaLimiter {
    byte_budget: Arc<Semaphore>,
    concurrency: Arc<Semaphore>,
    max_quanta: u32,
}

#[cfg(not(target_os = "android"))]
impl ProtocolMediaLimiter {
    /// Creates a limiter bounded by [`MAX_CONCURRENT_PROTOCOL_MEDIA_REQUESTS`] and
    /// [`MAX_PROTOCOL_INFLIGHT_BYTES`].
    #[must_use]
    pub(crate) fn new() -> Self {
        Self::with_limits(
            MAX_CONCURRENT_PROTOCOL_MEDIA_REQUESTS,
            MAX_PROTOCOL_INFLIGHT_BYTES,
        )
    }

    /// Creates a limiter with explicit concurrency and byte-budget caps.
    #[must_use]
    pub(crate) fn with_limits(max_concurrent: usize, max_inflight_bytes: usize) -> Self {
        let concurrency_slots = max_concurrent.max(1);
        let quanta = max_inflight_bytes
            .div_ceil(PROTOCOL_BUDGET_QUANTUM_BYTES)
            .max(1);
        let max_quanta = u32::try_from(quanta).unwrap_or(u32::MAX);
        Self {
            byte_budget: Arc::new(Semaphore::new(quanta)),
            concurrency: Arc::new(Semaphore::new(concurrency_slots)),
            max_quanta,
        }
    }

    /// Asynchronously acquires byte-budget and concurrency permits in strict lock order
    /// (`byte_budget` -> `concurrency`) before dispatching to `spawn_blocking`.
    pub(crate) async fn acquire(&self, budget_bytes: usize) -> Option<ProtocolMediaPermit> {
        let requested_quanta = budget_bytes_to_quanta(budget_bytes, self.max_quanta);
        let byte_permit = if requested_quanta > 0 {
            Some(
                Arc::clone(&self.byte_budget)
                    .acquire_many_owned(requested_quanta)
                    .await
                    .ok()?,
            )
        } else {
            None
        };
        let concurrency_permit = Arc::clone(&self.concurrency).acquire_owned().await.ok()?;
        Some(ProtocolMediaPermit {
            _byte_budget: byte_permit,
            _concurrency: concurrency_permit,
        })
    }

    /// Returns the currently available byte-budget quanta (tests).
    #[cfg(test)]
    #[must_use]
    pub(crate) fn available_budget_quanta(&self) -> usize {
        self.byte_budget.available_permits()
    }

    /// Returns the currently available concurrency slots (tests).
    #[cfg(test)]
    #[must_use]
    pub(crate) fn available_concurrency(&self) -> usize {
        self.concurrency.available_permits()
    }
}

/// Internal Android budget counters guarded by [`ProtocolMediaLimiter`].
#[cfg(target_os = "android")]
struct AndroidProtocolLimiterState {
    available_concurrency: usize,
    available_quanta: usize,
}

/// RAII guard releasing Android `stratomicon-plugin://` concurrency and byte-budget reservations.
#[cfg(target_os = "android")]
pub(crate) struct ProtocolMediaPermit {
    limiter: Arc<ProtocolMediaLimiter>,
    quanta: usize,
}

#[cfg(target_os = "android")]
impl Drop for ProtocolMediaPermit {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.limiter.state.lock() {
            guard.available_concurrency = guard.available_concurrency.saturating_add(1);
            guard.available_quanta = guard
                .available_quanta
                .saturating_add(self.quanta)
                .min(self.limiter.max_quanta);
            self.limiter.condvar.notify_all();
        }
    }
}

/// Bounded concurrency and in-flight byte-budget limiter for Android `stratomicon-plugin://` I/O.
#[cfg(target_os = "android")]
pub(crate) struct ProtocolMediaLimiter {
    condvar: Condvar,
    max_quanta: usize,
    state: Mutex<AndroidProtocolLimiterState>,
}

#[cfg(target_os = "android")]
impl ProtocolMediaLimiter {
    /// Creates a limiter bounded by [`MAX_CONCURRENT_PROTOCOL_MEDIA_REQUESTS`] and
    /// [`MAX_PROTOCOL_INFLIGHT_BYTES`].
    #[must_use]
    pub(crate) fn new() -> Self {
        let max_quanta = MAX_PROTOCOL_INFLIGHT_BYTES
            .div_ceil(PROTOCOL_BUDGET_QUANTUM_BYTES)
            .max(1);
        Self {
            condvar: Condvar::new(),
            max_quanta,
            state: Mutex::new(AndroidProtocolLimiterState {
                available_concurrency: MAX_CONCURRENT_PROTOCOL_MEDIA_REQUESTS,
                available_quanta: max_quanta,
            }),
        }
    }

    /// Blocks until both concurrency and byte-budget capacity are available.
    pub(crate) fn acquire_blocking(
        self: &Arc<Self>,
        budget_bytes: usize,
    ) -> Option<ProtocolMediaPermit> {
        let requested_quanta = if budget_bytes == 0 {
            0
        } else {
            budget_bytes
                .div_ceil(PROTOCOL_BUDGET_QUANTUM_BYTES)
                .clamp(1, self.max_quanta)
        };
        let mut guard = self.state.lock().ok()?;
        while guard.available_concurrency == 0 || guard.available_quanta < requested_quanta {
            guard = self.condvar.wait(guard).ok()?;
        }
        guard.available_concurrency -= 1;
        guard.available_quanta -= requested_quanta;
        drop(guard);
        Some(ProtocolMediaPermit {
            limiter: Arc::clone(self),
            quanta: requested_quanta,
        })
    }
}

/// Controls whether executable JavaScript MIME types are downgraded on untrusted protocol routes.
#[derive(Clone, Copy, Eq, PartialEq)]
enum ProtocolMimePolicy {
    /// Preserve executable JavaScript MIME types for verified `/plugins/*` ES modules.
    PluginAsset,
    /// Downgrade executable JavaScript MIME types to `text/plain; charset=utf-8` on untrusted routes.
    UntrustedFile,
}

/// Precomputed immutable response data for the `/sandbox` static loader document.
struct SandboxHostPayload {
    content_length: String,
    csp: String,
    html: Vec<u8>,
}

/// Metadata headers shared across `200 OK` (`GET` and bodyless `HEAD`) thumbnail protocol responses.
struct ThumbnailResponseHeaders<'a> {
    animated: bool,
    cache_control: &'static str,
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

/// Parses and validates a custom-protocol request URI path, rejecting traversal and control bytes.
///
/// # Errors
///
/// Returns `Err(&'static str)` describing why the route is malformed or unsafe.
pub fn parse_protocol_route(raw_uri_path: &str) -> Result<PluginProtocolRoute, &'static str> {
    let path_without_query = raw_uri_path
        .split(['?', '#'])
        .next()
        .unwrap_or(raw_uri_path);
    if path_without_query == "/sandbox" {
        return Ok(PluginProtocolRoute::SandboxHost);
    }
    let trimmed = path_without_query.trim_start_matches('/');
    let Some((prefix, remainder)) = trimmed.split_once('/') else {
        return Err("Missing protocol route prefix.");
    };

    match prefix {
        "plugins" => {
            let Some((raw_plugin_id, raw_asset_path)) = remainder.split_once('/') else {
                return Err("Plugin asset route must specify plugin ID and asset path.");
            };
            let plugin_id = percent_decode_path(raw_plugin_id)?;
            let asset_path = percent_decode_path(raw_asset_path)?;
            if !is_valid_plugin_id(&plugin_id)
                || asset_path.is_empty()
                || has_unsafe_relative_path_pattern(&asset_path)
            {
                return Err("Plugin asset path is invalid.");
            }
            Ok(PluginProtocolRoute::PluginAsset {
                asset_path,
                plugin_id,
            })
        }
        "system-file" => {
            if !is_valid_grant_token(remainder) {
                return Err("System file grant token is invalid.");
            }
            Ok(PluginProtocolRoute::SystemFile {
                token: remainder.to_owned(),
            })
        }
        "thumb" => {
            let Some((domain_prefix, tail)) = remainder.split_once('/') else {
                return Err("Thumbnail route must specify domain and target.");
            };
            match domain_prefix {
                "system" => {
                    if !is_valid_grant_token(tail) {
                        return Err("System thumbnail grant token is invalid.");
                    }
                    Ok(PluginProtocolRoute::SystemThumbnail {
                        token: tail.to_owned(),
                    })
                }
                "vault" => {
                    let Some((raw_bucket, raw_relative)) = tail.split_once('/') else {
                        return Err("Vault thumbnail route must specify bucket and relative path.");
                    };
                    let bucket = percent_decode_path(raw_bucket)?;
                    let relative_path = percent_decode_path(raw_relative)?;
                    if bucket.is_empty()
                        || relative_path.is_empty()
                        || has_unsafe_relative_path_pattern(&relative_path)
                    {
                        return Err("Vault thumbnail path is invalid.");
                    }
                    Ok(PluginProtocolRoute::VaultThumbnail {
                        bucket,
                        relative_path,
                    })
                }
                _ => Err("Unsupported thumbnail route domain."),
            }
        }
        "vault" => {
            let relative_path = percent_decode_path(remainder)?;
            if relative_path.is_empty() || has_unsafe_relative_path_pattern(&relative_path) {
                return Err("Vault file path is invalid.");
            }
            Ok(PluginProtocolRoute::VaultFile { relative_path })
        }
        _ => Err("Unsupported protocol route."),
    }
}

/// Estimates the peak in-flight response byte reservation for one `stratomicon-plugin://` request
/// so [`ProtocolMediaLimiter`] bounds concurrent memory without opening files on the caller thread.
#[must_use]
pub(crate) fn estimate_protocol_request_budget_bytes(
    method: &HttpMethod,
    uri_path: &str,
    headers: &HeaderMap,
) -> usize {
    if *method != HttpMethod::GET {
        return 0;
    }
    match parse_protocol_route(uri_path) {
        Ok(PluginProtocolRoute::VaultFile { .. } | PluginProtocolRoute::SystemFile { .. }) => {
            if extract_single_range_header(headers).is_some() {
                PROTOCOL_RANGE_AND_THUMB_BUDGET_BYTES
            } else {
                PROTOCOL_FULL_MEDIA_BUDGET_BYTES
            }
        }
        Ok(PluginProtocolRoute::SystemThumbnail { .. }) => PROTOCOL_SYSTEM_THUMB_BUDGET_BYTES,
        Ok(
            PluginProtocolRoute::PluginAsset { .. } | PluginProtocolRoute::VaultThumbnail { .. },
        ) => PROTOCOL_RANGE_AND_THUMB_BUDGET_BYTES,
        Ok(PluginProtocolRoute::SandboxHost) | Err(_) => 0,
    }
}

/// Builds a sanitized HTTP response for a `stratomicon-plugin://` request from raw HTTP headers,
/// enforcing validated CORS, `OPTIONS` preflight, `Cache-Control`, `Last-Modified`, multi-line
/// `If-None-Match` (`304 Not Modified`), RFC 9110 Section 13.1.5 `If-Range` strong/HTTP-date
/// comparison, single bounded HTTP byte-range (`206`/`416`), `Trace` latency telemetry, and
/// sanitized failure diagnostics.
#[must_use]
pub(crate) fn build_plugin_protocol_http_response_from_headers(
    state: &AppState,
    method: &HttpMethod,
    uri_path: &str,
    headers: &HeaderMap,
) -> HttpResponse<Vec<u8>> {
    let trace_span = PerfTraceSpan::start_if(state.core().should_log_core(LogLevel::Trace));
    let parsed_route = parse_protocol_route(uri_path);
    let route_kind = route_kind_label(&parsed_route);
    let response =
        build_plugin_protocol_http_response_inner(state, method, parsed_route, route_kind, headers);
    if trace_span.is_active() {
        let status = response.status().as_u16();
        let bytes = response.body().len();
        trace_span.finish_with(|duration_us, duration_ms| {
            let _ = state.core().log_event_lazy(
                LogLevel::Trace,
                LogSubsystem::Transport,
                "protocol.request",
                None,
                |fields| {
                    fields.insert("bytes".to_owned(), bytes.to_string());
                    fields.insert("duration_ms".to_owned(), duration_ms);
                    fields.insert("duration_us".to_owned(), duration_us.to_string());
                    fields.insert("method".to_owned(), method.as_str().to_owned());
                    fields.insert("route_kind".to_owned(), route_kind.to_owned());
                    fields.insert("status".to_owned(), status.to_string());
                },
            );
        });
    }
    response
}

/// Inner dispatcher for `stratomicon-plugin://` requests wrapped by `protocol.request` trace timing.
fn build_plugin_protocol_http_response_inner(
    state: &AppState,
    method: &HttpMethod,
    parsed_route: Result<PluginProtocolRoute, &'static str>,
    route_kind: &'static str,
    headers: &HeaderMap,
) -> HttpResponse<Vec<u8>> {
    if matches!(parsed_route, Ok(PluginProtocolRoute::SandboxHost)) {
        let response = build_sandbox_host_route_response(method);
        let status = response.status().as_u16();
        if status == 405 {
            log_protocol_non_ok_outcome(state, route_kind, method, status, "method_not_allowed");
        }
        return response;
    }
    let raw_origin = extract_single_origin_header(headers);
    let allowed_origin = resolve_allowed_origin_for_route(&parsed_route, raw_origin);

    if *method == HttpMethod::OPTIONS {
        return build_preflight_response_for_origin(allowed_origin);
    }

    if *method != HttpMethod::GET && *method != HttpMethod::HEAD {
        log_protocol_non_ok_outcome(state, route_kind, method, 405, "method_not_allowed");
        return build_method_not_allowed_response(allowed_origin, CORS_ALLOW_METHODS);
    }

    let is_head = *method == HttpMethod::HEAD;
    let route = match parsed_route {
        Ok(parsed) => parsed,
        Err(message) => {
            log_protocol_non_ok_outcome(state, route_kind, method, 400, "invalid_protocol_route");
            return build_error_http_response(
                400,
                if is_head {
                    Vec::new()
                } else {
                    message.as_bytes().to_vec()
                },
                allowed_origin,
            );
        }
    };

    let if_none_match = extract_if_none_match_header(headers);
    let cache_control = if matches!(&route, PluginProtocolRoute::SystemFile { .. }) {
        "no-store"
    } else {
        "no-cache"
    };
    let mime_policy = if matches!(&route, PluginProtocolRoute::PluginAsset { .. }) {
        ProtocolMimePolicy::PluginAsset
    } else {
        ProtocolMimePolicy::UntrustedFile
    };
    let outcome: Result<(ConditionalBinaryResponse, Option<String>), IpcError> = match route {
        PluginProtocolRoute::PluginAsset {
            asset_path,
            plugin_id,
        } => {
            let (if_range, range_header) = match extract_if_range_header(headers) {
                IfRangeHeader::Absent => (None, extract_single_range_header(headers)),
                IfRangeHeader::Invalid => (None, None),
                IfRangeHeader::StrongTag(tag) => {
                    let range = extract_single_range_header(headers);
                    let strong_if_range = range.is_some().then_some(tag);
                    (strong_if_range, range)
                }
            };
            let result = if is_head {
                state.core().head_plugin_asset_conditional_with_if_range(
                    &plugin_id,
                    &asset_path,
                    if_none_match.as_deref(),
                    if_range,
                    range_header,
                )
            } else {
                state.core().read_plugin_asset_conditional_with_if_range(
                    &plugin_id,
                    &asset_path,
                    if_none_match.as_deref(),
                    if_range,
                    range_header,
                )
            };
            result
                .map(|conditional| (conditional, None))
                .map_err(IpcError::from)
        }
        PluginProtocolRoute::SandboxHost => return build_sandbox_host_route_response(method),
        PluginProtocolRoute::SystemFile { token } => {
            let raw_if_range = extract_raw_if_range_header(headers);
            let range_header = extract_single_range_header(headers);
            let grant_result = if is_head {
                state.head_system_file_grant_conditional(
                    &token,
                    if_none_match.as_deref(),
                    &raw_if_range,
                    range_header,
                )
            } else {
                state.read_system_file_grant_conditional(
                    &token,
                    if_none_match.as_deref(),
                    &raw_if_range,
                    range_header,
                )
            };
            grant_result
                .map(|grant_response| (grant_response.response, grant_response.last_modified))
        }
        PluginProtocolRoute::SystemThumbnail { token } => {
            #[cfg(target_os = "android")]
            {
                let _ = token;
                let error = IpcError::SystemFsUnavailable;
                log_protocol_non_ok_outcome(
                    state,
                    route_kind,
                    method,
                    status_code_for_ipc_error(&error),
                    error.code(),
                );
                return build_thumbnail_error_http_response(&error, allowed_origin, is_head, None);
            }
            #[cfg(not(target_os = "android"))]
            {
                let thumb_result = state.read_system_thumbnail_grant_conditional(
                    &token,
                    if_none_match.as_deref(),
                    is_head,
                );
                let response = build_system_thumbnail_protocol_response(
                    thumb_result,
                    allowed_origin,
                    "no-store",
                    is_head,
                );
                log_thumbnail_response_if_non_ok(state, route_kind, method, &response);
                return response;
            }
        }
        PluginProtocolRoute::VaultThumbnail {
            bucket,
            relative_path,
        } => {
            let thumb_result = if is_head {
                state.core().head_vault_thumbnail_conditional(
                    &relative_path,
                    &bucket,
                    if_none_match.as_deref(),
                )
            } else {
                state.core().resolve_vault_thumbnail_conditional(
                    &relative_path,
                    &bucket,
                    if_none_match.as_deref(),
                )
            }
            .map_err(IpcError::from);
            let response = build_thumbnail_protocol_response(
                thumb_result,
                allowed_origin,
                "no-cache",
                is_head,
            );
            log_thumbnail_response_if_non_ok(state, route_kind, method, &response);
            return response;
        }
        PluginProtocolRoute::VaultFile { relative_path } => {
            let raw_if_range = extract_raw_if_range_header(headers);
            let range_header = extract_single_range_header(headers);
            read_or_head_vault_file_protocol(
                state,
                &relative_path,
                is_head,
                if_none_match.as_deref(),
                &raw_if_range,
                range_header,
            )
        }
    };

    match outcome {
        Ok((conditional, last_modified)) => {
            if matches!(
                conditional,
                ConditionalBinaryResponse::RangeNotSatisfiable { .. }
            ) {
                log_protocol_non_ok_outcome(
                    state,
                    route_kind,
                    method,
                    416,
                    "range_not_satisfiable",
                );
            }
            build_conditional_http_response(
                conditional,
                last_modified.as_deref(),
                allowed_origin,
                cache_control,
                mime_policy,
                is_head,
            )
        }
        Err(error) => {
            let status = status_code_for_ipc_error(&error);
            log_protocol_non_ok_outcome(state, route_kind, method, status, error.code());
            build_error_http_response(
                status,
                if is_head {
                    Vec::new()
                } else {
                    error.public_message().as_bytes().to_vec()
                },
                allowed_origin,
            )
        }
    }
}

/// Builds a `204 No Content` CORS preflight response for `OPTIONS` requests without reading files,
/// enforcing route-specific origin rules so `/vault/*` admits only Tauri `WebView` origins.
#[must_use]
pub(crate) fn build_plugin_protocol_preflight_response(
    uri_path: &str,
    raw_origin: Option<&str>,
) -> HttpResponse<Vec<u8>> {
    let parsed_route = parse_protocol_route(uri_path);
    if matches!(parsed_route, Ok(PluginProtocolRoute::SandboxHost)) {
        return build_method_not_allowed_response(None, SANDBOX_HOST_ALLOW_METHODS);
    }
    let allowed_origin = resolve_allowed_origin_for_route(&parsed_route, raw_origin);
    build_preflight_response_for_origin(allowed_origin)
}

/// Builds a `204 No Content` CORS preflight response from raw HTTP headers, rejecting duplicate or
/// malformed `Origin` header lines without reading files.
#[must_use]
pub(crate) fn build_plugin_protocol_preflight_response_from_headers(
    uri_path: &str,
    headers: &HeaderMap,
) -> HttpResponse<Vec<u8>> {
    build_plugin_protocol_preflight_response(uri_path, extract_single_origin_header(headers))
}

/// Fast-path handler for exact `/sandbox` requests, avoiding `AppState`/`HeaderMap` cloning and
/// `spawn_blocking` dispatch for the immutable static sandbox loader.
#[must_use]
pub(crate) fn try_build_sandbox_host_protocol_response(
    method: &HttpMethod,
    uri_path: &str,
) -> Option<HttpResponse<Vec<u8>>> {
    if matches!(
        parse_protocol_route(uri_path),
        Ok(PluginProtocolRoute::SandboxHost)
    ) {
        Some(build_sandbox_host_route_response(method))
    } else {
        None
    }
}

/// Returns the validated Tauri `WebView` or plugin-protocol self-origin permitted to receive CORS
/// headers for `/plugins/*` assets, rejecting external web origins and opaque `"null"`.
fn allowed_plugin_protocol_origin(raw_origin: Option<&str>) -> Option<&'static str> {
    if let Some(webview_origin) = allowed_vault_protocol_origin(raw_origin) {
        return Some(webview_origin);
    }
    match raw_origin.map(str::trim) {
        Some("stratomicon-plugin://localhost") => Some("stratomicon-plugin://localhost"),
        Some("http://stratomicon-plugin.localhost") => Some("http://stratomicon-plugin.localhost"),
        Some("https://stratomicon-plugin.localhost") => {
            Some("https://stratomicon-plugin.localhost")
        }
        _ => None,
    }
}

/// Returns the validated Tauri `WebView` origin permitted to receive CORS headers on `/vault/*`,
/// strictly excluding `stratomicon-plugin://` origins, external web origins, and opaque `"null"`.
fn allowed_vault_protocol_origin(raw_origin: Option<&str>) -> Option<&'static str> {
    match raw_origin.map(str::trim) {
        Some("tauri://localhost") => Some("tauri://localhost"),
        Some("http://tauri.localhost") => Some("http://tauri.localhost"),
        Some("https://tauri.localhost") => Some("https://tauri.localhost"),
        _ => None,
    }
}

/// Projects a [`ConditionalBinaryResponse`] into a sanitized `stratomicon-plugin://` HTTP response.
fn build_conditional_http_response(
    conditional: ConditionalBinaryResponse,
    last_modified: Option<&str>,
    allowed_origin: Option<&'static str>,
    cache_control: &'static str,
    mime_policy: ProtocolMimePolicy,
    is_head: bool,
) -> HttpResponse<Vec<u8>> {
    match conditional {
        ConditionalBinaryResponse::NotModified { etag } => {
            let mut builder = HttpResponse::builder()
                .status(304)
                .header("Cache-Control", cache_control)
                .header("ETag", etag)
                .header("Access-Control-Expose-Headers", CORS_EXPOSE_HEADERS)
                .header("X-Content-Type-Options", "nosniff")
                .header("Vary", "Origin");
            if let Some(date) = last_modified {
                builder = builder.header("Last-Modified", date);
            }
            if let Some(origin) = allowed_origin {
                builder = builder.header("Access-Control-Allow-Origin", origin);
            }
            builder
                .body(Vec::new())
                .unwrap_or_else(|_| HttpResponse::new(Vec::new()))
        }
        ConditionalBinaryResponse::RangeNotSatisfiable { total_size } => {
            let mut builder = HttpResponse::builder()
                .status(416)
                .header("Content-Range", format!("bytes */{total_size}"))
                .header("Access-Control-Expose-Headers", CORS_EXPOSE_HEADERS)
                .header("X-Content-Type-Options", "nosniff")
                .header("Vary", "Origin");
            if let Some(origin) = allowed_origin {
                builder = builder.header("Access-Control-Allow-Origin", origin);
            }
            builder
                .body(Vec::new())
                .unwrap_or_else(|_| HttpResponse::new(Vec::new()))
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
            let effective_mime = resolve_protocol_content_type(content_type, mime_policy);
            let mut builder = HttpResponse::builder()
                .status(206)
                .header("Content-Type", effective_mime)
                .header("Accept-Ranges", "bytes")
                .header("Content-Range", format!("bytes {start}-{end}/{total_size}"))
                .header("Content-Length", content_length)
                .header("Cache-Control", cache_control)
                .header("ETag", etag)
                .header("Access-Control-Expose-Headers", CORS_EXPOSE_HEADERS)
                .header("X-Content-Type-Options", "nosniff")
                .header("Vary", "Origin");
            if let Some(date) = last_modified {
                builder = builder.header("Last-Modified", date);
            }
            if http::is_active_document_mime(effective_mime) {
                builder = builder.header("Content-Security-Policy", ACTIVE_DOCUMENT_SANDBOX_CSP);
                if mime_policy == ProtocolMimePolicy::UntrustedFile
                    && is_attachment_active_document_mime(effective_mime)
                {
                    builder = builder.header("Content-Disposition", "attachment");
                }
            }
            if let Some(origin) = allowed_origin {
                builder = builder.header("Access-Control-Allow-Origin", origin);
            }
            builder
                .body(if is_head { Vec::new() } else { body })
                .unwrap_or_else(|_| HttpResponse::new(Vec::new()))
        }
        ConditionalBinaryResponse::PartialHead {
            content_type,
            end,
            etag,
            start,
            total_size,
        } => {
            let content_length = end.saturating_sub(start).saturating_add(1).to_string();
            let effective_mime = resolve_protocol_content_type(content_type, mime_policy);
            let mut builder = HttpResponse::builder()
                .status(206)
                .header("Content-Type", effective_mime)
                .header("Accept-Ranges", "bytes")
                .header("Content-Range", format!("bytes {start}-{end}/{total_size}"))
                .header("Content-Length", content_length)
                .header("Cache-Control", cache_control)
                .header("ETag", etag)
                .header("Access-Control-Expose-Headers", CORS_EXPOSE_HEADERS)
                .header("X-Content-Type-Options", "nosniff")
                .header("Vary", "Origin");
            if let Some(date) = last_modified {
                builder = builder.header("Last-Modified", date);
            }
            if http::is_active_document_mime(effective_mime) {
                builder = builder.header("Content-Security-Policy", ACTIVE_DOCUMENT_SANDBOX_CSP);
                if mime_policy == ProtocolMimePolicy::UntrustedFile
                    && is_attachment_active_document_mime(effective_mime)
                {
                    builder = builder.header("Content-Disposition", "attachment");
                }
            }
            if let Some(origin) = allowed_origin {
                builder = builder.header("Access-Control-Allow-Origin", origin);
            }
            builder
                .body(Vec::new())
                .unwrap_or_else(|_| HttpResponse::new(Vec::new()))
        }
        ConditionalBinaryResponse::Head {
            content_type,
            etag,
            supports_ranges,
            total_size,
        } => {
            let content_length = total_size.to_string();
            let effective_mime = resolve_protocol_content_type(content_type, mime_policy);
            let mut builder = HttpResponse::builder()
                .status(200)
                .header("Content-Type", effective_mime)
                .header("Content-Length", content_length)
                .header("Cache-Control", cache_control)
                .header("ETag", etag)
                .header("Access-Control-Expose-Headers", CORS_EXPOSE_HEADERS)
                .header("X-Content-Type-Options", "nosniff")
                .header("Vary", "Origin");
            if let Some(date) = last_modified {
                builder = builder.header("Last-Modified", date);
            }
            if supports_ranges {
                builder = builder.header("Accept-Ranges", "bytes");
            }
            if http::is_active_document_mime(effective_mime) {
                builder = builder.header("Content-Security-Policy", ACTIVE_DOCUMENT_SANDBOX_CSP);
                if mime_policy == ProtocolMimePolicy::UntrustedFile
                    && is_attachment_active_document_mime(effective_mime)
                {
                    builder = builder.header("Content-Disposition", "attachment");
                }
            }
            if let Some(origin) = allowed_origin {
                builder = builder.header("Access-Control-Allow-Origin", origin);
            }
            builder
                .body(Vec::new())
                .unwrap_or_else(|_| HttpResponse::new(Vec::new()))
        }
        ConditionalBinaryResponse::Full {
            body,
            content_type,
            etag,
            supports_ranges,
        } => {
            let content_length = body.len().to_string();
            let effective_mime = resolve_protocol_content_type(content_type, mime_policy);
            let mut builder = HttpResponse::builder()
                .status(200)
                .header("Content-Type", effective_mime)
                .header("Content-Length", content_length)
                .header("Cache-Control", cache_control)
                .header("ETag", etag)
                .header("Access-Control-Expose-Headers", CORS_EXPOSE_HEADERS)
                .header("X-Content-Type-Options", "nosniff")
                .header("Vary", "Origin");
            if let Some(date) = last_modified {
                builder = builder.header("Last-Modified", date);
            }
            if supports_ranges {
                builder = builder.header("Accept-Ranges", "bytes");
            }
            if http::is_active_document_mime(effective_mime) {
                builder = builder.header("Content-Security-Policy", ACTIVE_DOCUMENT_SANDBOX_CSP);
                if mime_policy == ProtocolMimePolicy::UntrustedFile
                    && is_attachment_active_document_mime(effective_mime)
                {
                    builder = builder.header("Content-Disposition", "attachment");
                }
            }
            if let Some(origin) = allowed_origin {
                builder = builder.header("Access-Control-Allow-Origin", origin);
            }
            builder
                .body(if is_head { Vec::new() } else { body })
                .unwrap_or_else(|_| HttpResponse::new(Vec::new()))
        }
    }
}

/// Converts a requested byte reservation into clamped accounting quanta for [`ProtocolMediaLimiter`].
#[cfg(not(target_os = "android"))]
fn budget_bytes_to_quanta(budget_bytes: usize, max_quanta: u32) -> u32 {
    if budget_bytes == 0 {
        return 0;
    }
    let quanta = budget_bytes.div_ceil(PROTOCOL_BUDGET_QUANTUM_BYTES).max(1);
    u32::try_from(quanta).unwrap_or(max_quanta).min(max_quanta)
}

/// Returns true when an untrusted active document MIME type should carry
/// `Content-Disposition: attachment` defense-in-depth, keeping `image/svg+xml` inline so
/// sandboxed `<img>` SVG previews continue rendering.
fn is_attachment_active_document_mime(content_type: &str) -> bool {
    let essence = content_type.split(';').next().map_or("", str::trim);
    if essence.eq_ignore_ascii_case("image/svg+xml") {
        return false;
    }
    http::is_active_document_mime(content_type)
}

/// Builds a sanitized plain-text error response for invalid or rejected protocol requests.
pub(crate) fn build_protocol_service_unavailable_response() -> HttpResponse<Vec<u8>> {
    build_error_http_response(503, b"Protocol service unavailable.".to_vec(), None)
}

/// Builds a sanitized plain-text error response for invalid or rejected protocol requests.
fn build_error_http_response(
    status_code: u16,
    body: Vec<u8>,
    allowed_origin: Option<&'static str>,
) -> HttpResponse<Vec<u8>> {
    let mut builder = HttpResponse::builder()
        .status(status_code)
        .header("Content-Type", "text/plain; charset=utf-8")
        .header("X-Content-Type-Options", "nosniff")
        .header("Vary", "Origin");
    if let Some(origin) = allowed_origin {
        builder = builder.header("Access-Control-Allow-Origin", origin);
    }
    builder
        .body(body)
        .unwrap_or_else(|_| HttpResponse::new(Vec::new()))
}

/// Builds a `405 Method Not Allowed` response for unsupported HTTP methods on `stratomicon-plugin://`.
fn build_method_not_allowed_response(
    allowed_origin: Option<&'static str>,
    allow_methods: &'static str,
) -> HttpResponse<Vec<u8>> {
    let mut builder = HttpResponse::builder()
        .status(405)
        .header("Allow", allow_methods)
        .header("Content-Type", "text/plain; charset=utf-8")
        .header("X-Content-Type-Options", "nosniff")
        .header("Vary", "Origin");
    if let Some(origin) = allowed_origin {
        builder = builder.header("Access-Control-Allow-Origin", origin);
    }
    builder
        .body(b"Method not allowed.".to_vec())
        .unwrap_or_else(|_| HttpResponse::new(Vec::new()))
}

/// Builds a `204 No Content` CORS preflight response for a pre-validated `allowed_origin`.
fn build_preflight_response_for_origin(
    allowed_origin: Option<&'static str>,
) -> HttpResponse<Vec<u8>> {
    let mut builder = HttpResponse::builder()
        .status(204)
        .header("Access-Control-Allow-Methods", CORS_ALLOW_METHODS)
        .header("Access-Control-Allow-Headers", CORS_ALLOW_HEADERS)
        .header("X-Content-Type-Options", "nosniff")
        .header("Vary", "Origin");
    if let Some(origin) = allowed_origin {
        builder = builder.header("Access-Control-Allow-Origin", origin);
    }
    builder
        .body(Vec::new())
        .unwrap_or_else(|_| HttpResponse::new(Vec::new()))
}

/// Builds the immutable `/sandbox` loader response for `GET` and `HEAD`, rejecting all other
/// methods with `405 Method Not Allowed` and never emitting `Access-Control-Allow-Origin`.
fn build_sandbox_host_route_response(method: &HttpMethod) -> HttpResponse<Vec<u8>> {
    let is_head = if *method == HttpMethod::GET {
        false
    } else if *method == HttpMethod::HEAD {
        true
    } else {
        return build_method_not_allowed_response(None, SANDBOX_HOST_ALLOW_METHODS);
    };
    let payload = sandbox_host_payload();
    HttpResponse::builder()
        .status(200)
        .header("Content-Type", "text/html; charset=utf-8")
        .header("Content-Length", payload.content_length.as_str())
        .header("Content-Security-Policy", payload.csp.as_str())
        .header("Cache-Control", "no-store")
        .header("X-Content-Type-Options", "nosniff")
        .header("Referrer-Policy", "no-referrer")
        .body(if is_head {
            Vec::new()
        } else {
            payload.html.clone()
        })
        .unwrap_or_else(|_| HttpResponse::new(Vec::new()))
}

/// Extracts and combines all `If-None-Match` header field lines per RFC 9110 Section 5.3 with
/// strict header-count, byte-length, and RFC 9110 field-value bounds.
///
/// Returns `None` when absent, malformed, or exceeding bounds so callers fall back safely to `200`.
fn extract_if_none_match_header(headers: &HeaderMap) -> Option<Cow<'_, str>> {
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
fn extract_if_range_header(headers: &HeaderMap) -> IfRangeHeader<'_> {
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

/// Extracts and validates an optional single bounded `If-Range` header value for HTTP-date matching.
fn extract_raw_if_range_header(headers: &HeaderMap) -> RawIfRangeHeader<'_> {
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
        RawIfRangeHeader::Present(trimmed)
    }
}

/// Maps non-`2xx`/`304` `stratomicon-plugin://` HTTP status codes to their diagnostic [`LogLevel`].
const fn log_level_for_protocol_status(status: u16) -> Option<LogLevel> {
    match status {
        200..=299 | 304 => None,
        500..=599 => Some(LogLevel::Error),
        400 | 403 | 405 | 413 => Some(LogLevel::Warn),
        _ => Some(LogLevel::Debug),
    }
}

/// Records a sanitized diagnostic log entry for a non-`2xx`/`304` `stratomicon-plugin://` outcome,
/// never logging raw grant tokens, vault paths, or absolute OS paths.
fn log_protocol_non_ok_outcome(
    state: &AppState,
    route_kind: &'static str,
    method: &HttpMethod,
    status: u16,
    error_code: &str,
) {
    let Some(level) = log_level_for_protocol_status(status) else {
        return;
    };
    let _ = state.core().log_event_lazy(
        level,
        LogSubsystem::Transport,
        "protocol.request.failed",
        None,
        |fields| {
            fields.insert("error_code".to_owned(), error_code.to_owned());
            fields.insert("method".to_owned(), method.as_str().to_owned());
            fields.insert("route_kind".to_owned(), route_kind.to_owned());
            fields.insert("status".to_owned(), status.to_string());
        },
    );
}

/// Logs non-`2xx`/`304` thumbnail custom-protocol responses using their `X-Stratomicon-Error-Code`.
fn log_thumbnail_response_if_non_ok(
    state: &AppState,
    route_kind: &'static str,
    method: &HttpMethod,
    response: &HttpResponse<Vec<u8>>,
) {
    let status = response.status().as_u16();
    if log_level_for_protocol_status(status).is_none() {
        return;
    }
    let error_code = response
        .headers()
        .get("X-Stratomicon-Error-Code")
        .and_then(|value| value.to_str().ok())
        .unwrap_or("thumbnail_error");
    log_protocol_non_ok_outcome(state, route_kind, method, status, error_code);
}

/// Evaluates `If-None-Match`, HTTP-date `If-Range`, and bounded `Range` reads against a verified
/// vault file descriptor for `stratomicon-plugin://vault/*`.
fn read_or_head_vault_file_protocol(
    state: &AppState,
    relative_path: &str,
    is_head: bool,
    if_none_match: Option<&str>,
    raw_if_range: &RawIfRangeHeader<'_>,
    range_header: Option<&str>,
) -> Result<(ConditionalBinaryResponse, Option<String>), IpcError> {
    let handle = state
        .core()
        .resolve_vault_file_handle(relative_path)
        .map_err(IpcError::from)?;
    let content_type = handle.content_type();
    let (mut file, open_metadata) = handle.open_verified_file().map_err(IpcError::from)?;
    let (etag, total_size) = format_weak_etag_from_metadata(&open_metadata);
    let modified = open_metadata.modified().ok();
    let last_modified = modified.and_then(format_http_imf_fixdate);

    if if_none_match_matches(if_none_match, &etag) {
        return Ok((
            ConditionalBinaryResponse::NotModified { etag },
            last_modified,
        ));
    }

    let effective_range = match raw_if_range {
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
                return Ok((
                    ConditionalBinaryResponse::RangeNotSatisfiable { total_size },
                    None,
                ));
            }
            ByteRangeResult::Satisfied { end, start } => {
                if is_head {
                    return Ok((
                        ConditionalBinaryResponse::PartialHead {
                            content_type,
                            end,
                            etag,
                            start,
                            total_size,
                        },
                        last_modified,
                    ));
                }
                let slice_len = usize::try_from(end.saturating_sub(start).saturating_add(1))
                    .unwrap_or(MAX_HTTP_RANGE_CHUNK_BYTES);
                file.seek(SeekFrom::Start(start))
                    .map_err(|error| IpcError::Core(CoreError::Io(error)))?;
                let mut body = Vec::with_capacity(slice_len);
                let read_limit = u64::try_from(slice_len).unwrap_or(u64::MAX);
                file.by_ref()
                    .take(read_limit)
                    .read_to_end(&mut body)
                    .map_err(|error| IpcError::Core(CoreError::Io(error)))?;
                if body.is_empty() {
                    let actual_size = file.metadata().map_or(total_size, |meta| meta.len());
                    return Ok((
                        ConditionalBinaryResponse::RangeNotSatisfiable {
                            total_size: actual_size,
                        },
                        None,
                    ));
                }
                let actual_end =
                    start.saturating_add(u64::try_from(body.len()).unwrap_or(1).saturating_sub(1));
                return Ok((
                    ConditionalBinaryResponse::Partial {
                        body,
                        content_type,
                        end: actual_end,
                        etag,
                        start,
                        total_size,
                    },
                    last_modified,
                ));
            }
        }
    }

    if is_head {
        return Ok((
            ConditionalBinaryResponse::Head {
                content_type,
                etag,
                supports_ranges: true,
                total_size,
            },
            last_modified,
        ));
    }

    let declared_len = usize::try_from(total_size).unwrap_or(usize::MAX);
    if declared_len > MAX_VAULT_BINARY_BYTES {
        return Err(IpcError::Core(CoreError::BinaryFileTooLarge {
            length: declared_len,
            max_length: MAX_VAULT_BINARY_BYTES,
        }));
    }
    let mut body = Vec::with_capacity(declared_len);
    let read_limit = u64::try_from(MAX_VAULT_BINARY_BYTES)
        .unwrap_or(u64::MAX)
        .saturating_add(1);
    file.take(read_limit)
        .read_to_end(&mut body)
        .map_err(|error| IpcError::Core(CoreError::Io(error)))?;
    if body.len() > MAX_VAULT_BINARY_BYTES {
        return Err(IpcError::Core(CoreError::BinaryFileTooLarge {
            length: body.len(),
            max_length: MAX_VAULT_BINARY_BYTES,
        }));
    }
    Ok((
        ConditionalBinaryResponse::Full {
            body,
            content_type,
            etag,
            supports_ranges: true,
        },
        last_modified,
    ))
}

/// Returns a static sanitized `route_kind` label for protocol diagnostic logging.
const fn route_kind_label(
    parsed_route: &Result<PluginProtocolRoute, &'static str>,
) -> &'static str {
    match parsed_route {
        Ok(PluginProtocolRoute::PluginAsset { .. }) => "plugin_asset",
        Ok(PluginProtocolRoute::SandboxHost) => "sandbox",
        Ok(PluginProtocolRoute::SystemFile { .. }) => "system_file",
        Ok(PluginProtocolRoute::SystemThumbnail { .. }) => "system_thumbnail",
        Ok(PluginProtocolRoute::VaultFile { .. }) => "vault_file",
        Ok(PluginProtocolRoute::VaultThumbnail { .. }) => "vault_thumbnail",
        Err(_) => "invalid_route",
    }
}

/// Extracts a single valid `Origin` header value, returning `None` when absent, duplicated, or
/// malformed so CORS response headers are omitted.
fn extract_single_origin_header(headers: &HeaderMap) -> Option<&str> {
    let mut values = headers.get_all(ORIGIN).iter();
    let first = values.next()?;
    if values.next().is_some() || !is_valid_http_field_value(first.as_bytes()) {
        return None;
    }
    first.to_str().ok()
}

/// Extracts a single bounded RFC 9110 `Range` header value.
///
/// Returns `None` when absent, when multiple `Range` header lines are present (falling back to
/// `200 OK` full content per RFC 9110 Sections 5.3 and 14.1.2), or when invalid/oversized.
fn extract_single_range_header(headers: &HeaderMap) -> Option<&str> {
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

/// Percent-decodes a URI path segment string while rejecting malformed escapes and null bytes.
fn percent_decode_path(raw: &str) -> Result<String, &'static str> {
    percent_decode_utf8(raw).map_err(|error| match error {
        PercentDecodeError::MalformedEscape => "Malformed percent-encoding in URI.",
        PercentDecodeError::NullByte => "Null byte rejected in URI.",
        PercentDecodeError::InvalidUtf8 => "URI path must be valid UTF-8.",
    })
}

/// Resolves the validated CORS origin permitted for a parsed `stratomicon-plugin://` route.
fn resolve_allowed_origin_for_route(
    parsed_route: &Result<PluginProtocolRoute, &'static str>,
    raw_origin: Option<&str>,
) -> Option<&'static str> {
    match parsed_route {
        Ok(PluginProtocolRoute::PluginAsset { .. }) => allowed_plugin_protocol_origin(raw_origin),
        Ok(PluginProtocolRoute::SandboxHost) => None,
        Ok(
            PluginProtocolRoute::SystemFile { .. }
            | PluginProtocolRoute::SystemThumbnail { .. }
            | PluginProtocolRoute::VaultFile { .. }
            | PluginProtocolRoute::VaultThumbnail { .. },
        )
        | Err(_) => allowed_vault_protocol_origin(raw_origin),
    }
}

/// Resolves the emitted `Content-Type` under `mime_policy`, downgrading executable JavaScript
/// MIME types on untrusted `/vault/*` and `/system-file/*` routes while preserving `/plugins/*`.
fn resolve_protocol_content_type(
    content_type: &'static str,
    mime_policy: ProtocolMimePolicy,
) -> &'static str {
    match mime_policy {
        ProtocolMimePolicy::PluginAsset => content_type,
        ProtocolMimePolicy::UntrustedFile => http::safe_untrusted_file_mime(content_type),
    }
}

/// Projects a conditional desktop system-thumbnail lookup (including bodyless `HEAD` metadata)
/// into a `200`, `304`, `422`, or strict error response.
#[cfg(not(target_os = "android"))]
fn build_system_thumbnail_protocol_response(
    result: Result<SystemThumbnailProtocolResponse, IpcError>,
    allowed_origin: Option<&'static str>,
    cache_control: &'static str,
    is_head: bool,
) -> HttpResponse<Vec<u8>> {
    match result {
        Ok(SystemThumbnailProtocolResponse::Head {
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
        }) => build_thumbnail_ok_http_response(
            &ThumbnailResponseHeaders {
                animated,
                cache_control,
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
            allowed_origin,
            Vec::new(),
        ),
        Ok(SystemThumbnailProtocolResponse::NotModified { etag }) => {
            build_thumbnail_not_modified_http_response(&etag, allowed_origin, cache_control)
        }
        Ok(SystemThumbnailProtocolResponse::Ready(artifact)) => {
            build_ready_thumbnail_http_response(artifact, allowed_origin, cache_control, is_head)
        }
        Ok(SystemThumbnailProtocolResponse::Unsupported { animated, .. }) => {
            let error = IpcError::Core(CoreError::ThumbnailUnsupportedType);
            build_thumbnail_error_http_response(&error, allowed_origin, is_head, Some(animated))
        }
        Err(error) => build_thumbnail_error_http_response(&error, allowed_origin, is_head, None),
    }
}

/// Projects a conditional thumbnail lookup into a `200`, `304`, `422`, or strict error response.
fn build_thumbnail_protocol_response(
    result: Result<ConditionalThumbnailResponse, IpcError>,
    allowed_origin: Option<&'static str>,
    cache_control: &'static str,
    is_head: bool,
) -> HttpResponse<Vec<u8>> {
    match result {
        Ok(ConditionalThumbnailResponse::Head {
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
        }) => build_thumbnail_ok_http_response(
            &ThumbnailResponseHeaders {
                animated,
                cache_control,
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
            allowed_origin,
            Vec::new(),
        ),
        Ok(ConditionalThumbnailResponse::NotModified { etag }) => {
            build_thumbnail_not_modified_http_response(&etag, allowed_origin, cache_control)
        }
        Ok(ConditionalThumbnailResponse::Ready(artifact)) => {
            build_ready_thumbnail_http_response(artifact, allowed_origin, cache_control, is_head)
        }
        Ok(ConditionalThumbnailResponse::Unsupported { animated, .. }) => {
            let error = IpcError::Core(CoreError::ThumbnailUnsupportedType);
            build_thumbnail_error_http_response(&error, allowed_origin, is_head, Some(animated))
        }
        Err(error) => build_thumbnail_error_http_response(&error, allowed_origin, is_head, None),
    }
}

/// Builds a `304 Not Modified` thumbnail response preserving thumbnail CORS expose headers.
fn build_thumbnail_not_modified_http_response(
    etag: &str,
    allowed_origin: Option<&'static str>,
    cache_control: &'static str,
) -> HttpResponse<Vec<u8>> {
    let mut builder = HttpResponse::builder()
        .status(304)
        .header("Cache-Control", cache_control)
        .header("ETag", etag)
        .header(
            "Access-Control-Expose-Headers",
            CORS_THUMBNAIL_EXPOSE_HEADERS,
        )
        .header("X-Content-Type-Options", "nosniff")
        .header("Vary", "Origin");
    if let Some(origin) = allowed_origin {
        builder = builder.header("Access-Control-Allow-Origin", origin);
    }
    builder
        .body(Vec::new())
        .unwrap_or_else(|_| HttpResponse::new(Vec::new()))
}

/// Builds a sanitized thumbnail error response carrying `X-Stratomicon-Error-Code` even on `HEAD`.
fn build_thumbnail_error_http_response(
    error: &IpcError,
    allowed_origin: Option<&'static str>,
    is_head: bool,
    animated: Option<bool>,
) -> HttpResponse<Vec<u8>> {
    let mut builder = HttpResponse::builder()
        .status(status_code_for_ipc_error(error))
        .header("Content-Type", "text/plain; charset=utf-8")
        .header(
            "Access-Control-Expose-Headers",
            CORS_THUMBNAIL_EXPOSE_HEADERS,
        )
        .header("X-Content-Type-Options", "nosniff")
        .header("X-Stratomicon-Error-Code", error.code())
        .header("Vary", "Origin");
    if let Some(is_animated) = animated {
        builder = builder.header(
            "X-Stratomicon-Thumbnail-Animated",
            if is_animated { "true" } else { "false" },
        );
    }
    if let Some(origin) = allowed_origin {
        builder = builder.header("Access-Control-Allow-Origin", origin);
    }
    let body = if is_head {
        Vec::new()
    } else {
        error.sanitized_message().as_bytes().to_vec()
    };
    builder
        .body(body)
        .unwrap_or_else(|_| HttpResponse::new(Vec::new()))
}

/// Builds a `200 OK` thumbnail response from a materialized [`ThumbnailArtifact`].
fn build_ready_thumbnail_http_response(
    artifact: ThumbnailArtifact,
    allowed_origin: Option<&'static str>,
    cache_control: &'static str,
    is_head: bool,
) -> HttpResponse<Vec<u8>> {
    let content_length = u64::try_from(artifact.bytes.len()).unwrap_or(u64::MAX);
    let headers = ThumbnailResponseHeaders {
        animated: artifact.animated,
        cache_control,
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
    let body = if is_head { Vec::new() } else { artifact.bytes };
    build_thumbnail_ok_http_response(&headers, allowed_origin, body)
}

/// Builds a `200 OK` thumbnail response carrying structured metadata headers and strict `nosniff`.
fn build_thumbnail_ok_http_response(
    headers: &ThumbnailResponseHeaders<'_>,
    allowed_origin: Option<&'static str>,
    body: Vec<u8>,
) -> HttpResponse<Vec<u8>> {
    let mut builder = HttpResponse::builder()
        .status(200)
        .header("Content-Type", headers.content_type)
        .header("Content-Length", headers.content_length.to_string())
        .header("Cache-Control", headers.cache_control)
        .header("ETag", headers.etag)
        .header(
            "Access-Control-Expose-Headers",
            CORS_THUMBNAIL_EXPOSE_HEADERS,
        )
        .header("X-Content-Type-Options", "nosniff")
        .header(
            "X-Stratomicon-Thumbnail-Animated",
            if headers.animated { "true" } else { "false" },
        )
        .header(
            "X-Stratomicon-Thumbnail-Cache-Hit",
            if headers.cache_hit { "true" } else { "false" },
        )
        .header("X-Stratomicon-Thumbnail-Width", headers.width.to_string())
        .header("X-Stratomicon-Thumbnail-Height", headers.height.to_string())
        .header("X-Stratomicon-Thumbnail-Provider", headers.provider_id)
        .header("Vary", "Origin");
    if let Some(source_width) = headers.source_width {
        builder = builder.header(
            "X-Stratomicon-Thumbnail-Source-Width",
            source_width.to_string(),
        );
    }
    if let Some(source_height) = headers.source_height {
        builder = builder.header(
            "X-Stratomicon-Thumbnail-Source-Height",
            source_height.to_string(),
        );
    }
    if http::is_active_document_mime(headers.content_type) {
        builder = builder.header("Content-Security-Policy", ACTIVE_DOCUMENT_SANDBOX_CSP);
    }
    if let Some(origin) = allowed_origin {
        builder = builder.header("Access-Control-Allow-Origin", origin);
    }
    builder
        .body(body)
        .unwrap_or_else(|_| HttpResponse::new(Vec::new()))
}

/// Returns the lazily initialized immutable HTML document and SHA-256 CSP header for `/sandbox`.
fn sandbox_host_payload() -> &'static SandboxHostPayload {
    SANDBOX_HOST_PAYLOAD.get_or_init(|| {
        let digest = encode_base64(&sha256_bytes(SANDBOX_HOST_SCRIPT.as_bytes()));
        let csp = format!(
            "default-src 'none'; script-src 'sha256-{digest}' blob:; style-src 'unsafe-inline' blob:; img-src data: blob:; font-src data:; media-src 'none'; connect-src 'none'; object-src 'none'; frame-src 'none'; child-src 'none'; worker-src 'none'; base-uri 'none'; form-action 'none'"
        );
        let html = format!(
            "<!doctype html>\n<html lang=\"en\" data-theme=\"dark\">\n<head>\n<meta charset=\"utf-8\">\n<title>Stratomicon Plugin Sandbox</title>\n</head>\n<body><div id=\"plugin-root\"></div><script>{SANDBOX_HOST_SCRIPT}</script></body>\n</html>\n"
        )
        .into_bytes();
        let content_length = html.len().to_string();
        SandboxHostPayload {
            content_length,
            csp,
            html,
        }
    })
}

/// Maps a sanitized [`IpcError`] code to an appropriate HTTP status code.
fn status_code_for_ipc_error(error: &IpcError) -> u16 {
    error.http_status_code()
}

#[cfg(test)]
#[path = "protocol_tests.rs"]
mod tests;
