// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure MCP `2026-07-28` wire constants, `_meta` validation, Streamable HTTP header parsing,
//! and JSON-RPC 2.0 result and error envelope builders.

use std::borrow::Cow;

use axum::http::{HeaderMap, StatusCode};
use serde_json::{json, Map as JsonMap, Value as JsonValue};
use stratomicon_library::{
    decode_base64_header_sentinel, is_valid_http_field_value, trim_http_ows,
};

/// Maximum permitted raw byte length of a checked `Mcp-Param-*` header name.
const MAX_MCP_HEADER_NAME_BYTES: usize = 256;

/// Canonical placeholder reported in `error.data.header` when an `Mcp-Param-*` header name is oversized.
const MCP_PARAM_HEADER_PLACEHOLDER: &str = "Mcp-Param-*";

/// Canonical header name carrying the Streamable HTTP MCP method name.
pub const MCP_METHOD_HEADER_NAME: &str = "Mcp-Method";

/// Canonical header name carrying the Streamable HTTP MCP target name or resource URI.
pub const MCP_NAME_HEADER_NAME: &str = "Mcp-Name";

/// Single MCP protocol version supported by `stratomicon-server` (`2026-07-28` stateless core).
pub const MCP_PROTOCOL_VERSION: &str = "2026-07-28";

/// Canonical header name carrying the Streamable HTTP MCP protocol version.
pub const MCP_PROTOCOL_VERSION_HEADER_NAME: &str = "MCP-Protocol-Version";

/// Maximum permitted raw byte length of a checked Streamable HTTP MCP header value.
pub const MAX_MCP_HEADER_VALUE_BYTES: usize = 8192;

/// Maximum permitted raw byte length of one MCP JSON-RPC message (4 MiB).
pub const MAX_MCP_MESSAGE_BYTES: usize = 4 * 1024 * 1024;

/// Maximum number of entries permitted inside a request `params._meta` object.
pub const MAX_MCP_META_ENTRIES: usize = 64;

/// Maximum byte length of a single key inside `params._meta`.
pub const MAX_MCP_META_KEY_BYTES: usize = 256;

/// `ttlMs` cache hint for live vault resources (`0` = immediately stale).
pub const LIVE_CACHE_TTL_MS: u64 = 0;

/// `ttlMs` cache hint for static, caller-independent server metadata (`5` minutes).
pub const STATIC_CACHE_TTL_MS: u64 = 300_000;

/// JSON-RPC 2.0 protocol version string.
const JSONRPC_VERSION: &str = "2.0";

/// Required `_meta` key declaring per-request client capabilities.
const META_CLIENT_CAPABILITIES_KEY: &str = "io.modelcontextprotocol/clientCapabilities";

/// Optional `_meta` key carrying self-reported client identity (`Implementation`).
const META_CLIENT_INFO_KEY: &str = "io.modelcontextprotocol/clientInfo";

/// Optional `_meta` key carrying a client progress token (`string | number`).
const META_PROGRESS_TOKEN_KEY: &str = "progressToken";

/// Required `_meta` key declaring the per-request MCP protocol version.
const META_PROTOCOL_VERSION_KEY: &str = "io.modelcontextprotocol/protocolVersion";

/// Result `_meta` key carrying server `Implementation` metadata.
const META_SERVER_INFO_KEY: &str = "io.modelcontextprotocol/serverInfo";

/// Natural-language guidance returned in `server/discover` results.
const SERVER_INSTRUCTIONS: &str = "Stratomicon local-first knowledge vault server backed by CoreApi. Use tools to open vaults, inspect active ruleset schemas, search or edit .nom entities, manage folders and files, and invoke declared plugin commands.";

/// Canonical `Implementation.name` reported in response `_meta`.
const SERVER_NAME: &str = "stratomicon-server";

/// Canonical Sentence-case `Implementation.title` reported in response `_meta`.
const SERVER_TITLE: &str = "Stratomicon Server";

/// Cache scope values permitted by MCP `2026-07-28` `CacheableResult`.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum CacheScope {
    /// Response contains vault- or context-specific data and must not be shared across contexts.
    Private,
    /// Response is static, caller-independent metadata safe for shared caching.
    Public,
}

impl CacheScope {
    /// Returns the canonical lowercase MCP `cacheScope` wire string.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Private => "private",
            Self::Public => "public",
        }
    }
}

