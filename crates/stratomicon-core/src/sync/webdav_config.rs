// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Validated `WebDAV` configuration, TLS enforcement, RFC 3986 path encoding/containment, and
//! secret-safe error sanitization for [`crate::WebDavRemote`].

use std::borrow::Cow;
use std::collections::BTreeMap;
use std::fmt::{Debug, Display, Formatter, Result as FmtResult};
use std::net::{Ipv4Addr, Ipv6Addr};

use stratomicon_library::{
    has_unsafe_relative_path_pattern, is_forbidden_control_or_bidi, is_valid_relative_path_segment,
    percent_decode_utf8, sanitize_single_line_label,
};

use crate::logging::sanitize_log_text;
use crate::secret_store::{CredentialStorageStatus, SecretString};
use crate::sync::remote::{
    is_allowed_shared_settings_remote_path, validate_remote_path, RemoteError,
    SHARED_VAULT_PLUGIN_SETTINGS_COLLECTION_PATH,
};

/// Default TCP/TLS connect timeout for `WebDAV` requests (`10` seconds).
pub const DEFAULT_WEBDAV_CONNECT_TIMEOUT_MS: u64 = 10_000;

/// Default bounded retry count for transient `WebDAV` failures (`423`, `429`, `503`, resets).
pub const DEFAULT_WEBDAV_MAX_RETRIES: usize = 3;

/// Default end-to-end request timeout for one `WebDAV` operation (`30` seconds).
pub const DEFAULT_WEBDAV_REQUEST_TIMEOUT_MS: u64 = 30_000;

/// Default initial exponential backoff delay in milliseconds between transient retries.
pub const DEFAULT_WEBDAV_RETRY_BASE_DELAY_MS: u64 = 200;

/// Default automatic sync polling interval in seconds (`5` minutes).
pub const DEFAULT_WEBDAV_SYNC_INTERVAL_SECONDS: u64 = 300;

/// Maximum permitted UTF-8 byte length for a normalized `WebDAV` base collection path.
pub const MAX_WEBDAV_BASE_PATH_BYTES: usize = 512;

/// Maximum permitted connect timeout in milliseconds (`2` minutes).
pub const MAX_WEBDAV_CONNECT_TIMEOUT_MS: u64 = 120_000;

/// Maximum permitted sanitized diagnostic message length for `WebDAV` errors.
pub const MAX_WEBDAV_ERROR_BYTES: usize = 384;

/// Maximum permitted end-to-end request timeout in milliseconds (`5` minutes).
pub const MAX_WEBDAV_REQUEST_TIMEOUT_MS: u64 = 300_000;

/// Upper cap on transient retry attempts per single `WebDAV` request.
pub const MAX_WEBDAV_RETRIES: usize = 5;

/// Upper cap on initial backoff delay in milliseconds.
pub const MAX_WEBDAV_RETRY_BASE_DELAY_MS: u64 = 10_000;

/// Maximum permitted automatic sync interval in seconds (`24` hours).
pub const MAX_WEBDAV_SYNC_INTERVAL_SECONDS: u64 = 86_400;

/// Maximum permitted UTF-8 byte length for a `WebDAV` endpoint URL.
pub const MAX_WEBDAV_URL_BYTES: usize = 2_048;

/// Maximum permitted UTF-8 byte length for a `WebDAV` username.
pub const MAX_WEBDAV_USERNAME_BYTES: usize = 256;

/// Minimum permitted connect timeout in milliseconds.
pub const MIN_WEBDAV_CONNECT_TIMEOUT_MS: u64 = 100;

/// Minimum permitted end-to-end request timeout in milliseconds.
pub const MIN_WEBDAV_REQUEST_TIMEOUT_MS: u64 = 200;

/// Minimum permitted automatic sync interval in seconds (`30` seconds).
pub const MIN_WEBDAV_SYNC_INTERVAL_SECONDS: u64 = 30;

/// Scheduling mode for vault `WebDAV` synchronization.
#[derive(Clone, Copy, Debug, Default, Eq, Hash, Ord, PartialEq, PartialOrd)]
pub enum WebDavSyncMode {
    /// Synchronization runs on a configured periodic interval when enabled.
    Interval,
    /// Synchronization runs only when triggered explicitly by the user.
    #[default]
    Manual,
}

impl WebDavSyncMode {
    /// Returns the canonical lowercase discriminator (`"manual"` or `"interval"`).
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Interval => "interval",
            Self::Manual => "manual",
        }
    }

    /// Parses a canonical lowercase mode token (`"manual"` or `"interval"`).
    #[must_use]
    pub fn from_str_name(raw: &str) -> Option<Self> {
        match raw.trim() {
            "interval" => Some(Self::Interval),
            "manual" => Some(Self::Manual),
            _ => None,
        }
    }
}

impl Display for WebDavSyncMode {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        formatter.write_str(self.as_str())
    }
}

/// Vault-local `WebDAV` synchronization configuration (strictly non-secret).
///
/// Stored in `tier vault_local` `config.nom` (`section "sync"`); credentials live separately in
/// [`crate::SyncCredentialProvider`]. [`Debug`] redacts any embedded URL userinfo credentials.
#[derive(Clone, Eq, PartialEq)]
pub struct WebDavConfig {
    /// Explicit opt-in permitting unencrypted `http://` ONLY for loopback or private LAN hosts.
    pub allow_insecure_local_http: bool,
    /// Normalized relative collection path beneath `endpoint_url` (empty for endpoint root).
    pub base_path: String,
    /// TCP/TLS connection timeout in milliseconds.
    pub connect_timeout_ms: u64,
    /// Whether `WebDAV` synchronization is enabled for the active vault.
    pub enabled: bool,
    /// Validated `WebDAV` endpoint URL (for example `https://cloud.example.com/dav`, zero userinfo).
    pub endpoint_url: String,
    /// Bounded retry attempts for transient `423`/`429`/`503`/transport errors.
    pub max_retries: usize,
    /// End-to-end HTTP request timeout in milliseconds.
    pub request_timeout_ms: u64,
    /// Initial exponential backoff base delay in milliseconds between transient retries.
    pub retry_base_delay_ms: u64,
    /// Automatic sync polling interval in seconds when `sync_mode == WebDavSyncMode::Interval`.
    pub sync_interval_seconds: u64,
    /// Scheduling mode (`manual` or `interval`).
    pub sync_mode: WebDavSyncMode,
    /// Optional non-secret `WebDAV` username.
    pub username: Option<String>,
}

impl WebDavConfig {
    /// Creates a [`WebDavConfig`] targeting `endpoint_url` with hardened defaults (TLS required).
    #[must_use]
    pub fn new(endpoint_url: impl Into<String>) -> Self {
        Self {
            allow_insecure_local_http: false,
            base_path: String::new(),
            connect_timeout_ms: DEFAULT_WEBDAV_CONNECT_TIMEOUT_MS,
            enabled: true,
            endpoint_url: endpoint_url.into(),
            max_retries: DEFAULT_WEBDAV_MAX_RETRIES,
            request_timeout_ms: DEFAULT_WEBDAV_REQUEST_TIMEOUT_MS,
            retry_base_delay_ms: DEFAULT_WEBDAV_RETRY_BASE_DELAY_MS,
            sync_interval_seconds: DEFAULT_WEBDAV_SYNC_INTERVAL_SECONDS,
            sync_mode: WebDavSyncMode::Manual,
            username: None,
        }
    }

