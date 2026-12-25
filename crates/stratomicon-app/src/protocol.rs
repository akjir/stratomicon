// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Safe URI parsing and response building for the `stratomicon-plugin://` custom protocol.
//!
//! Supported routes:
//! - `/plugins/<plugin_id>/<asset_path>` -> read-only plugin UI JS/CSS assets contained in plugin root
//! - `/vault/<relative_vault_path>` -> read-only vault files (for example `.pdf`) contained in vault root

use stratomicon_core::PluginOrigin;
use stratomicon_library::{
    has_unsafe_relative_path_pattern, is_valid_plugin_id, percent_decode_utf8, PercentDecodeError,
};
use stratomicon_protocol::ConditionalBinaryResponse;
use tauri::http::{Method as HttpMethod, Response as HttpResponse};

use crate::error::IpcError;
use crate::ipc::AppState;

/// Custom protocol scheme registered by the Tauri v2 shell for plugin assets and vault previews.
pub const PLUGIN_PROTOCOL_SCHEME: &str = "stratomicon-plugin";

/// Strict sandbox CSP applied to untrusted active document MIME types (`text/html`, `image/svg+xml`,
/// `application/xhtml+xml`) to block script execution and network exfiltration.
const ACTIVE_DOCUMENT_SANDBOX_CSP: &str = "sandbox; default-src 'none'";

/// Allowed request headers exposed for `stratomicon-plugin://` CORS preflight checks.
const CORS_ALLOW_HEADERS: &str = "Range, If-None-Match";

/// Allowed HTTP methods exposed for `stratomicon-plugin://` CORS preflight checks.
const CORS_ALLOW_METHODS: &str = "GET, HEAD, OPTIONS";

/// Response headers exposed across `stratomicon-plugin://` CORS boundaries.
const CORS_EXPOSE_HEADERS: &str = "ETag, Accept-Ranges, Content-Range, Content-Length";

/// Canonical plugin ID of the bundled Core Mermaid plugin whose isolated sandbox HTML is exempt.
const MERMAID_CORE_PLUGIN_ID: &str = "mermaid";

/// Canonical relative path of the Core Mermaid sandbox HTML entry document.
const MERMAID_SANDBOX_ASSET_PATH: &str = "ui/mermaid-sandbox.html";

/// Controls whether active document MIME types receive [`ACTIVE_DOCUMENT_SANDBOX_CSP`].
#[derive(Clone, Copy, Eq, PartialEq)]
enum ActiveDocumentCspPolicy {
    /// Omit the strict sandbox header (reserved strictly for verified Core `mermaid` sandbox HTML).
    Exempt,
    /// Emit `Content-Security-Policy: sandbox; default-src 'none'` on active document MIME types.
    Sandbox,
}

/// Decoded protocol route targeting either a plugin asset or a vault file.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum PluginProtocolRoute {
    /// Read-only asset inside a registered plugin directory.
    PluginAsset {
        /// Normalized relative path inside the plugin root.
        asset_path: String,
        /// Registered plugin identifier.
        plugin_id: String,
    },
    /// Read-only file inside the currently open vault.
    VaultFile {
        /// Normalized relative path inside the active vault.
        relative_path: String,
    },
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