/// Pre-extracted Streamable HTTP MCP routing headers validated during Steps 3, 4, 6, and 9.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct McpHttpHeaderContext {
    method: Result<Option<String>, HeaderErrorKind>,
    name: Result<Option<String>, HeaderErrorKind>,
    param_header_error: Option<String>,
    protocol_version: Result<Option<String>, HeaderErrorKind>,
}

impl McpHttpHeaderContext {
    /// Extracts and syntactically validates MCP standard and `Mcp-Param-*` headers from `headers`.
    #[must_use]
    pub fn from_header_map(headers: &HeaderMap) -> Self {
        Self {
            method: extract_plain_mcp_header(headers, "mcp-method"),
            name: extract_sentinel_mcp_header(headers, "mcp-name"),
            param_header_error: find_invalid_mcp_param_header(headers),
            protocol_version: extract_plain_mcp_header(headers, "mcp-protocol-version"),
        }
    }

    /// Returns the decoded `Mcp-Name` header string when present and syntactically valid.
    #[must_use]
    pub(crate) fn decoded_name(&self) -> Option<&str> {
        self.name.as_ref().ok().and_then(Option::as_deref)
    }

    /// Returns the `MCP-Protocol-Version` header string when present and syntactically valid.
    #[must_use]
    pub(crate) fn protocol_version(&self) -> Option<&str> {
        self.protocol_version
            .as_ref()
            .ok()
            .and_then(Option::as_deref)
    }

    /// Validates optional HTTP headers on a JSON-RPC notification (Step 3).
    pub(crate) fn validate_for_notification(
        &self,
        body_method: &str,
    ) -> Result<(), (String, &'static str)> {
        if let Err(error) = self.protocol_version {
            return Err((
                MCP_PROTOCOL_VERSION_HEADER_NAME.to_owned(),
                error.message_for_header(MCP_PROTOCOL_VERSION_HEADER_NAME),
            ));
        }
        match &self.method {
            Err(error) => {
                return Err((
                    MCP_METHOD_HEADER_NAME.to_owned(),
                    error.message_for_header(MCP_METHOD_HEADER_NAME),
                ));
            }
            Ok(Some(header_method)) if header_method != body_method => {
                return Err((
                    MCP_METHOD_HEADER_NAME.to_owned(),
                    "Mcp-Method header does not match JSON-RPC method.",
                ));
            }
            Ok(_) => {}
        }
        if let Err(error) = self.name {
            return Err((
                MCP_NAME_HEADER_NAME.to_owned(),
                error.message_for_header(MCP_NAME_HEADER_NAME),
            ));
        }
        if let Some(bad_param_header) = &self.param_header_error {
            return Err((
                bad_param_header.clone(),
                "Mcp-Param header contains invalid characters or exceeds byte limit.",
            ));
        }
        Ok(())
    }

    /// Validates required HTTP headers and `Mcp-Method` match on a JSON-RPC request (Step 4).
    pub(crate) fn validate_for_request(
        &self,
        body_method: &str,
    ) -> Result<(), (String, &'static str)> {
        match &self.protocol_version {
            Err(error) => {
                return Err((
                    MCP_PROTOCOL_VERSION_HEADER_NAME.to_owned(),
                    error.message_for_header(MCP_PROTOCOL_VERSION_HEADER_NAME),
                ));
            }
            Ok(None) => {
                return Err((
                    MCP_PROTOCOL_VERSION_HEADER_NAME.to_owned(),
                    "Missing required MCP-Protocol-Version header.",
                ));
            }
            Ok(Some(_)) => {}
        }
        match &self.method {
            Err(error) => {
                return Err((
                    MCP_METHOD_HEADER_NAME.to_owned(),
                    error.message_for_header(MCP_METHOD_HEADER_NAME),
                ));
            }
            Ok(None) => {
                return Err((
                    MCP_METHOD_HEADER_NAME.to_owned(),
                    "Missing required Mcp-Method header.",
                ));
            }
            Ok(Some(header_method)) if header_method != body_method => {
                return Err((
                    MCP_METHOD_HEADER_NAME.to_owned(),
                    "Mcp-Method header does not match JSON-RPC method.",
                ));
            }
            Ok(Some(_)) => {}
        }
        match &self.name {
            Err(error) => {
                return Err((
                    MCP_NAME_HEADER_NAME.to_owned(),
                    error.message_for_header(MCP_NAME_HEADER_NAME),
                ));
            }
            Ok(None) if method_requires_mcp_name(body_method) => {
                return Err((
                    MCP_NAME_HEADER_NAME.to_owned(),
                    "Missing required Mcp-Name header for this MCP method.",
                ));
            }
            Ok(_) => {}
        }
        if let Some(bad_param_header) = &self.param_header_error {
            return Err((
                bad_param_header.clone(),
                "Mcp-Param header contains invalid characters or exceeds byte limit.",
            ));
        }
        Ok(())
    }
}