    /// Validates this configuration and constructs a normalized [`ValidatedWebDavEndpoint`].
    ///
    /// # Errors
    ///
    /// Returns [`RemoteError::InvalidConfiguration`] when TLS policy, URL syntax, base path,
    /// username, or interval bounds fail validation.
    pub fn validate_endpoint(&self) -> Result<ValidatedWebDavEndpoint, RemoteError> {
        validate_webdav_username(self.username.as_deref())?;
        validate_sync_interval(self.sync_interval_seconds)?;
        let normalized_base = normalize_webdav_base_path(&self.base_path)?;
        let parsed =
            parse_and_validate_webdav_url(&self.endpoint_url, self.allow_insecure_local_http)?;
        Ok(ValidatedWebDavEndpoint {
            authority: parsed.authority,
            base_path: normalized_base,
            endpoint_path: parsed.endpoint_path,
            scheme: parsed.scheme,
        })
    }
}

impl Debug for WebDavConfig {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        formatter
            .debug_struct("WebDavConfig")
            .field("allow_insecure_local_http", &self.allow_insecure_local_http)
            .field("base_path", &self.base_path)
            .field("connect_timeout_ms", &self.connect_timeout_ms)
            .field("enabled", &self.enabled)
            .field("endpoint_url", &sanitize_url_for_debug(&self.endpoint_url))
            .field("max_retries", &self.max_retries)
            .field("request_timeout_ms", &self.request_timeout_ms)
            .field("retry_base_delay_ms", &self.retry_base_delay_ms)
            .field("sync_interval_seconds", &self.sync_interval_seconds)
            .field("sync_mode", &self.sync_mode)
            .field("username", &self.username)
            .finish()
    }
}

impl Default for WebDavConfig {
    fn default() -> Self {
        Self {
            allow_insecure_local_http: false,
            base_path: String::new(),
            connect_timeout_ms: DEFAULT_WEBDAV_CONNECT_TIMEOUT_MS,
            enabled: false,
            endpoint_url: String::new(),
            max_retries: DEFAULT_WEBDAV_MAX_RETRIES,
            request_timeout_ms: DEFAULT_WEBDAV_REQUEST_TIMEOUT_MS,
            retry_base_delay_ms: DEFAULT_WEBDAV_RETRY_BASE_DELAY_MS,
            sync_interval_seconds: DEFAULT_WEBDAV_SYNC_INTERVAL_SECONDS,
            sync_mode: WebDavSyncMode::Manual,
            username: None,
        }
    }
}

/// Result returned by [`crate::WebDavRemote::test_connection`] summarizing sanitized diagnostics.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct WebDavConnectionTestResult {
    /// True when the configured `base_path` collection currently exists on the server.
    pub base_collection_exists: bool,
    /// Normalized vault base collection path tested.
    pub base_path: String,
    /// Optional server `DAV` capability header (sanitized single line).
    pub dav_header: Option<String>,
    /// Sanitized endpoint URL (never contains userinfo or secrets).
    pub endpoint_url: String,
    /// Machine-readable error code when `ok` is `false`.
    pub error_code: Option<String>,
    /// HTTP status code observed from the server when a response was received.
    pub http_status: Option<u16>,
    /// Round-trip duration in milliseconds.
    pub latency_ms: u64,
    /// Sanitized Sentence-case human-readable summary.
    pub message: String,
    /// True when the `WebDAV` server responded cleanly with valid authentication and TLS.
    pub ok: bool,
}

impl WebDavConnectionTestResult {
    /// Populates structured non-secret diagnostic log fields for `sync.webdav.connection_test`.
    pub fn populate_log_fields(&self, fields: &mut BTreeMap<String, String>) {
        fields.insert("ok".to_owned(), self.ok.to_string());
        fields.insert("duration_ms".to_owned(), self.latency_ms.to_string());
        fields.insert(
            "base_collection_exists".to_owned(),
            self.base_collection_exists.to_string(),
        );
        if let Some(status) = self.http_status {
            fields.insert("status".to_owned(), status.to_string());
        }
        if let Some(code) = self.error_code.as_deref() {
            fields.insert("error_code".to_owned(), code.to_owned());
        }
    }
}

/// Request payload for updating vault-local `WebDAV` sync settings and optional credentials.
///
/// [`Debug`] always redacts `password` and `bearer_token`.
#[derive(Clone, Eq, PartialEq)]
pub struct ConfigureWebDavSyncRequest {
    /// Explicit opt-in allowing unencrypted `http://` only for loopback or private LAN hosts.
    pub allow_insecure_local_http: bool,
    /// Relative collection path inside the endpoint dedicated to this vault (empty = root).
    pub base_path: String,
    /// Optional HTTP Bearer token stored exclusively in the runtime credential provider.
    pub bearer_token: Option<String>,
    /// When `true`, removes any stored password or bearer token for this vault.
    pub clear_credentials: bool,
    /// Whether `WebDAV` synchronization is enabled for the active vault.
    pub enabled: bool,
    /// Optional HTTP Basic password stored exclusively in the runtime credential provider.
    pub password: Option<String>,
    /// Periodic synchronization interval in seconds (`30..=86400`).
    pub sync_interval_seconds: u64,
    /// Synchronization trigger mode (`manual` or `interval`).
    pub sync_mode: WebDavSyncMode,
    /// `WebDAV` endpoint URL (`https://...`, or loopback/LAN `http://...` when explicitly opted in).
    pub url: String,
    /// Optional non-secret username stored in `vault_local` `config.nom`.
    pub username: String,
}

impl Debug for ConfigureWebDavSyncRequest {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        formatter
            .debug_struct("ConfigureWebDavSyncRequest")
            .field("allow_insecure_local_http", &self.allow_insecure_local_http)
            .field("base_path", &self.base_path)
            .field(
                "bearer_token",
                &self.bearer_token.as_ref().map(|_| "[REDACTED]"),
            )
            .field("clear_credentials", &self.clear_credentials)
            .field("enabled", &self.enabled)
            .field("password", &self.password.as_ref().map(|_| "[REDACTED]"))
            .field("sync_interval_seconds", &self.sync_interval_seconds)
            .field("sync_mode", &self.sync_mode)
            .field("url", &sanitize_url_for_debug(&self.url))
            .field("username", &self.username)
            .finish()
    }
}

/// Sanitized snapshot of the active vault's `WebDAV` configuration (never exposing secrets).
///
/// [`Debug`] also redacts any embedded URL userinfo credentials.
#[derive(Clone, Eq, PartialEq)]
pub struct WebDavSyncConfigSnapshot {
    /// Explicit opt-in allowing unencrypted `http://` only for loopback or private LAN hosts.
    pub allow_insecure_local_http: bool,
    /// Normalized relative vault base collection path inside the `WebDAV` endpoint.
    pub base_path: String,
    /// True when a non-empty `WebDAV` endpoint URL is configured.
    pub configured: bool,
    /// Non-secret backend and fallback status for stored `WebDAV` credentials.
    pub credential_storage: CredentialStorageStatus,
    /// True when `WebDAV` synchronization is enabled for the active vault.
    pub enabled: bool,
    /// True when credentials are available in the active credential provider or environment.
    pub has_credentials: bool,
    /// Configured periodic synchronization interval in seconds (`30..=86400`).
    pub sync_interval_seconds: u64,
    /// Configured synchronization trigger mode (`manual` or `interval`).
    pub sync_mode: WebDavSyncMode,
    /// Sanitized `WebDAV` endpoint URL (empty when unconfigured).
    pub url: String,
    /// Non-secret `WebDAV` username (empty when unset).
    pub username: String,
}