/// Builds a sanitized HTTP response for a `stratomicon-plugin://` request with validated CORS,
/// `OPTIONS` preflight, `Cache-Control`, zero-read `ETag` / `If-None-Match` (`304 Not Modified`),
/// and bounded HTTP byte-range (`206 Partial Content` / `416 Range Not Satisfiable`) support for
/// both plugin assets and vault files.
pub(crate) fn build_plugin_protocol_http_response(
    state: &AppState,
    method: &HttpMethod,
    uri_path: &str,
    raw_origin: Option<&str>,
    raw_if_none_match: Option<&str>,
    raw_range: Option<&str>,
) -> HttpResponse<Vec<u8>> {
    let parsed_route = parse_protocol_route(uri_path);
    let allowed_origin = resolve_allowed_origin_for_route(&parsed_route, raw_origin);

    if *method == HttpMethod::OPTIONS {
        return build_preflight_response_for_origin(allowed_origin);
    }

    if *method != HttpMethod::GET && *method != HttpMethod::HEAD {
        return build_method_not_allowed_response(allowed_origin);
    }

    let route = match parsed_route {
        Ok(parsed) => parsed,
        Err(message) => {
            return build_error_http_response(400, message.as_bytes().to_vec(), allowed_origin);
        }
    };

    let is_head = *method == HttpMethod::HEAD;
    let outcome = match route {
        PluginProtocolRoute::PluginAsset {
            asset_path,
            plugin_id,
        } => {
            let result = if is_head {
                state.core().head_plugin_asset_conditional_with_origin(
                    &plugin_id,
                    &asset_path,
                    raw_if_none_match,
                    raw_range,
                )
            } else {
                state.core().read_plugin_asset_conditional_with_origin(
                    &plugin_id,
                    &asset_path,
                    raw_if_none_match,
                    raw_range,
                )
            };
            result
                .map(|(conditional, origin)| {
                    (
                        conditional,
                        plugin_asset_csp_policy(origin, &plugin_id, &asset_path),
                    )
                })
                .map_err(IpcError::from)
        }
        PluginProtocolRoute::VaultFile { relative_path } => {
            let result = if is_head {
                state.core().head_vault_file_conditional(
                    &relative_path,
                    raw_if_none_match,
                    raw_range,
                )
            } else {
                state.core().read_vault_file_conditional(
                    &relative_path,
                    raw_if_none_match,
                    raw_range,
                )
            };
            result
                .map(|conditional| (conditional, ActiveDocumentCspPolicy::Sandbox))
                .map_err(IpcError::from)
        }
    };

    match outcome {
        Ok((conditional, csp_policy)) => {
            build_conditional_http_response(conditional, allowed_origin, csp_policy, is_head)
        }
        Err(error) => build_error_http_response(
            status_code_for_ipc_error(&error),
            if is_head {
                Vec::new()
            } else {
                error.public_message().as_bytes().to_vec()
            },
            allowed_origin,
        ),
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
    let allowed_origin = resolve_allowed_origin_for_route(&parsed_route, raw_origin);
    build_preflight_response_for_origin(allowed_origin)
}

/// Resolves the validated CORS origin permitted for a parsed `stratomicon-plugin://` route.
fn resolve_allowed_origin_for_route(
    parsed_route: &Result<PluginProtocolRoute, &'static str>,
    raw_origin: Option<&str>,
) -> Option<&'static str> {
    match parsed_route {
        Ok(PluginProtocolRoute::PluginAsset { .. }) => allowed_plugin_protocol_origin(raw_origin),
        Ok(PluginProtocolRoute::VaultFile { .. }) | Err(_) => {
            allowed_vault_protocol_origin(raw_origin)
        }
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
    allowed_origin: Option<&'static str>,
    csp_policy: ActiveDocumentCspPolicy,
    is_head: bool,
) -> HttpResponse<Vec<u8>> {
    match conditional {
        ConditionalBinaryResponse::NotModified { etag } => {
            let mut builder = HttpResponse::builder()
                .status(304)
                .header("Cache-Control", "no-cache")
                .header("ETag", etag)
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
            let mut builder = HttpResponse::builder()
                .status(206)
                .header("Content-Type", content_type)
                .header("Accept-Ranges", "bytes")
                .header("Content-Range", format!("bytes {start}-{end}/{total_size}"))
                .header("Content-Length", content_length)
                .header("Cache-Control", "no-cache")
                .header("ETag", etag)
                .header("Access-Control-Expose-Headers", CORS_EXPOSE_HEADERS)
                .header("X-Content-Type-Options", "nosniff")
                .header("Vary", "Origin");
            if should_emit_active_document_csp(csp_policy, content_type) {
                builder = builder.header("Content-Security-Policy", ACTIVE_DOCUMENT_SANDBOX_CSP);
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
            let mut builder = HttpResponse::builder()
                .status(206)
                .header("Content-Type", content_type)
                .header("Accept-Ranges", "bytes")
                .header("Content-Range", format!("bytes {start}-{end}/{total_size}"))
                .header("Content-Length", content_length)
                .header("Cache-Control", "no-cache")
                .header("ETag", etag)
                .header("Access-Control-Expose-Headers", CORS_EXPOSE_HEADERS)
                .header("X-Content-Type-Options", "nosniff")
                .header("Vary", "Origin");
            if should_emit_active_document_csp(csp_policy, content_type) {
                builder = builder.header("Content-Security-Policy", ACTIVE_DOCUMENT_SANDBOX_CSP);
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
            let mut builder = HttpResponse::builder()
                .status(200)
                .header("Content-Type", content_type)
                .header("Content-Length", content_length)
                .header("Cache-Control", "no-cache")
                .header("ETag", etag)
                .header("Access-Control-Expose-Headers", CORS_EXPOSE_HEADERS)
                .header("X-Content-Type-Options", "nosniff")
                .header("Vary", "Origin");
            if supports_ranges {
                builder = builder.header("Accept-Ranges", "bytes");
            }
            if should_emit_active_document_csp(csp_policy, content_type) {
                builder = builder.header("Content-Security-Policy", ACTIVE_DOCUMENT_SANDBOX_CSP);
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
            let mut builder = HttpResponse::builder()
                .status(200)
                .header("Content-Type", content_type)
                .header("Content-Length", content_length)
                .header("Cache-Control", "no-cache")
                .header("ETag", etag)
                .header("Access-Control-Expose-Headers", CORS_EXPOSE_HEADERS)
                .header("X-Content-Type-Options", "nosniff")
                .header("Vary", "Origin");
            if supports_ranges {
                builder = builder.header("Accept-Ranges", "bytes");
            }
            if should_emit_active_document_csp(csp_policy, content_type) {
                builder = builder.header("Content-Security-Policy", ACTIVE_DOCUMENT_SANDBOX_CSP);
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
) -> HttpResponse<Vec<u8>> {
    let mut builder = HttpResponse::builder()
        .status(405)
        .header("Allow", CORS_ALLOW_METHODS)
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

/// Returns true when `content_type` carries an active document MIME type prefix before `;`.
fn is_active_document_mime(content_type: &str) -> bool {
    let essence = content_type.split(';').next().map_or("", str::trim);
    essence.eq_ignore_ascii_case("text/html")
        || essence.eq_ignore_ascii_case("image/svg+xml")
        || essence.eq_ignore_ascii_case("application/xhtml+xml")
}

/// Percent-decodes a URI path segment string while rejecting malformed escapes and null bytes.
fn percent_decode_path(raw: &str) -> Result<String, &'static str> {
    percent_decode_utf8(raw).map_err(|error| match error {
        PercentDecodeError::MalformedEscape => "Malformed percent-encoding in URI.",
        PercentDecodeError::NullByte => "Null byte rejected in URI.",
        PercentDecodeError::InvalidUtf8 => "URI path must be valid UTF-8.",
    })
}

/// Selects the active-document CSP policy for a plugin asset, exempting strictly the verified Core
/// `mermaid` sandbox HTML entry point while sandboxing every other active document asset.
fn plugin_asset_csp_policy(
    origin: PluginOrigin,
    plugin_id: &str,
    asset_path: &str,
) -> ActiveDocumentCspPolicy {
    if origin == PluginOrigin::Core
        && plugin_id == MERMAID_CORE_PLUGIN_ID
        && asset_path == MERMAID_SANDBOX_ASSET_PATH
    {
        ActiveDocumentCspPolicy::Exempt
    } else {
        ActiveDocumentCspPolicy::Sandbox
    }
}

/// Returns true when `csp_policy` requires emitting [`ACTIVE_DOCUMENT_SANDBOX_CSP`] for `content_type`.
fn should_emit_active_document_csp(
    csp_policy: ActiveDocumentCspPolicy,
    content_type: &str,
) -> bool {
    csp_policy == ActiveDocumentCspPolicy::Sandbox && is_active_document_mime(content_type)
}

/// Maps a sanitized [`IpcError`] code to an appropriate HTTP status code.
fn status_code_for_ipc_error(error: &IpcError) -> u16 {
    match error.code() {
        "core_plugin_hash_mismatch"
        | "core_plugin_not_whitelisted"
        | "plugin_disabled"
        | "plugin_permission_denied" => 403,
        "file_not_found" | "plugin_asset_not_found" | "plugin_not_found" => 404,
        "stale_vault_epoch" => 409,
        "plugin_asset_too_large" | "raw_text_file_too_large" => 413,
        "invalid_plugin_relative_path" | "invalid_relative_vault_path" | "vault_not_open" => 400,
        _ => 500,
    }
}

#[cfg(test)]
#[path = "protocol_tests.rs"]
mod tests;