/// Result of dispatching a raw or parsed JSON-RPC 2.0 MCP message.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum McpOutcome {
    /// Accepted notification requiring no JSON-RPC response (HTTP `202 Accepted`; stdio no output).
    NoResponse,
    /// Single JSON-RPC 2.0 response or error payload paired with its Streamable HTTP status code.
    Response {
        /// HTTP status code (`200`, `400`, or `404`) used by `POST /mcp`.
        http_status: StatusCode,
        /// Serialized JSON-RPC 2.0 response or error object.
        payload: JsonValue,
    },
}

/// Internal classification of syntactic/duplicate errors when reading an MCP HTTP header.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum HeaderErrorKind {
    Duplicate,
    InvalidCharacters,
    MalformedSentinel,
    ValueTooLarge,
}

impl HeaderErrorKind {
    /// Returns a sanitized Sentence-case error message describing the header violation.
    fn message_for_header(self, header_name: &'static str) -> &'static str {
        match (self, header_name) {
            (Self::Duplicate, MCP_PROTOCOL_VERSION_HEADER_NAME) => {
                "Duplicate MCP-Protocol-Version header is not permitted."
            }
            (Self::Duplicate, MCP_METHOD_HEADER_NAME) => {
                "Duplicate Mcp-Method header is not permitted."
            }
            (Self::Duplicate, _) => "Duplicate Mcp-Name header is not permitted.",
            (Self::InvalidCharacters, _) => {
                "MCP HTTP header contains invalid RFC 9110 field characters."
            }
            (Self::MalformedSentinel, _) => {
                "Mcp-Name Base64 sentinel encoding is malformed or not valid UTF-8."
            }
            (Self::ValueTooLarge, _) => {
                "MCP HTTP header value exceeds maximum permitted byte length."
            }
        }
    }
}

/// Extracted valid `params._meta` protocol metadata required for Steps 6 and 7.
pub(crate) struct ValidatedRequestMeta {
    pub protocol_version: String,
}

/// Builds a `CacheableResult` object stamped with `resultType: "complete"`, `ttlMs`, `cacheScope`,
/// and `_meta.io.modelcontextprotocol/serverInfo`.
#[must_use]
pub(crate) fn build_cacheable_result(
    mut fields: JsonMap<String, JsonValue>,
    ttl_ms: u64,
    cache_scope: CacheScope,
) -> JsonValue {
    fields.insert("ttlMs".to_owned(), JsonValue::from(ttl_ms));
    fields.insert(
        "cacheScope".to_owned(),
        JsonValue::String(cache_scope.as_str().to_owned()),
    );
    build_complete_result(fields)
}

/// Builds a `Result` object stamped with `resultType: "complete"` and server `_meta`.
#[must_use]
pub(crate) fn build_complete_result(mut fields: JsonMap<String, JsonValue>) -> JsonValue {
    fields.insert(
        "resultType".to_owned(),
        JsonValue::String("complete".to_owned()),
    );
    fields.insert("_meta".to_owned(), build_server_info_meta());
    JsonValue::Object(fields)
}

/// Builds the MCP `2026-07-28` `DiscoverResult` returned by `server/discover`.
#[must_use]
pub(crate) fn build_discover_result() -> JsonValue {
    let mut fields = JsonMap::with_capacity(6);
    fields.insert(
        "supportedVersions".to_owned(),
        json!([MCP_PROTOCOL_VERSION]),
    );
    fields.insert(
        "capabilities".to_owned(),
        json!({
            "prompts": {},
            "resources": {},
            "tools": {}
        }),
    );
    fields.insert(
        "instructions".to_owned(),
        JsonValue::String(SERVER_INSTRUCTIONS.to_owned()),
    );
    build_cacheable_result(fields, STATIC_CACHE_TTL_MS, CacheScope::Public)
}

/// Recursively strips redundant `null` values (preserving explicit `"currentRevision": null`)
/// and empty `[]` arrays from object entries in compact MCP structured payloads.
pub(crate) fn compact_mcp_json(value: &mut JsonValue) {
    match value {
        JsonValue::Object(map) => {
            map.retain(|key, entry| {
                if key == "currentRevision" {
                    return true;
                }
                match entry {
                    JsonValue::Null => false,
                    JsonValue::Array(items) => !items.is_empty(),
                    _ => true,
                }
            });
            for entry in map.values_mut() {
                compact_mcp_json(entry);
            }
        }
        JsonValue::Array(items) => {
            for item in items {
                compact_mcp_json(item);
            }
        }
        _ => {}
    }
}

/// Appends an actionable MCP `2026-07-28` notice whenever legacy `initialize` fails validation.
#[must_use]
pub(crate) fn format_initialize_diagnostic<'a>(method: &str, message: &'a str) -> Cow<'a, str> {
    if method != "initialize" || message.contains(MCP_PROTOCOL_VERSION) {
        return Cow::Borrowed(message);
    }
    Cow::Owned(format!(
        "{message} Stratomicon supports stateless MCP protocol version {MCP_PROTOCOL_VERSION} only; legacy initialize handshakes are not supported."
    ))
}