impl Debug for WebDavSyncConfigSnapshot {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        formatter
            .debug_struct("WebDavSyncConfigSnapshot")
            .field("allow_insecure_local_http", &self.allow_insecure_local_http)
            .field("base_path", &self.base_path)
            .field("configured", &self.configured)
            .field("credential_storage", &self.credential_storage)
            .field("enabled", &self.enabled)
            .field("has_credentials", &self.has_credentials)
            .field("sync_interval_seconds", &self.sync_interval_seconds)
            .field("sync_mode", &self.sync_mode)
            .field("url", &sanitize_url_for_debug(&self.url))
            .field("username", &self.username)
            .finish()
    }
}

/// Request payload for non-mutating `WebDAV` connection tests with optional unsaved overrides.
///
/// [`Debug`] always redacts `password` and `bearer_token`.
#[derive(Clone, Default, Eq, PartialEq)]
pub struct TestWebDavConnectionRequest {
    /// Optional override for local/LAN `http://` opt-in.
    pub allow_insecure_local_http: Option<bool>,
    /// Optional override for vault base collection path.
    pub base_path: Option<String>,
    /// Optional transient HTTP Bearer token for this test probe only.
    pub bearer_token: Option<String>,
    /// Optional transient HTTP Basic password for this test probe only.
    pub password: Option<String>,
    /// Optional override for the `WebDAV` endpoint URL.
    pub url: Option<String>,
    /// Optional override for the `WebDAV` username.
    pub username: Option<String>,
}

impl Debug for TestWebDavConnectionRequest {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        formatter
            .debug_struct("TestWebDavConnectionRequest")
            .field("allow_insecure_local_http", &self.allow_insecure_local_http)
            .field("base_path", &self.base_path)
            .field(
                "bearer_token",
                &self.bearer_token.as_ref().map(|_| "[REDACTED]"),
            )
            .field("password", &self.password.as_ref().map(|_| "[REDACTED]"))
            .field("url", &self.url.as_deref().map(sanitize_url_for_debug))
            .field("username", &self.username)
            .finish()
    }
}

/// Normalized, security-verified `WebDAV` endpoint origin and root collection path.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ValidatedWebDavEndpoint {
    authority: String,
    base_path: String,
    endpoint_path: String,
    scheme: String,
}

impl ValidatedWebDavEndpoint {
    /// Returns the normalized relative vault base path (empty for endpoint root).
    #[must_use]
    pub fn base_path(&self) -> &str {
        self.base_path.as_str()
    }

    /// Builds the percent-encoded URL for a vault-relative collection (ending with `/`).
    ///
    /// # Errors
    ///
    /// Returns [`RemoteError::InvalidPath`] when `relative_collection` contains traversal or
    /// hidden/unsafe segments.
    pub fn collection_url(&self, relative_collection: &str) -> Result<String, RemoteError> {
        let trimmed = relative_collection.trim_matches('/');
        if trimmed.is_empty() {
            return Ok(self.root_collection_url());
        }
        validate_webdav_collection_segments(trimmed)?;
        let encoded_root = self.encoded_vault_root_path();
        let encoded_sub = encode_relative_path_segments(trimmed);
        Ok(format!(
            "{}://{}{encoded_root}/{encoded_sub}/",
            self.scheme, self.authority
        ))
    }

    /// Returns the endpoint origin + endpoint path without `base_path` (no trailing slash).
    #[must_use]
    pub fn endpoint_url(&self) -> String {
        format_canonical_webdav_url(&self.scheme, &self.authority, &self.endpoint_path)
    }

    /// Builds the percent-encoded URL for a vault-relative object path, rejecting traversal and
    /// hidden metadata paths (`.stratomicon/`).
    ///
    /// # Errors
    ///
    /// Returns [`RemoteError::InvalidPath`] when `relative_path` violates path safety or targets
    /// local metadata under `.stratomicon/`.
    pub fn object_url(&self, relative_path: &str) -> Result<String, RemoteError> {
        let normalized = validate_webdav_object_path(relative_path)?;
        let encoded_root = self.encoded_vault_root_path();
        let encoded_rel = encode_relative_path_segments(&normalized);
        Ok(format!(
            "{}://{}{encoded_root}/{encoded_rel}",
            self.scheme, self.authority
        ))
    }

    /// Builds the ordered list of parent collection URLs (from `base_path` downward) required
    /// before uploading an object at `relative_path`.
    ///
    /// # Errors
    ///
    /// Returns [`RemoteError::InvalidPath`] when `relative_path` is unsafe.
    pub fn parent_collection_urls(&self, relative_path: &str) -> Result<Vec<String>, RemoteError> {
        let normalized = validate_webdav_object_path(relative_path)?;
        let mut urls = Vec::new();
        let mut prefix = String::new();
        if !self.endpoint_path.is_empty() {
            prefix.push('/');
            prefix.push_str(&encode_relative_path_segments(
                self.endpoint_path.trim_start_matches('/'),
            ));
        }

        if !self.base_path.is_empty() {
            for segment in self.base_path.split('/') {
                prefix.push('/');
                prefix.push_str(&percent_encode_segment(segment));
                urls.push(format!("{}://{}{prefix}/", self.scheme, self.authority));
            }
        }

        let segments: Vec<&str> = normalized.split('/').collect();
        if segments.len() > 1 {
            for segment in &segments[..segments.len() - 1] {
                prefix.push('/');
                prefix.push_str(&percent_encode_segment(segment));
                urls.push(format!("{}://{}{prefix}/", self.scheme, self.authority));
            }
        }
        Ok(urls)
    }

    /// Resolves a raw `PROPFIND` `<href>` into a vault-relative path, enforcing strict origin
    /// and root-collection containment.
    ///
    /// Returns `Ok(None)` when `href` refers to the root collection itself.
    ///
    /// # Errors
    ///
    /// Returns [`RemoteError::InvalidPath`] when `href` points outside the configured origin or
    /// vault base path, contains traversal segments, or fails UTF-8 percent-decoding.
    pub fn relative_path_from_href(&self, raw_href: &str) -> Result<Option<String>, RemoteError> {
        let trimmed = raw_href.trim();
        if trimmed.is_empty() || trimmed.chars().any(is_forbidden_control_or_bidi) {
            return Err(RemoteError::InvalidPath {
                reason: "PROPFIND href is empty or contains forbidden control characters"
                    .to_owned(),
            });
        }
        let raw_path = strip_href_origin_if_present(trimmed, &self.scheme, &self.authority)?;
        if raw_path.contains('?') || raw_path.contains('#') {
            return Err(RemoteError::InvalidPath {
                reason: "PROPFIND href must not contain query or fragment components".to_owned(),
            });
        }
        if contains_forbidden_encoded_delimiter(raw_path) {
            return Err(RemoteError::InvalidPath {
                reason: "PROPFIND href contains forbidden encoded path delimiters".to_owned(),
            });
        }
        let decoded = percent_decode_utf8(raw_path).map_err(|_| RemoteError::InvalidPath {
            reason: "PROPFIND href failed UTF-8 percent-decoding".to_owned(),
        })?;
        if decoded.contains('\\') || decoded.chars().any(is_forbidden_control_or_bidi) {
            return Err(RemoteError::InvalidPath {
                reason: "PROPFIND href contains forbidden separators or control characters"
                    .to_owned(),
            });
        }
        let normalized_href = decoded.trim_end_matches('/');
        let root_decoded = self.decoded_vault_root_path();

        if normalized_href == root_decoded
            || (root_decoded.is_empty() && normalized_href.is_empty())
        {
            return Ok(None);
        }

        let suffix = if root_decoded.is_empty() {
            normalized_href
                .strip_prefix('/')
                .ok_or_else(|| RemoteError::InvalidPath {
                    reason: "PROPFIND href path must be absolute".to_owned(),
                })?
        } else {
            let Some(after_root) = normalized_href.strip_prefix(root_decoded.as_str()) else {
                return Err(RemoteError::InvalidPath {
                    reason: "PROPFIND href escaped configured WebDAV vault base path".to_owned(),
                });
            };
            after_root
                .strip_prefix('/')
                .ok_or_else(|| RemoteError::InvalidPath {
                    reason: "PROPFIND href escaped configured WebDAV vault base path".to_owned(),
                })?
        };

        if suffix.is_empty() {
            return Ok(None);
        }
        if suffix
            .split('/')
            .any(|seg| seg.is_empty() || seg == "." || seg == "..")
        {
            return Err(RemoteError::InvalidPath {
                reason: "PROPFIND href contains traversal or empty path segments".to_owned(),
            });
        }
        Ok(Some(suffix.to_owned()))
    }

    /// Returns the percent-encoded URL for `.stratomicon/settings/plugins/` ending with `/`.
    #[must_use]
    pub(crate) fn shared_plugin_settings_collection_url(&self) -> String {
        let encoded_root = self.encoded_vault_root_path();
        let encoded_rel =
            encode_relative_path_segments(SHARED_VAULT_PLUGIN_SETTINGS_COLLECTION_PATH);
        format!(
            "{}://{}{encoded_root}/{encoded_rel}/",
            self.scheme, self.authority
        )
    }

    /// Returns the percent-encoded vault root collection URL ending with `/`.
    #[must_use]
    pub fn root_collection_url(&self) -> String {
        let encoded_root = self.encoded_vault_root_path();
        format!("{}://{}{encoded_root}/", self.scheme, self.authority)
    }

    /// Returns the percent-encoded vault root URL without trailing slash.
    #[must_use]
    pub fn root_url(&self) -> String {
        let encoded_root = self.encoded_vault_root_path();
        if encoded_root.is_empty() {
            format!("{}://{}", self.scheme, self.authority)
        } else {
            format!("{}://{}{encoded_root}", self.scheme, self.authority)
        }
    }

    /// Returns `true` when `self` and `other` share the exact same normalized `(scheme, host, port)`
    /// origin (honoring case-insensitive hostnames, canonical IPv6 addresses, and default ports).
    #[must_use]
    pub fn same_origin(&self, other: &Self) -> bool {
        self.scheme == other.scheme
            && authorities_match(&self.authority, &other.authority, &self.scheme)
    }

    /// Returns the decoded normalized vault root path (leading `/`, no trailing `/`, or `""`).
    fn decoded_vault_root_path(&self) -> String {
        match (self.endpoint_path.is_empty(), self.base_path.is_empty()) {
            (true, true) => String::new(),
            (false, true) => self.endpoint_path.clone(),
            (true, false) => format!("/{}", self.base_path),
            (false, false) => format!("{}/{}", self.endpoint_path, self.base_path),
        }
    }

    /// Returns the percent-encoded vault root path (leading `/` when non-empty, no trailing `/`).
    fn encoded_vault_root_path(&self) -> String {
        let decoded = self.decoded_vault_root_path();
        let trimmed = decoded.trim_start_matches('/');
        if trimmed.is_empty() {
            String::new()
        } else {
            format!("/{}", encode_relative_path_segments(trimmed))
        }
    }
}

/// Parsed URL components before joining with `base_path`.
struct ParsedWebDavUrl {
    authority: String,
    endpoint_path: String,
    scheme: String,
}

/// Validates and normalizes a `WebDAV` base collection path (may be empty for endpoint root).
///
/// # Errors
///
/// Returns [`RemoteError::InvalidConfiguration`] when the path exceeds bounds, contains traversal
/// (`..` / `.`), backslashes, hidden metadata segments, or forbidden control characters.
pub fn normalize_webdav_base_path(raw: &str) -> Result<String, RemoteError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == "/" {
        return Ok(String::new());
    }
    if trimmed.len() > MAX_WEBDAV_BASE_PATH_BYTES {
        return Err(RemoteError::InvalidConfiguration {
            reason: format!("WebDAV base path exceeds {MAX_WEBDAV_BASE_PATH_BYTES} bytes."),
        });
    }
    if trimmed.contains('\\')
        || trimmed.contains('?')
        || trimmed.contains('#')
        || trimmed.chars().any(is_forbidden_control_or_bidi)
    {
        return Err(RemoteError::InvalidConfiguration {
            reason: "WebDAV base path contains forbidden characters or separators.".to_owned(),
        });
    }
    let stripped = trimmed.trim_matches('/');
    if stripped.is_empty() {
        return Ok(String::new());
    }
    let mut segments = Vec::new();
    for segment in stripped.split('/') {
        if segment.is_empty()
            || segment == "."
            || segment == ".."
            || !is_valid_relative_path_segment(segment)
        {
            return Err(RemoteError::InvalidConfiguration {
                reason: "WebDAV base path contains empty, hidden, or traversal segments."
                    .to_owned(),
            });
        }
        segments.push(segment);
    }
    Ok(segments.join("/"))
}

/// Sanitizes an arbitrary transport error string by redacting registered secrets, credentials,
/// tokens, URL userinfo, and control/BiDi characters into one bounded single-line string.
#[must_use]
pub fn sanitize_webdav_error_text(raw: &str, secrets: &[String]) -> String {
    let redacted = sanitize_log_text(raw, secrets);
    let cleaned = sanitize_single_line_label(&redacted, MAX_WEBDAV_ERROR_BYTES);
    if cleaned.is_empty() {
        "WebDAV transport operation failed.".to_owned()
    } else {
        cleaned
    }
}

/// Sanitizes an arbitrary transport error string against wipe-on-drop [`SecretString`] tokens
/// without allocating unwiped `String` copies of registered secrets.
#[must_use]
pub(crate) fn sanitize_webdav_error_text_with_secrets(
    raw: &str,
    secrets: &[SecretString],
) -> String {
    let mut pre_redacted = Cow::Borrowed(raw);
    for secret in secrets {
        let needle = secret.expose_str();
        if !needle.is_empty() && pre_redacted.contains(needle) {
            pre_redacted = Cow::Owned(pre_redacted.replace(needle, "[REDACTED]"));
        }
    }
    let redacted = sanitize_log_text(pre_redacted.as_ref(), &[]);
    let cleaned = sanitize_single_line_label(&redacted, MAX_WEBDAV_ERROR_BYTES);
    if cleaned.is_empty() {
        "WebDAV transport operation failed.".to_owned()
    } else {
        cleaned
    }
}

/// Validates a `WebDAV` endpoint URL, enforcing HTTPS by default and rejecting userinfo, queries,
/// fragments, traversal segments, and non-local plaintext HTTP.
///
/// # Errors
///
/// Returns [`RemoteError::InvalidConfiguration`] on any policy or syntax violation.
pub fn validate_webdav_url(
    raw_url: &str,
    allow_insecure_local_http: bool,
) -> Result<String, RemoteError> {
    let parsed = parse_and_validate_webdav_url(raw_url, allow_insecure_local_http)?;
    Ok(format_canonical_webdav_url(
        &parsed.scheme,
        &parsed.authority,
        &parsed.endpoint_path,
    ))
}

/// Validates a vault-relative `WebDAV` object path, strictly excluding hidden metadata paths
/// EXCEPT allowlisted synced vault settings files (`.stratomicon/settings.nom` and
/// `.stratomicon/settings/plugins/<plugin_id>.nom`).
///
/// # Errors
///
/// Returns [`RemoteError::InvalidPath`] when the path is unsafe or hidden.
pub fn validate_webdav_object_path(raw_path: &str) -> Result<String, RemoteError> {
    if is_allowed_shared_settings_remote_path(raw_path) {
        return Ok(raw_path.to_owned());
    }
    if raw_path.starts_with(".stratomicon/")
        || raw_path == ".stratomicon"
        || raw_path.split('/').any(|segment| segment.starts_with('.'))
    {
        return Err(RemoteError::InvalidPath {
            reason: "local metadata and hidden paths are excluded from WebDAV sync".to_owned(),
        });
    }
    validate_remote_path(raw_path)
}