/// Returns true iff `key` satisfies MCP `2026-07-28` `_meta` key syntax and byte bounds.
#[must_use]
pub(crate) fn is_valid_mcp_meta_key(key: &str) -> bool {
    if key.is_empty() || key.len() > MAX_MCP_META_KEY_BYTES {
        return false;
    }
    match key.split_once('/') {
        Some((prefix, name)) => {
            !name.contains('/') && is_valid_meta_prefix(prefix) && is_valid_meta_name(name)
        }
        None => is_valid_meta_name(key),
    }
}

/// Returns true iff `id` is a valid MCP `2026-07-28` `RequestId` (`string` or exact `i64`/`u64` integer).
#[must_use]
pub(crate) fn is_valid_request_id(id: &JsonValue) -> bool {
    match id {
        JsonValue::String(_) => true,
        JsonValue::Number(number) => number.is_i64() || number.is_u64(),
        JsonValue::Null | JsonValue::Bool(_) | JsonValue::Array(_) | JsonValue::Object(_) => false,
    }
}

/// Constructs a JSON-RPC 2.0 error response omitting `"id"` when `id` is `None`.
#[must_use]
pub(crate) fn jsonrpc_error(
    id: Option<JsonValue>,
    code: i64,
    message: &str,
    data: Option<JsonValue>,
) -> JsonValue {
    let mut error_body = JsonMap::with_capacity(if data.is_some() { 3 } else { 2 });
    error_body.insert("code".to_owned(), JsonValue::from(code));
    error_body.insert("message".to_owned(), JsonValue::String(message.to_owned()));
    if let Some(error_data) = data {
        error_body.insert("data".to_owned(), error_data);
    }

    let mut envelope = JsonMap::with_capacity(if id.is_some() { 3 } else { 2 });
    envelope.insert(
        "jsonrpc".to_owned(),
        JsonValue::String(JSONRPC_VERSION.to_owned()),
    );
    if let Some(request_id) = id {
        envelope.insert("id".to_owned(), request_id);
    }
    envelope.insert("error".to_owned(), JsonValue::Object(error_body));
    JsonValue::Object(envelope)
}

/// Constructs a JSON-RPC 2.0 success response payload moving `id` and `result` without cloning.
#[must_use]
pub(crate) fn jsonrpc_result(id: JsonValue, result: JsonValue) -> JsonValue {
    let mut envelope = JsonMap::with_capacity(3);
    envelope.insert(
        "jsonrpc".to_owned(),
        JsonValue::String(JSONRPC_VERSION.to_owned()),
    );
    envelope.insert("id".to_owned(), id);
    envelope.insert("result".to_owned(), result);
    JsonValue::Object(envelope)
}

/// Returns true when `method` requires an `Mcp-Name` HTTP header on `POST /mcp`.
#[must_use]
pub(crate) fn method_requires_mcp_name(method: &str) -> bool {
    matches!(method, "tools/call" | "resources/read" | "prompts/get")
}