/// Validates `WebDAV` sync interval bounds (`30..=86_400` seconds).
///
/// # Errors
///
/// Returns [`RemoteError::InvalidConfiguration`] when `interval_seconds` is out of range.
pub fn validate_sync_interval(interval_seconds: u64) -> Result<(), RemoteError> {
    if !(MIN_WEBDAV_SYNC_INTERVAL_SECONDS..=MAX_WEBDAV_SYNC_INTERVAL_SECONDS)
        .contains(&interval_seconds)
    {
        return Err(RemoteError::InvalidConfiguration {
            reason: format!(
                "WebDAV sync interval must be between {MIN_WEBDAV_SYNC_INTERVAL_SECONDS} and {MAX_WEBDAV_SYNC_INTERVAL_SECONDS} seconds."
            ),
        });
    }
    Ok(())
}

/// Validates an optional `WebDAV` username against length and control characters.
///
/// # Errors
///
/// Returns [`RemoteError::InvalidConfiguration`] when invalid.
pub fn validate_webdav_username(username: Option<&str>) -> Result<(), RemoteError> {
    let Some(raw) = username else {
        return Ok(());
    };
    if raw.len() > MAX_WEBDAV_USERNAME_BYTES
        || raw.contains(':')
        || raw.chars().any(is_forbidden_control_or_bidi)
    {
        return Err(RemoteError::InvalidConfiguration {
            reason: "WebDAV username contains forbidden characters or exceeds length limit."
                .to_owned(),
        });
    }
    Ok(())
}

/// Returns `true` when `left_url` and `right_url` both validate under their respective HTTP
/// policies and share the exact same normalized `(scheme, host, port)` origin.
#[must_use]
pub(crate) fn webdav_urls_share_origin(
    left_url: &str,
    left_allow_insecure_local_http: bool,
    right_url: &str,
    right_allow_insecure_local_http: bool,
) -> bool {
    let (Ok(left), Ok(right)) = (
        parse_and_validate_webdav_url(left_url, left_allow_insecure_local_http),
        parse_and_validate_webdav_url(right_url, right_allow_insecure_local_http),
    ) else {
        return false;
    };
    left.scheme == right.scheme
        && authorities_match(&left.authority, &right.authority, &left.scheme)
}

/// Returns `true` when `raw_path` contains percent-encoded `/`, `\`, or NUL (`%2F`, `%5C`, `%00`).
fn contains_forbidden_encoded_delimiter(raw_path: &str) -> bool {
    let bytes = raw_path.as_bytes();
    let mut index = 0;
    while index + 2 < bytes.len() {
        if bytes[index] == b'%' {
            let high = bytes[index + 1].to_ascii_lowercase();
            let low = bytes[index + 2].to_ascii_lowercase();
            if matches!((high, low), (b'2', b'f') | (b'5', b'c') | (b'0', b'0')) {
                return true;
            }
        }
        index += 1;
    }
    false
}

/// Percent-encodes each `/`-separated relative path segment using RFC 3986 unreserved characters.
fn encode_relative_path_segments(relative_path: &str) -> String {
    let mut encoded = String::with_capacity(relative_path.len() + 16);
    for (index, segment) in relative_path.split('/').enumerate() {
        if index > 0 {
            encoded.push('/');
        }
        encoded.push_str(&percent_encode_segment(segment));
    }
    encoded
}

/// Extracts `(host_without_brackets, optional_port)` from a validated authority token.
fn extract_host_from_authority(authority: &str) -> Result<String, RemoteError> {
    if authority.is_empty() || authority.contains('@') {
        return Err(RemoteError::InvalidConfiguration {
            reason: "WebDAV URL must not contain embedded userinfo credentials.".to_owned(),
        });
    }
    if let Some(after_open) = authority.strip_prefix('[') {
        let Some((ipv6_host, tail)) = after_open.split_once(']') else {
            return Err(RemoteError::InvalidConfiguration {
                reason: "WebDAV URL contains a malformed IPv6 host literal.".to_owned(),
            });
        };
        if ipv6_host.parse::<Ipv6Addr>().is_err() {
            return Err(RemoteError::InvalidConfiguration {
                reason: "WebDAV URL contains an invalid IPv6 address.".to_owned(),
            });
        }
        if !tail.is_empty() {
            validate_port_suffix(tail)?;
        }
        return Ok(ipv6_host.to_ascii_lowercase());
    }

    let (host, port_suffix) = match authority.rsplit_once(':') {
        Some((h, p)) => (h, Some(p)),
        None => (authority, None),
    };
    if host.is_empty()
        || host.contains(':')
        || host.starts_with('.')
        || host.ends_with('.')
        || !host
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.'))
    {
        return Err(RemoteError::InvalidConfiguration {
            reason: "WebDAV URL contains an invalid hostname.".to_owned(),
        });
    }
    if let Some(port_text) = port_suffix {
        validate_port_suffix(&format!(":{port_text}"))?;
    }
    Ok(host.to_ascii_lowercase())
}

/// Formats a validated `(scheme, authority, decoded_endpoint_path)` tuple into its canonical
/// percent-encoded `WebDAV` endpoint URL (no trailing slash).
fn format_canonical_webdav_url(scheme: &str, authority: &str, endpoint_path: &str) -> String {
    if endpoint_path.is_empty() {
        format!("{scheme}://{authority}")
    } else {
        let encoded_path = encode_relative_path_segments(endpoint_path.trim_start_matches('/'));
        format!("{scheme}://{authority}/{encoded_path}")
    }
}

/// Returns `true` when `host` is loopback (`127.0.0.0/8`, `::1`, `localhost`) or a private RFC 1918 /
/// RFC 4193 / link-local / `.local` LAN host permitted for explicit `allow_insecure_local_http`.
fn is_local_or_lan_host(host: &str) -> bool {
    if host.eq_ignore_ascii_case("localhost")
        || host.rsplit_once('.').is_some_and(|(_, tld)| {
            tld.eq_ignore_ascii_case("local") || tld.eq_ignore_ascii_case("localhost")
        })
    {
        return true;
    }
    if let Ok(ipv4) = host.parse::<Ipv4Addr>() {
        return ipv4.is_loopback() || ipv4.is_private() || ipv4.is_link_local();
    }
    if let Ok(ipv6) = host.parse::<Ipv6Addr>() {
        return ipv6.is_loopback() || is_private_or_link_local_ipv6(ipv6);
    }
    false
}

/// Returns `true` when `ipv6` is unique-local (`fc00::/7`) or link-local (`fe80::/10`).
const fn is_private_or_link_local_ipv6(ipv6: Ipv6Addr) -> bool {
    let first_segment = ipv6.segments()[0];
    (first_segment & 0xfe00) == 0xfc00 || (first_segment & 0xffc0) == 0xfe80
}

/// Parses and validates a `WebDAV` endpoint URL with strict TLS and traversal enforcement.
fn parse_and_validate_webdav_url(
    raw_url: &str,
    allow_insecure_local_http: bool,
) -> Result<ParsedWebDavUrl, RemoteError> {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() {
        return Err(RemoteError::InvalidConfiguration {
            reason: "WebDAV endpoint URL must not be empty.".to_owned(),
        });
    }
    if trimmed.len() > MAX_WEBDAV_URL_BYTES {
        return Err(RemoteError::InvalidConfiguration {
            reason: format!("WebDAV endpoint URL exceeds {MAX_WEBDAV_URL_BYTES} bytes."),
        });
    }
    if trimmed
        .chars()
        .any(|ch| ch.is_whitespace() || is_forbidden_control_or_bidi(ch))
    {
        return Err(RemoteError::InvalidConfiguration {
            reason: "WebDAV endpoint URL contains forbidden whitespace or control characters."
                .to_owned(),
        });
    }
    if trimmed.contains('?') || trimmed.contains('#') || trimmed.contains('\\') {
        return Err(RemoteError::InvalidConfiguration {
            reason:
                "WebDAV endpoint URL must not contain query strings, fragments, or backslashes."
                    .to_owned(),
        });
    }

    let Some((raw_scheme, rest)) = trimmed.split_once("://") else {
        return Err(RemoteError::InvalidConfiguration {
            reason: "WebDAV endpoint URL must use https:// (or opt-in local http://).".to_owned(),
        });
    };
    let scheme = raw_scheme.to_ascii_lowercase();
    if scheme != "https" && scheme != "http" {
        return Err(RemoteError::InvalidConfiguration {
            reason: "WebDAV endpoint URL scheme must be https or http.".to_owned(),
        });
    }

    let (authority, raw_path) = match rest.find('/') {
        Some(slash_index) => (&rest[..slash_index], &rest[slash_index..]),
        None => (rest, ""),
    };
    let host = extract_host_from_authority(authority)?;
    if scheme == "http" {
        if !allow_insecure_local_http {
            return Err(RemoteError::InvalidConfiguration {
                reason: "Plaintext http:// WebDAV endpoints require explicit allow_insecure_local_http opt-in."
                    .to_owned(),
            });
        }
        if !is_local_or_lan_host(&host) {
            return Err(RemoteError::InvalidConfiguration {
                reason: "Insecure http:// opt-in is restricted to localhost and private LAN hosts; remote hosts require https://."
                    .to_owned(),
            });
        }
    }

    let normalized_path = validate_endpoint_url_path(raw_path)?;
    let canonical_url = format_canonical_webdav_url(&scheme, authority, &normalized_path);
    if canonical_url.len() > MAX_WEBDAV_URL_BYTES {
        return Err(RemoteError::InvalidConfiguration {
            reason: format!("WebDAV endpoint URL exceeds {MAX_WEBDAV_URL_BYTES} bytes."),
        });
    }
    Ok(ParsedWebDavUrl {
        authority: authority.to_owned(),
        endpoint_path: normalized_path,
        scheme,
    })
}

/// Percent-encodes one UTF-8 path segment using RFC 3986 unreserved characters (`ALPHA`/`DIGIT`/`-`/`._~`).
fn percent_encode_segment(segment: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut output = String::with_capacity(segment.len());
    for byte in segment.bytes() {
        let is_unreserved =
            byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~');
        if is_unreserved {
            output.push(char::from(byte));
        } else {
            output.push('%');
            output.push(char::from(HEX[usize::from(byte >> 4)]));
            output.push(char::from(HEX[usize::from(byte & 0x0f)]));
        }
    }
    output
}

/// Redacts embedded userinfo credentials before the first path/query/fragment boundary in a single URL.
fn redact_single_url_userinfo(raw_url: &str) -> String {
    let Some((scheme, rest)) = raw_url.split_once("://") else {
        return raw_url.to_owned();
    };
    let authority_end = rest
        .bytes()
        .position(|byte| matches!(byte, b'/' | b'?' | b'#'))
        .unwrap_or(rest.len());
    let authority = &rest[..authority_end];
    let Some(at_index) = authority.rfind('@') else {
        return raw_url.to_owned();
    };
    let userinfo = &authority[..at_index];
    let host_and_tail = &rest[at_index + 1..];
    match userinfo.split_once(':') {
        Some((username, _)) => format!("{scheme}://{username}:[REDACTED]@{host_and_tail}"),
        None => format!("{scheme}://[REDACTED]@{host_and_tail}"),
    }
}

/// Sanitizes an arbitrary or unvalidated `WebDAV` URL for [`Debug`] output without masking empty values.
fn sanitize_url_for_debug(raw_url: &str) -> String {
    if raw_url.is_empty() {
        return String::new();
    }
    let userinfo_redacted = redact_single_url_userinfo(raw_url);
    let redacted = sanitize_log_text(&userinfo_redacted, &[]);
    sanitize_single_line_label(&redacted, MAX_WEBDAV_ERROR_BYTES)
}

/// Strips a matching `<scheme>://<authority>` prefix from an absolute `PROPFIND` `<href>`.
fn strip_href_origin_if_present<'a>(
    href: &'a str,
    expected_scheme: &str,
    expected_authority: &str,
) -> Result<&'a str, RemoteError> {
    let Some((raw_scheme, rest)) = href.split_once("://") else {
        if !href.starts_with('/') {
            return Err(RemoteError::InvalidPath {
                reason: "PROPFIND href must be an absolute path or matching origin URL".to_owned(),
            });
        }
        return Ok(href);
    };
    if !raw_scheme.eq_ignore_ascii_case(expected_scheme) {
        return Err(RemoteError::InvalidPath {
            reason: "PROPFIND href scheme mismatched configured WebDAV origin".to_owned(),
        });
    }
    let (authority, path) = match rest.find('/') {
        Some(index) => (&rest[..index], &rest[index..]),
        None => (rest, "/"),
    };
    if !authorities_match(authority, expected_authority, expected_scheme) {
        return Err(RemoteError::InvalidPath {
            reason: "PROPFIND href origin mismatched configured WebDAV host".to_owned(),
        });
    }
    Ok(path)
}

/// Compares two HTTP(S) authorities case-insensitively while honoring default ports (`80`/`443`).
fn authorities_match(left: &str, right: &str, scheme: &str) -> bool {
    let default_port = if scheme == "https" {
        Some("443")
    } else {
        Some("80")
    };
    normalize_authority_for_match(left, default_port)
        == normalize_authority_for_match(right, default_port)
}

/// Normalizes an authority string for origin matching by lowercasing, canonicalizing IPv6
/// literals, and stripping default ports (`80`/`443`).
fn normalize_authority_for_match(authority: &str, default_port: Option<&str>) -> String {
    let lower = authority.to_ascii_lowercase();
    let without_default_port = default_port
        .and_then(|port| {
            let suffix = format!(":{port}");
            lower
                .strip_suffix(&suffix)
                .filter(|stripped| !stripped.contains(':') || stripped.ends_with(']'))
        })
        .unwrap_or(lower.as_str());

    if let Some(after_open) = without_default_port.strip_prefix('[') {
        if let Some((ipv6_text, tail)) = after_open.split_once(']') {
            if let Ok(ipv6) = ipv6_text.parse::<Ipv6Addr>() {
                return format!("[{ipv6}]{tail}");
            }
        }
    }
    without_default_port.to_owned()
}

/// Validates an optional `:port` suffix (`1..=65535`).
fn validate_port_suffix(port_suffix: &str) -> Result<(), RemoteError> {
    let Some(port_text) = port_suffix.strip_prefix(':') else {
        return Err(RemoteError::InvalidConfiguration {
            reason: "WebDAV URL contains an invalid port suffix.".to_owned(),
        });
    };
    if port_text.is_empty()
        || port_text.starts_with('0')
        || !port_text.bytes().all(|b| b.is_ascii_digit())
    {
        return Err(RemoteError::InvalidConfiguration {
            reason: "WebDAV URL contains an invalid port number.".to_owned(),
        });
    }
    let port = port_text
        .parse::<u16>()
        .map_err(|_| RemoteError::InvalidConfiguration {
            reason: "WebDAV URL port number is out of range.".to_owned(),
        })?;
    if port == 0 {
        return Err(RemoteError::InvalidConfiguration {
            reason: "WebDAV URL port must be in 1..=65535.".to_owned(),
        });
    }
    Ok(())
}