/// Validates required and optional fields of `params._meta` (Step 5).
pub(crate) fn validate_request_meta(
    params: &JsonMap<String, JsonValue>,
) -> Result<ValidatedRequestMeta, &'static str> {
    let Some(JsonValue::Object(meta)) = params.get("_meta") else {
        return Err("Request params._meta must be a JSON object.");
    };
    if meta.len() > MAX_MCP_META_ENTRIES {
        return Err("Request params._meta exceeds the maximum permitted entry count.");
    }
    for key in meta.keys() {
        if !is_valid_mcp_meta_key(key) {
            return Err("Request params._meta contains a malformed key name.");
        }
    }

    let Some(JsonValue::String(protocol_version)) = meta.get(META_PROTOCOL_VERSION_KEY) else {
        return Err(
            "Request params._meta[\"io.modelcontextprotocol/protocolVersion\"] must be a string.",
        );
    };
    if !matches!(
        meta.get(META_CLIENT_CAPABILITIES_KEY),
        Some(JsonValue::Object(_))
    ) {
        return Err(
            "Request params._meta[\"io.modelcontextprotocol/clientCapabilities\"] must be an object.",
        );
    }
    if let Some(client_info) = meta.get(META_CLIENT_INFO_KEY) {
        validate_client_info(client_info)?;
    }
    if let Some(progress_token) = meta.get(META_PROGRESS_TOKEN_KEY) {
        if !matches!(progress_token, JsonValue::String(_) | JsonValue::Number(_)) {
            return Err("Request params._meta.progressToken must be a string or number.");
        }
    }

    Ok(ValidatedRequestMeta {
        protocol_version: protocol_version.clone(),
    })
}

/// Builds the `_meta` object containing `io.modelcontextprotocol/serverInfo`.
fn build_server_info_meta() -> JsonValue {
    json!({
        META_SERVER_INFO_KEY: {
            "name": SERVER_NAME,
            "title": SERVER_TITLE,
            "version": env!("CARGO_PKG_VERSION")
        }
    })
}

/// Extracts at most one plain ASCII MCP header value without Base64 sentinel decoding.
fn extract_plain_mcp_header(
    headers: &HeaderMap,
    lowercase_name: &str,
) -> Result<Option<String>, HeaderErrorKind> {
    let mut values = headers.get_all(lowercase_name).iter();
    let Some(first) = values.next() else {
        return Ok(None);
    };
    if values.next().is_some() {
        return Err(HeaderErrorKind::Duplicate);
    }
    let raw = first.as_bytes();
    if raw.len() > MAX_MCP_HEADER_VALUE_BYTES {
        return Err(HeaderErrorKind::ValueTooLarge);
    }
    if !is_valid_http_field_value(raw) {
        return Err(HeaderErrorKind::InvalidCharacters);
    }
    let text = std::str::from_utf8(raw).map_err(|_| HeaderErrorKind::InvalidCharacters)?;
    Ok(Some(trim_http_ows(text).to_owned()))
}

/// Extracts at most one `Mcp-Name` header value, decoding `=?base64?...?=` sentinels when present.
fn extract_sentinel_mcp_header(
    headers: &HeaderMap,
    lowercase_name: &str,
) -> Result<Option<String>, HeaderErrorKind> {
    let mut values = headers.get_all(lowercase_name).iter();
    let Some(first) = values.next() else {
        return Ok(None);
    };
    if values.next().is_some() {
        return Err(HeaderErrorKind::Duplicate);
    }
    let decoded = decode_base64_header_sentinel(first.as_bytes(), MAX_MCP_HEADER_VALUE_BYTES)
        .map_err(|error| match error {
            stratomicon_library::HeaderSentinelError::InvalidCharacters => {
                HeaderErrorKind::InvalidCharacters
            }
            stratomicon_library::HeaderSentinelError::MalformedSentinel => {
                HeaderErrorKind::MalformedSentinel
            }
            stratomicon_library::HeaderSentinelError::ValueTooLarge => {
                HeaderErrorKind::ValueTooLarge
            }
        })?;
    Ok(Some(decoded.into_owned()))
}

/// Scans any `Mcp-Param-*` headers and returns the first offending header name if oversized or invalid.
fn find_invalid_mcp_param_header(headers: &HeaderMap) -> Option<String> {
    for (name, value) in headers {
        let lower = name.as_str();
        if !lower.starts_with("mcp-param-") {
            continue;
        }
        if lower.len() > MAX_MCP_HEADER_NAME_BYTES {
            return Some(MCP_PARAM_HEADER_PLACEHOLDER.to_owned());
        }
        let raw = value.as_bytes();
        if raw.len() > MAX_MCP_HEADER_VALUE_BYTES || !is_valid_http_field_value(raw) {
            return Some(lower.to_owned());
        }
    }
    None
}