/// Validates the path component of a configured `WebDAV` endpoint URL (rejecting traversal/encoded slashes).
fn validate_endpoint_url_path(raw_path: &str) -> Result<String, RemoteError> {
    if raw_path.is_empty() || raw_path == "/" {
        return Ok(String::new());
    }
    if contains_forbidden_encoded_delimiter(raw_path) {
        return Err(RemoteError::InvalidConfiguration {
            reason: "WebDAV endpoint URL path contains forbidden encoded path delimiters."
                .to_owned(),
        });
    }
    let decoded = percent_decode_utf8(raw_path).map_err(|_| RemoteError::InvalidConfiguration {
        reason: "WebDAV endpoint URL path contains malformed percent-encoding.".to_owned(),
    })?;
    if decoded.contains('\\') || decoded.chars().any(is_forbidden_control_or_bidi) {
        return Err(RemoteError::InvalidConfiguration {
            reason: "WebDAV endpoint URL path contains forbidden characters.".to_owned(),
        });
    }
    let trimmed = decoded.trim_matches('/');
    if trimmed.is_empty() {
        return Ok(String::new());
    }
    let mut clean_segments = Vec::new();
    for segment in trimmed.split('/') {
        if segment.is_empty() || segment == "." || segment == ".." {
            return Err(RemoteError::InvalidConfiguration {
                reason: "WebDAV endpoint URL path must not contain empty or traversal segments."
                    .to_owned(),
            });
        }
        clean_segments.push(segment);
    }
    Ok(format!("/{}", clean_segments.join("/")))
}

/// Validates vault-relative collection segments for `PROPFIND` / `MKCOL` URLs.
fn validate_webdav_collection_segments(trimmed_collection: &str) -> Result<(), RemoteError> {
    if has_unsafe_relative_path_pattern(trimmed_collection) {
        return Err(RemoteError::InvalidPath {
            reason: "collection path contains unsafe separators, hidden segments, or control chars"
                .to_owned(),
        });
    }
    for segment in trimmed_collection.split('/') {
        if segment == "." || segment == ".." || !is_valid_relative_path_segment(segment) {
            return Err(RemoteError::InvalidPath {
                reason: "collection path contains an invalid or traversal segment".to_owned(),
            });
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tls_enforcement_allows_https_and_rejects_unencrypted_or_userinfo_urls() {
        assert_eq!(
            validate_webdav_url(
                "https://cloud.example.com/remote.php/dav/files/alice/",
                false
            )
            .expect("valid https url"),
            "https://cloud.example.com/remote.php/dav/files/alice"
        );
        assert!(matches!(
            validate_webdav_url("http://127.0.0.1:8080/dav", false),
            Err(RemoteError::InvalidConfiguration { .. })
        ));
        assert!(matches!(
            validate_webdav_url("http://cloud.example.com/dav", true),
            Err(RemoteError::InvalidConfiguration { .. })
        ));
        assert_eq!(
            validate_webdav_url("http://127.0.0.1:8080/dav/", true).expect("opt-in loopback"),
            "http://127.0.0.1:8080/dav"
        );
        assert_eq!(
            validate_webdav_url("http://localhost:9000/dav", true).expect("opt-in localhost"),
            "http://localhost:9000/dav"
        );
        assert_eq!(
            validate_webdav_url("http://192.168.1.50:8080/dav", true).expect("opt-in LAN"),
            "http://192.168.1.50:8080/dav"
        );
        assert_eq!(
            validate_webdav_url("http://nas.local/dav", true).expect("opt-in mdns local"),
            "http://nas.local/dav"
        );

        for rejected in [
            "",
            "ftp://cloud.example.com/dav",
            "file:///tmp/dav",
            "https://alice:hunter2@cloud.example.com/dav",
            "https://alice@cloud.example.com/dav",
            "https://cloud.example.com/dav?token=1",
            "https://cloud.example.com/dav#frag",
            "https://cloud.example.com/dav/../other",
            "https://cloud.example.com/dav/%2f/bad",
            "https://cloud.example.com:0/dav",
            "https://cloud.example.com/dav\nHeader: bad",
        ] {
            assert!(
                validate_webdav_url(rejected, true).is_err(),
                "expected rejection for `{rejected}`"
            );
        }
    }

    #[test]
    fn endpoint_builds_encoded_urls_and_enforces_strict_href_containment() {
        let mut config = WebDavConfig::new("https://cloud.example.com/dav");
        config.base_path = "my vault/work".to_owned();
        let endpoint = config.validate_endpoint().expect("valid endpoint");

        assert_eq!(
            endpoint.root_collection_url(),
            "https://cloud.example.com/dav/my%20vault/work/"
        );
        assert_eq!(
            endpoint
                .object_url("Notes/Project Plan Ü.nom")
                .expect("object url"),
            "https://cloud.example.com/dav/my%20vault/work/Notes/Project%20Plan%20%C3%9C.nom"
        );
        assert_eq!(
            endpoint
                .parent_collection_urls("Notes/Sub/A.nom")
                .expect("parents"),
            vec![
                "https://cloud.example.com/dav/my%20vault/",
                "https://cloud.example.com/dav/my%20vault/work/",
                "https://cloud.example.com/dav/my%20vault/work/Notes/",
                "https://cloud.example.com/dav/my%20vault/work/Notes/Sub/",
            ]
        );
        assert_eq!(
            endpoint
                .relative_path_from_href("/dav/my%20vault/work/")
                .expect("self href"),
            None
        );
        assert_eq!(
            endpoint
                .relative_path_from_href("/dav/my%20vault/work/Notes/Project%20Plan%20%C3%9C.nom")
                .expect("relative href"),
            Some("Notes/Project Plan Ü.nom".to_owned())
        );
        assert_eq!(
            endpoint
                .relative_path_from_href(
                    "https://cloud.example.com:443/dav/my%20vault/work/Notes/A.nom"
                )
                .expect("full url href with default port"),
            Some("Notes/A.nom".to_owned())
        );

        for escape in [
            "/dav/other-vault/secret.nom",
            "/dav/my%20vault/work/../escape.nom",
            "https://evil.example.com/dav/my%20vault/work/A.nom",
            "http://cloud.example.com/dav/my%20vault/work/A.nom",
            "/etc/passwd",
        ] {
            assert!(
                endpoint.relative_path_from_href(escape).is_err(),
                "expected href containment rejection for `{escape}`"
            );
        }

        assert_eq!(
            endpoint
                .object_url(".stratomicon/settings.nom")
                .expect("allowlisted shared vault settings url"),
            "https://cloud.example.com/dav/my%20vault/work/.stratomicon/settings.nom"
        );
        assert_eq!(
            endpoint
                .object_url(".stratomicon/settings/plugins/app-docs.nom")
                .expect("allowlisted shared plugin settings url"),
            "https://cloud.example.com/dav/my%20vault/work/.stratomicon/settings/plugins/app-docs.nom"
        );
        assert_eq!(
            endpoint
                .parent_collection_urls(".stratomicon/settings/plugins/app-docs.nom")
                .expect("shared plugin settings parents"),
            vec![
                "https://cloud.example.com/dav/my%20vault/",
                "https://cloud.example.com/dav/my%20vault/work/",
                "https://cloud.example.com/dav/my%20vault/work/.stratomicon/",
                "https://cloud.example.com/dav/my%20vault/work/.stratomicon/settings/",
                "https://cloud.example.com/dav/my%20vault/work/.stratomicon/settings/plugins/",
            ]
        );

        for hidden in [
            ".stratomicon/config.nom",
            ".stratomicon/index.sqlite3",
            ".stratomicon/sync/baseline.json",
            ".stratomicon/plugins/ext/plugin.nom",
            ".stratomicon/settings/plugins/core.nom",
            ".stratomicon/settings/plugins/nested/app-docs.nom",
            ".stratomicon/settings.nom.bak",
            ".git/config",
            "Notes/.hidden.nom",
        ] {
            assert!(
                endpoint.object_url(hidden).is_err(),
                "expected hidden/metadata rejection for `{hidden}`"
            );
        }
    }

    #[test]
    fn sanitize_webdav_error_text_redacts_secrets_headers_and_userinfo() {
        let secrets = vec![
            "my-super-pw".to_owned(),
            "YWxpY2U6bXktc3VwZXItcHc=".to_owned(),
        ];
        let dirty = "request to https://alice:my-super-pw@dav.example.com failed: Authorization: Basic YWxpY2U6bXktc3VwZXItcHc=\nnext";
        let clean = sanitize_webdav_error_text(dirty, &secrets);
        assert!(!clean.contains("my-super-pw"));
        assert!(!clean.contains("YWxpY2U6bXktc3VwZXItcHc="));
        assert!(!clean.contains('\n'));
        assert!(clean.contains("[REDACTED]"));
    }

    #[test]
    fn relative_path_from_href_rejects_percent_encoded_delimiters() {
        let mut config = WebDavConfig::new("https://cloud.example.com/dav");
        config.base_path = "my vault".to_owned();
        let endpoint = config.validate_endpoint().expect("valid endpoint");

        for encoded_escape in [
            "/dav/my%20vault%2FNotes/secret.nom",
            "/dav/my%20vault%2fNotes/secret.nom",
            "/dav/my%20vault/Notes/a%2Fb.nom",
            "/dav/my%20vault/Notes/a%5Cb.nom",
            "/dav/my%20vault/Notes/a%5cb.nom",
            "/dav/my%20vault/Notes/a%00b.nom",
        ] {
            assert!(
                endpoint.relative_path_from_href(encoded_escape).is_err(),
                "expected encoded delimiter rejection for `{encoded_escape}`"
            );
        }
    }

    #[test]
    fn validate_webdav_url_is_idempotent_for_percent_encoded_paths() {
        for raw in [
            "https://cloud.example.com/remote.php/dav/files/alice%20smith",
            "https://cloud.example.com/dav/team%231",
            "https://cloud.example.com/dav/q%3Fa",
            "https://cloud.example.com/dav/100%25",
            "https://cloud.example.com/dav/%252f",
        ] {
            let normalized = validate_webdav_url(raw, false).expect("valid encoded url");
            assert_eq!(
                validate_webdav_url(&normalized, false)
                    .expect("normalized url must remain RFC 3986 valid"),
                normalized,
                "url `{raw}` normalized to `{normalized}` must be idempotent"
            );
            let config = WebDavConfig::new(normalized.clone());
            assert_eq!(
                config
                    .validate_endpoint()
                    .expect("normalized url must validate as endpoint")
                    .endpoint_url(),
                normalized
            );
        }
    }

    #[test]
    fn debug_formatting_redacts_url_userinfo_passwords() {
        let url = "https://alice:hunter2-secret@cloud.example.com/dav".to_owned();
        let bare_token_url = "https://bare-secret-token@cloud.example.com/dav".to_owned();

        let config = WebDavConfig::new(url.clone());
        let config_debug = format!("{config:?}");
        assert!(!config_debug.contains("hunter2-secret"));
        assert!(config_debug.contains("[REDACTED]"));

        let bare_config = WebDavConfig::new(bare_token_url.clone());
        assert!(!format!("{bare_config:?}").contains("bare-secret-token"));

        let test_request = TestWebDavConnectionRequest {
            url: Some(url.clone()),
            ..TestWebDavConnectionRequest::default()
        };
        assert!(!format!("{test_request:?}").contains("hunter2-secret"));

        let configure_request = ConfigureWebDavSyncRequest {
            allow_insecure_local_http: false,
            base_path: String::new(),
            bearer_token: None,
            clear_credentials: false,
            enabled: true,
            password: None,
            sync_interval_seconds: DEFAULT_WEBDAV_SYNC_INTERVAL_SECONDS,
            sync_mode: WebDavSyncMode::Manual,
            url: url.clone(),
            username: String::new(),
        };
        assert!(!format!("{configure_request:?}").contains("hunter2-secret"));

        let snapshot = WebDavSyncConfigSnapshot {
            allow_insecure_local_http: false,
            base_path: String::new(),
            configured: true,
            credential_storage: CredentialStorageStatus::default(),
            enabled: true,
            has_credentials: false,
            sync_interval_seconds: DEFAULT_WEBDAV_SYNC_INTERVAL_SECONDS,
            sync_mode: WebDavSyncMode::Manual,
            url,
            username: String::new(),
        };
        assert!(!format!("{snapshot:?}").contains("hunter2-secret"));

        let default_config_debug = format!("{:?}", WebDavConfig::default());
        assert!(default_config_debug.contains("endpoint_url: \"\""));
    }

    #[test]
    fn webdav_origin_matching_normalizes_case_default_ports_and_ipv6_and_rejects_downgrade() {
        assert!(webdav_urls_share_origin(
            "https://Cloud.Example.COM:443/dav/a",
            false,
            "https://cloud.example.com/dav/b",
            false,
        ));
        assert!(webdav_urls_share_origin(
            "http://[::1]:80/dav",
            true,
            "http://[0:0:0:0:0:0:0:1]/other",
            true,
        ));
        assert!(!webdav_urls_share_origin(
            "https://127.0.0.1:8443/dav",
            false,
            "http://127.0.0.1:8443/dav",
            true,
        ));
        assert!(!webdav_urls_share_origin(
            "https://cloud.example.com/dav",
            false,
            "https://cloud.example.com:8443/dav",
            false,
        ));
        assert!(!webdav_urls_share_origin(
            "https://a.example.com/dav",
            false,
            "https://b.example.com/dav",
            false,
        ));

        let left = WebDavConfig::new("https://Cloud.Example.COM:443/dav/one")
            .validate_endpoint()
            .expect("left endpoint");
        let right = WebDavConfig::new("https://cloud.example.com/dav/two")
            .validate_endpoint()
            .expect("right endpoint");
        let other = WebDavConfig::new("https://evil.example.com/dav/two")
            .validate_endpoint()
            .expect("other endpoint");
        assert!(left.same_origin(&right));
        assert!(!left.same_origin(&other));
    }

    #[test]
    fn validate_webdav_url_enforces_max_bytes_on_percent_encoded_output_and_stays_idempotent() {
        let raw = format!("https://cloud.example.com/dav/{}", "ü".repeat(400));
        assert!(raw.len() <= MAX_WEBDAV_URL_BYTES);
        match validate_webdav_url(&raw, false) {
            Ok(normalized) => {
                assert!(
                    normalized.len() <= MAX_WEBDAV_URL_BYTES,
                    "normalized URL length {} exceeded MAX_WEBDAV_URL_BYTES",
                    normalized.len()
                );
                assert_eq!(
                    validate_webdav_url(&normalized, false)
                        .expect("normalized URL must remain valid on re-validation"),
                    normalized
                );
            }
            Err(RemoteError::InvalidConfiguration { .. }) => {}
            Err(other) => {
                assert!(
                    matches!(other, RemoteError::InvalidConfiguration { .. }),
                    "unexpected error: {other:?}"
                );
            }
        }
    }
}