/// Validates the name segment of an MCP `_meta` key (`[A-Za-z0-9]` edges, `[A-Za-z0-9._-]` body).
fn is_valid_meta_name(name: &str) -> bool {
    let bytes = name.as_bytes();
    let (Some(&first), Some(&last)) = (bytes.first(), bytes.last()) else {
        return false;
    };
    if !first.is_ascii_alphanumeric() || !last.is_ascii_alphanumeric() {
        return false;
    }
    bytes
        .iter()
        .all(|&byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
}

/// Validates a dot-separated reverse-DNS `_meta` prefix before `/`.
fn is_valid_meta_prefix(prefix: &str) -> bool {
    if prefix.is_empty() {
        return false;
    }
    prefix.split('.').all(is_valid_meta_prefix_label)
}

/// Validates one lowercase label inside a `_meta` prefix (`[a-z]` start, `[a-z0-9]` end, `[a-z0-9-]` body).
fn is_valid_meta_prefix_label(label: &str) -> bool {
    let bytes = label.as_bytes();
    let (Some(&first), Some(&last)) = (bytes.first(), bytes.last()) else {
        return false;
    };
    if !first.is_ascii_lowercase() || !(last.is_ascii_lowercase() || last.is_ascii_digit()) {
        return false;
    }
    bytes
        .iter()
        .all(|&byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
}

/// Validates optional `io.modelcontextprotocol/clientInfo` object (`name` and `version` strings).
fn validate_client_info(value: &JsonValue) -> Result<(), &'static str> {
    let Some(object) = value.as_object() else {
        return Err(
            "Request params._meta[\"io.modelcontextprotocol/clientInfo\"] must be an object.",
        );
    };
    let has_name = matches!(object.get("name"), Some(JsonValue::String(_)));
    let has_version = matches!(object.get("version"), Some(JsonValue::String(_)));
    if !has_name || !has_version {
        return Err(
            "Request params._meta[\"io.modelcontextprotocol/clientInfo\"] requires string name and version.",
        );
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mcp_meta_key_validator_enforces_2026_07_28_prefix_and_name_grammar() {
        for valid in [
            "progressToken",
            "traceparent",
            "a",
            "A0",
            "io.modelcontextprotocol/protocolVersion",
            "io.modelcontextprotocol/clientCapabilities",
            "com.example-1.sub/my_key.v2-beta",
            "a.b/x",
        ] {
            assert!(
                is_valid_mcp_meta_key(valid),
                "expected valid _meta key `{valid}`"
            );
        }

        for invalid in [
            "",
            "/name",
            "prefix/",
            "io.modelcontextprotocol/a/b",
            "IO.modelcontextprotocol/key",
            "1abc/key",
            "abc-/key",
            "a..b/key",
            "-leading",
            "trailing-",
            ".leading",
            "bad key",
            "bad$key",
        ] {
            assert!(
                !is_valid_mcp_meta_key(invalid),
                "expected rejected _meta key `{invalid}`"
            );
        }
        let max_key = "a".repeat(MAX_MCP_META_KEY_BYTES);
        assert!(is_valid_mcp_meta_key(&max_key));
        let over_key = "a".repeat(MAX_MCP_META_KEY_BYTES + 1);
        assert!(!is_valid_mcp_meta_key(&over_key));
    }

    #[test]
    fn request_id_validator_accepts_strings_and_integers_only() {
        assert!(is_valid_request_id(&json!("req-1")));
        assert!(is_valid_request_id(&json!("")));
        assert!(is_valid_request_id(&json!(0)));
        assert!(is_valid_request_id(&json!(42)));
        assert!(is_valid_request_id(&json!(-7)));
        assert!(!is_valid_request_id(&JsonValue::Null));
        assert!(!is_valid_request_id(&json!(1.0)));
        assert!(!is_valid_request_id(&json!(1.5)));
        assert!(!is_valid_request_id(&json!(true)));
        assert!(!is_valid_request_id(&json!([])));
        assert!(!is_valid_request_id(&json!({})));
    }
}
