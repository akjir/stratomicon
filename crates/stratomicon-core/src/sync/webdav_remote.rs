// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Hardened RFC 4918 `WebDAV` remote adapter ([`WebDavRemote`]) implementing [`SyncRemote`].
//!
//! Supports `PROPFIND` (`Depth: 1` BFS discovery across arbitrary XML namespace prefixes),
//! `MKCOL` parent-collection creation on `409 Conflict`, `GET` with bounded body reads,
//! Compare-And-Swap `PUT` (`If-None-Match: *` / `If-Match: <etag>` -> deterministic `412` mapping
//! to [`RemoteError::PreconditionFailed`]), idempotent CAS `DELETE`, strict `rustls` TLS
//! enforcement, disabled redirects, bounded transient backoff retries (`423`, `429`, `503`,
//! socket resets/timeouts), and full credential redaction.

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::fmt::{Debug, Formatter, Result as FmtResult};
use std::thread;
use std::time::{Duration, Instant};

use stratomicon_library::{
    is_forbidden_control_or_bidi, sanitize_single_line_label, trim_http_ows,
};
use ureq::config::Config as UreqConfig;
use ureq::http::{Method, Request as HttpRequest, Response as UreqResponse};
use ureq::tls::{RootCerts, TlsConfig, TlsProvider};
use ureq::{Agent, Body, Error as UreqError};

use crate::sync::credentials::WebDavAuth;
use crate::sync::remote::{
    PutCondition, RemoteError, RemoteEtag, RemoteObject, RemoteObjectMeta, SyncRemote,
    MAX_REMOTE_OBJECTS, MAX_REMOTE_OBJECT_BYTES,
};
use crate::sync::webdav_config::{
    sanitize_webdav_error_text, validate_webdav_object_path, ValidatedWebDavEndpoint, WebDavConfig,
    WebDavConnectionTestResult, MAX_WEBDAV_CONNECT_TIMEOUT_MS, MAX_WEBDAV_REQUEST_TIMEOUT_MS,
    MAX_WEBDAV_RETRIES, MAX_WEBDAV_RETRY_BASE_DELAY_MS, MIN_WEBDAV_CONNECT_TIMEOUT_MS,
    MIN_WEBDAV_REQUEST_TIMEOUT_MS,
};
use crate::sync::webdav_xml::{
    parse_http_or_iso_timestamp, parse_propfind_multistatus, MAX_PROPFIND_XML_BYTES,
};

/// Maximum collection nesting depth traversed during `PROPFIND` `Depth: 1` BFS discovery.
const MAX_COLLECTION_DEPTH: usize = 64;

/// Maximum backoff sleep duration honored from a server `Retry-After` header (`5` seconds).
const MAX_RETRY_AFTER_MS: u64 = 5_000;

/// Minimal RFC 4918 `PROPFIND` XML request body selecting only sync-required `DAV:` properties.
const PROPFIND_REQUEST_BODY: &[u8] = concat!(
    "<?xml version=\"1.0\" encoding=\"utf-8\"?>",
    "<D:propfind xmlns:D=\"DAV:\">",
    "<D:prop>",
    "<D:resourcetype/>",
    "<D:getetag/>",
    "<D:getcontentlength/>",
    "<D:getlastmodified/>",
    "</D:prop>",
    "</D:propfind>"
)
.as_bytes();

/// User-Agent header sent on outbound `WebDAV` requests.
const WEBDAV_USER_AGENT: &str = concat!("Stratomicon/", env!("CARGO_PKG_VERSION"));

/// Production RFC 4918 `WebDAV` implementation of [`SyncRemote`].
pub struct WebDavRemote {
    agent: Agent,
    auth: WebDavAuth,
    config: WebDavConfig,
    endpoint: ValidatedWebDavEndpoint,
    redaction_tokens: Vec<String>,
}

impl WebDavRemote {
    /// Validates `config`, constructs a strict TLS-verified synchronous `WebDAV` HTTP client,
    /// and binds `auth` with automatic secret redaction.
    ///
    /// # Errors
    ///
    /// Returns [`RemoteError::InvalidConfiguration`] when `config` violates TLS, URL, path,
    /// username, or interval rules.
    pub fn new(config: WebDavConfig, auth: WebDavAuth) -> Result<Self, RemoteError> {
        let endpoint = config.validate_endpoint()?;
        let connect_timeout = Duration::from_millis(
            config
                .connect_timeout_ms
                .clamp(MIN_WEBDAV_CONNECT_TIMEOUT_MS, MAX_WEBDAV_CONNECT_TIMEOUT_MS),
        );
        let request_timeout = Duration::from_millis(
            config
                .request_timeout_ms
                .clamp(MIN_WEBDAV_REQUEST_TIMEOUT_MS, MAX_WEBDAV_REQUEST_TIMEOUT_MS),
        );
        let tls_config = TlsConfig::builder()
            .provider(TlsProvider::Rustls)
            .root_certs(RootCerts::WebPki)
            .build();
        let ureq_config = UreqConfig::builder()
            .allow_non_standard_methods(true)
            .http_status_as_error(false)
            .https_only(!config.allow_insecure_local_http)
            .max_redirects(0)
            .max_redirects_will_error(false)
            .timeout_connect(Some(connect_timeout))
            .timeout_global(Some(request_timeout))
            .tls_config(tls_config)
            .user_agent(WEBDAV_USER_AGENT)
            .build();
        let agent = ureq_config.new_agent();
        let redaction_tokens = auth.redaction_tokens();
        Ok(Self {
            agent,
            auth,
            config,
            endpoint,
            redaction_tokens,
        })
    }

    /// Returns the validated, normalized [`ValidatedWebDavEndpoint`].
    #[must_use]
    pub const fn endpoint(&self) -> &ValidatedWebDavEndpoint {
        &self.endpoint
    }

    /// Returns secret redaction tokens bound to this remote client for error/event scrubbing.
    #[must_use]
    pub(crate) fn redaction_tokens(&self) -> &[String] {
        &self.redaction_tokens
    }

    /// Tests connectivity, TLS, authentication, and `WebDAV` capability without mutating remote data.
    #[must_use]
    pub fn test_connection(&self) -> WebDavConnectionTestResult {
        let started = Instant::now();
        let root_url = self.endpoint.root_collection_url();
        let response = match self.send_with_retry(
            "PROPFIND",
            &root_url,
            &[
                ("Content-Type", "application/xml; charset=utf-8"),
                ("Depth", "0"),
            ],
            PROPFIND_REQUEST_BODY,
            true,
        ) {
            Ok(resp) => resp,
            Err(error) => {
                return self.build_test_error_result(started, None, &error);
            }
        };

        let status = response.status().as_u16();
        let mut dav_header = extract_sanitized_header(&response, "dav");
        if status == 207 || status == 200 {
            if status == 207 {
                if let Err(error) = read_and_validate_propfind_xml(response) {
                    return self.build_test_error_result(started, Some(status), &error);
                }
            }
            if dav_header.is_none() {
                if let Ok(options_resp) = self.send_with_retry("OPTIONS", &root_url, &[], &[], true)
                {
                    dav_header = extract_sanitized_header(&options_resp, "dav");
                }
            }
            return WebDavConnectionTestResult {
                base_collection_exists: true,
                base_path: self.endpoint.base_path().to_owned(),
                dav_header,
                endpoint_url: self.endpoint.endpoint_url(),
                error_code: None,
                http_status: Some(status),
                latency_ms: elapsed_ms(started),
                message: "WebDAV connection succeeded and vault base folder is accessible."
                    .to_owned(),
                ok: true,
            };
        }

        if status == 404 && !self.endpoint.base_path().is_empty() {
            return self.probe_root_endpoint_for_missing_base(started);
        }

        let mapped = self.map_http_error_status(status, "<connection-test>");
        self.build_test_error_result(started, Some(status), &mapped)
    }

    /// Builds a sanitized [`WebDavConnectionTestResult`] for a failed connection probe.
    fn build_test_error_result(
        &self,
        started: Instant,
        http_status: Option<u16>,
        error: &RemoteError,
    ) -> WebDavConnectionTestResult {
        let error_code = match error {
            RemoteError::InvalidConfiguration { .. } | RemoteError::InvalidPath { .. } => {
                "sync_config_invalid"
            }
            RemoteError::Unauthorized { .. } => "sync_auth_failed",
            _ => "sync_remote_unavailable",
        };
        let sanitized = sanitize_webdav_error_text(&error.to_string(), &self.redaction_tokens);
        WebDavConnectionTestResult {
            base_collection_exists: false,
            base_path: self.endpoint.base_path().to_owned(),
            dav_header: None,
            endpoint_url: self.endpoint.endpoint_url(),
            error_code: Some(error_code.to_owned()),
            http_status,
            latency_ms: elapsed_ms(started),
            message: sanitized,
            ok: false,
        }
    }

    /// Creates missing parent collections (and `base_path` segments) top-down via `MKCOL`,
    /// returning `true` if at least one collection was newly created (`201 Created`).
    fn ensure_parent_collections(&self, normalized_path: &str) -> Result<bool, RemoteError> {
        let parent_urls = self.endpoint.parent_collection_urls(normalized_path)?;
        let mut created_any = false;
        for collection_url in parent_urls {
            let response = self.send_with_retry("MKCOL", &collection_url, &[], &[], true)?;
            let status = response.status().as_u16();
            match status {
                201 => created_any = true,
                // 405 Method Not Allowed, 200/204, 301/302 (trailing slash redirect), or 409 when
                // a parent already exists concurrently on another device.
                200 | 204 | 301 | 302 | 405 => {}
                409 => {
                    // Check if the collection already exists (e.g. concurrent MKCOL race);
                    // otherwise propagate as unavailable.
                    let probe = self.send_with_retry(
                        "PROPFIND",
                        &collection_url,
                        &[
                            ("Content-Type", "application/xml; charset=utf-8"),
                            ("Depth", "0"),
                        ],
                        PROPFIND_REQUEST_BODY,
                        true,
                    )?;
                    let probe_status = probe.status().as_u16();
                    if probe_status != 207 && probe_status != 200 {
                        return Err(self.map_http_error_status(status, normalized_path));
                    }
                }
                other => return Err(self.map_http_error_status(other, normalized_path)),
            }
        }
        Ok(created_any)
    }

    /// Executes a lightweight `HEAD` (falling back to `PROPFIND Depth: 0`) to fetch the current
    /// server `ETag` when a `WebDAV` server omits `ETag` on `PUT` or `PROPFIND` responses.
    fn fetch_etag_fallback(&self, url: &str, path: &str) -> Result<RemoteEtag, RemoteError> {
        let head_response = self.send_with_retry("HEAD", url, &[], &[], true)?;
        let head_status = head_response.status().as_u16();
        if (200..300).contains(&head_status) {
            if let Some(etag) = extract_response_etag(&head_response) {
                return Ok(etag);
            }
        }

        let propfind_response = self.send_with_retry(
            "PROPFIND",
            url,
            &[
                ("Content-Type", "application/xml; charset=utf-8"),
                ("Depth", "0"),
            ],
            PROPFIND_REQUEST_BODY,
            true,
        )?;
        let pf_status = propfind_response.status().as_u16();
        if pf_status == 207 || pf_status == 200 {
            let entries = read_and_validate_propfind_xml(propfind_response)?;
            if let Some(etag) = entries
                .into_iter()
                .find_map(|entry| entry.etag.as_deref().and_then(normalize_webdav_etag))
            {
                return Ok(etag);
            }
        }
        Err(RemoteError::CorruptData {
            path: path.to_owned(),
            reason: "WebDAV server did not return a valid ETag for remote object".to_owned(),
        })
    }

    /// Maps an unexpected HTTP error status code into a typed, sanitized [`RemoteError`].
    fn map_http_error_status(&self, status: u16, path: &str) -> RemoteError {
        match status {
            401 => RemoteError::Unauthorized {
                message: "WebDAV server rejected credentials (HTTP 401 Unauthorized).".to_owned(),
            },
            403 => RemoteError::Unauthorized {
                message: "WebDAV server denied access to target path (HTTP 403 Forbidden)."
                    .to_owned(),
            },
            404 => RemoteError::NotFound {
                path: path.to_owned(),
            },
            413 => RemoteError::LimitExceeded {
                limit: MAX_REMOTE_OBJECT_BYTES,
                path: path.to_owned(),
            },
            423 => RemoteError::Unavailable {
                message: "WebDAV resource is locked (HTTP 423 Locked).".to_owned(),
            },
            429 => RemoteError::Unavailable {
                message: "WebDAV server rate-limited the request (HTTP 429 Too Many Requests)."
                    .to_owned(),
            },
            500..=599 => RemoteError::Unavailable {
                message: format!("WebDAV server returned HTTP {status}."),
            },
            other => RemoteError::Io {
                message: sanitize_webdav_error_text(
                    &format!("Unexpected WebDAV HTTP status {other} for '{path}'."),
                    &self.redaction_tokens,
                ),
            },
        }
    }

    /// Maps a `ureq` transport/TLS/timeout error into a sanitized [`RemoteError`] without leaking secrets.
    fn map_ureq_error(&self, error: &UreqError, path_hint: &str) -> RemoteError {
        match error {
            UreqError::Timeout(_) => RemoteError::Unavailable {
                message: format!("WebDAV request timed out for '{path_hint}'."),
            },
            UreqError::HostNotFound | UreqError::ConnectionFailed => RemoteError::Unavailable {
                message: sanitize_webdav_error_text(
                    &format!("Could not connect to WebDAV server: {error}"),
                    &self.redaction_tokens,
                ),
            },
            UreqError::Tls(_) => RemoteError::Unavailable {
                message: sanitize_webdav_error_text(
                    &format!("WebDAV TLS verification failed: {error}"),
                    &self.redaction_tokens,
                ),
            },
            UreqError::BodyExceedsLimit(_) => RemoteError::LimitExceeded {
                limit: MAX_REMOTE_OBJECT_BYTES,
                path: path_hint.to_owned(),
            },
            UreqError::Io(io_error) => RemoteError::Unavailable {
                message: sanitize_webdav_error_text(
                    &format!("WebDAV network I/O error: {io_error}"),
                    &self.redaction_tokens,
                ),
            },
            other => RemoteError::Io {
                message: sanitize_webdav_error_text(
                    &format!("WebDAV transport error: {other}"),
                    &self.redaction_tokens,
                ),
            },
        }
    }

    /// Probes the endpoint root when a configured non-empty `base_path` returned `404 Not Found`.
    fn probe_root_endpoint_for_missing_base(&self, started: Instant) -> WebDavConnectionTestResult {
        let root_endpoint = format!("{}/", self.endpoint.endpoint_url().trim_end_matches('/'));
        let response = match self.send_with_retry("OPTIONS", &root_endpoint, &[], &[], true) {
            Ok(resp) => resp,
            Err(error) => return self.build_test_error_result(started, None, &error),
        };
        let status = response.status().as_u16();
        let dav_header = extract_sanitized_header(&response, "dav");
        if (200..300).contains(&status) {
            return WebDavConnectionTestResult {
                base_collection_exists: false,
                base_path: self.endpoint.base_path().to_owned(),
                dav_header,
                endpoint_url: self.endpoint.endpoint_url(),
                error_code: None,
                http_status: Some(status),
                latency_ms: elapsed_ms(started),
                message: "WebDAV server is reachable; the configured vault base folder will be created on first sync."
                    .to_owned(),
                ok: true,
            };
        }
        let mapped = self.map_http_error_status(status, "<endpoint-root>");
        self.build_test_error_result(started, Some(status), &mapped)
    }

    /// Executes one HTTP/WebDAV request with bounded exponential backoff on transient failures
    /// (`423`, `429`, `503`, timeouts, connection resets).
    fn send_with_retry(
        &self,
        method_str: &str,
        url: &str,
        headers: &[(&str, &str)],
        body: &[u8],
        allow_transport_retry: bool,
    ) -> Result<UreqResponse<Body>, RemoteError> {
        let method = Method::from_bytes(method_str.as_bytes()).map_err(|_| {
            RemoteError::InvalidConfiguration {
                reason: "Invalid WebDAV HTTP method.".to_owned(),
            }
        })?;
        let max_retries = self.config.max_retries.min(MAX_WEBDAV_RETRIES);
        let base_delay_ms = self
            .config
            .retry_base_delay_ms
            .clamp(1, MAX_WEBDAV_RETRY_BASE_DELAY_MS);
        let total_attempts = max_retries.saturating_add(1);

        for attempt in 0..total_attempts {
            let mut builder = HttpRequest::builder().method(method.clone()).uri(url);
            if let Some(auth_value) = self.auth.authorization_header_value() {
                builder = builder.header("Authorization", auth_value.expose_str());
            }
            for &(name, value) in headers {
                builder = builder.header(name, value);
            }
            let request = builder.body(body).map_err(|_| RemoteError::InvalidPath {
                reason: "Failed to build WebDAV HTTP request headers or URI".to_owned(),
            })?;

            match self.agent.run(request) {
                Ok(response) => {
                    let status = response.status().as_u16();
                    let is_transient_status = matches!(status, 423 | 429 | 503);
                    if is_transient_status && attempt + 1 < total_attempts {
                        let delay = compute_retry_delay_ms(&response, base_delay_ms, attempt);
                        thread::sleep(Duration::from_millis(delay));
                        continue;
                    }
                    return Ok(response);
                }
                Err(error) => {
                    let retryable = allow_transport_retry && is_transient_ureq_error(&error);
                    if retryable && attempt + 1 < total_attempts {
                        let delay = exponential_backoff_ms(base_delay_ms, attempt);
                        thread::sleep(Duration::from_millis(delay));
                        continue;
                    }
                    return Err(self.map_ureq_error(&error, method_str));
                }
            }
        }

        Err(RemoteError::Unavailable {
            message: "WebDAV request exhausted bounded transient retry attempts.".to_owned(),
        })
    }

    /// Executes a single `PUT` request with CAS headers (`If-None-Match` or `If-Match`).
    fn execute_put_once(
        &self,
        url: &str,
        bytes: &[u8],
        condition: &PutCondition,
    ) -> Result<UreqResponse<Body>, RemoteError> {
        match condition {
            PutCondition::IfNoneMatch => self.send_with_retry(
                "PUT",
                url,
                &[
                    ("Content-Type", "application/octet-stream"),
                    ("If-None-Match", "*"),
                ],
                bytes,
                true,
            ),
            PutCondition::IfMatch(etag) => self.send_with_retry(
                "PUT",
                url,
                &[
                    ("Content-Type", "application/octet-stream"),
                    ("If-Match", etag.as_str()),
                ],
                bytes,
                true,
            ),
        }
    }
}

impl Debug for WebDavRemote {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        formatter
            .debug_struct("WebDavRemote")
            .field("endpoint", &self.endpoint)
            .field("auth", &self.auth)
            .field("max_retries", &self.config.max_retries)
            .finish_non_exhaustive()
    }
}

impl SyncRemote for WebDavRemote {
    fn list_objects(&self) -> Result<Vec<RemoteObjectMeta>, RemoteError> {
        let mut queue: VecDeque<(String, usize)> = VecDeque::new();
        let mut visited: BTreeSet<String> = BTreeSet::new();
        let mut objects: BTreeMap<String, RemoteObjectMeta> = BTreeMap::new();
        queue.push_back((String::new(), 0));
        visited.insert(String::new());

        while let Some((current_collection, depth)) = queue.pop_front() {
            let url = self.endpoint.collection_url(&current_collection)?;
            let response = self.send_with_retry(
                "PROPFIND",
                &url,
                &[
                    ("Content-Type", "application/xml; charset=utf-8"),
                    ("Depth", "1"),
                ],
                PROPFIND_REQUEST_BODY,
                true,
            )?;
            let status = response.status().as_u16();
            if status == 404 {
                if current_collection.is_empty() {
                    let missing_path = if self.endpoint.base_path().is_empty() {
                        "/".to_owned()
                    } else {
                        self.endpoint.base_path().to_owned()
                    };
                    return Err(RemoteError::NotFound { path: missing_path });
                }
                continue;
            }
            if status != 207 && status != 200 {
                let path_label = if current_collection.is_empty() {
                    "/"
                } else {
                    current_collection.as_str()
                };
                return Err(self.map_http_error_status(status, path_label));
            }

            let entries = read_and_validate_propfind_xml(response)?;
            for entry in entries {
                let Some(relative_path) = self.endpoint.relative_path_from_href(&entry.href)?
                else {
                    continue;
                };
                if relative_path == current_collection {
                    continue;
                }
                // Strictly exclude local metadata (.stratomicon/) and any hidden files/folders.
                if is_hidden_or_metadata_path(&relative_path) {
                    continue;
                }

                if entry.is_collection {
                    if depth >= MAX_COLLECTION_DEPTH {
                        return Err(RemoteError::LimitExceeded {
                            limit: MAX_COLLECTION_DEPTH,
                            path: relative_path,
                        });
                    }
                    if visited.insert(relative_path.clone()) {
                        queue.push_back((relative_path, depth + 1));
                    }
                    continue;
                }

                let normalized_file = validate_webdav_object_path(&relative_path)?;
                let etag =
                    if let Some(parsed) = entry.etag.as_deref().and_then(normalize_webdav_etag) {
                        parsed
                    } else {
                        let file_url = self.endpoint.object_url(&normalized_file)?;
                        self.fetch_etag_fallback(&file_url, &normalized_file)?
                    };
                if !objects.contains_key(&normalized_file) && objects.len() >= MAX_REMOTE_OBJECTS {
                    return Err(RemoteError::LimitExceeded {
                        limit: MAX_REMOTE_OBJECTS,
                        path: normalized_file,
                    });
                }
                objects.insert(
                    normalized_file.clone(),
                    RemoteObjectMeta {
                        etag,
                        modified_utc: entry.last_modified,
                        path: normalized_file,
                        size_bytes: entry.content_length.unwrap_or(0),
                    },
                );
            }
        }

        Ok(objects.into_values().collect())
    }

    fn get_object(&self, path: &str) -> Result<Option<RemoteObject>, RemoteError> {
        let normalized = validate_webdav_object_path(path)?;
        let url = self.endpoint.object_url(&normalized)?;
        let response = self.send_with_retry("GET", &url, &[], &[], true)?;
        let status = response.status().as_u16();
        if status == 404 {
            return Ok(None);
        }
        if status != 200 {
            return Err(self.map_http_error_status(status, &normalized));
        }

        if let Some(content_length) = response
            .headers()
            .get("content-length")
            .and_then(|val| val.to_str().ok())
            .and_then(|raw| raw.trim().parse::<u64>().ok())
        {
            if content_length > u64::try_from(MAX_REMOTE_OBJECT_BYTES).unwrap_or(u64::MAX) {
                return Err(RemoteError::LimitExceeded {
                    limit: MAX_REMOTE_OBJECT_BYTES,
                    path: normalized,
                });
            }
        }

        let header_etag = extract_response_etag(&response);
        let modified_utc = response
            .headers()
            .get("last-modified")
            .and_then(|val| val.to_str().ok())
            .and_then(parse_http_or_iso_timestamp);
        let max_read = u64::try_from(MAX_REMOTE_OBJECT_BYTES).unwrap_or(u64::MAX);
        let bytes = response
            .into_body()
            .into_with_config()
            .limit(max_read)
            .read_to_vec()
            .map_err(|error| self.map_ureq_error(&error, &normalized))?;
        if bytes.len() > MAX_REMOTE_OBJECT_BYTES {
            return Err(RemoteError::LimitExceeded {
                limit: MAX_REMOTE_OBJECT_BYTES,
                path: normalized,
            });
        }
        let etag = match header_etag {
            Some(found) => found,
            None => self.fetch_etag_fallback(&url, &normalized)?,
        };
        let size_bytes = u64::try_from(bytes.len()).unwrap_or(u64::MAX);
        Ok(Some(RemoteObject {
            bytes,
            meta: RemoteObjectMeta {
                etag,
                modified_utc,
                path: normalized,
                size_bytes,
            },
        }))
    }

    fn put_object(
        &self,
        path: &str,
        bytes: &[u8],
        condition: PutCondition,
    ) -> Result<RemoteEtag, RemoteError> {
        let normalized = validate_webdav_object_path(path)?;
        if bytes.len() > MAX_REMOTE_OBJECT_BYTES {
            return Err(RemoteError::LimitExceeded {
                limit: MAX_REMOTE_OBJECT_BYTES,
                path: normalized,
            });
        }
        let url = self.endpoint.object_url(&normalized)?;
        let expected = match &condition {
            PutCondition::IfMatch(etag) => Some(etag.clone()),
            PutCondition::IfNoneMatch => None,
        };

        let mut response = self.execute_put_once(&url, bytes, &condition)?;
        let mut status = response.status().as_u16();

        if status == 409 {
            // RFC 4918: 409 Conflict on PUT indicates either missing parent collection(s) or
            // a true server-side race/conflict. Create missing parents via MKCOL and retry once.
            let created_parent = self.ensure_parent_collections(&normalized)?;
            if created_parent {
                response = self.execute_put_once(&url, bytes, &condition)?;
                status = response.status().as_u16();
            }
        }

        match status {
            200 | 201 | 204 => match extract_response_etag(&response) {
                Some(etag) => Ok(etag),
                None => self.fetch_etag_fallback(&url, &normalized),
            },
            412 | 409 => Err(RemoteError::PreconditionFailed {
                actual: None,
                expected,
                path: normalized,
            }),
            other => Err(self.map_http_error_status(other, &normalized)),
        }
    }

    fn delete_object(&self, path: &str, expected_etag: &RemoteEtag) -> Result<(), RemoteError> {
        let normalized = validate_webdav_object_path(path)?;
        let url = self.endpoint.object_url(&normalized)?;
        let response = self.send_with_retry(
            "DELETE",
            &url,
            &[("If-Match", expected_etag.as_str())],
            &[],
            true,
        )?;
        let status = response.status().as_u16();
        match status {
            200 | 202 | 204 | 404 => Ok(()),
            412 | 409 => Err(RemoteError::PreconditionFailed {
                actual: None,
                expected: Some(expected_etag.clone()),
                path: normalized,
            }),
            other => Err(self.map_http_error_status(other, &normalized)),
        }
    }
}

/// Normalizes a raw HTTP or `PROPFIND` `ETag` token (handling weak `W/"..."`, strong `"..."`,
/// and unquoted tokens) into a canonical quoted strong [`RemoteEtag`].
#[must_use]
pub fn normalize_webdav_etag(raw: &str) -> Option<RemoteEtag> {
    let trimmed = trim_http_ows(raw);
    if trimmed.is_empty() || trimmed.chars().any(is_forbidden_control_or_bidi) {
        return None;
    }
    let without_weak = trimmed
        .strip_prefix("W/")
        .or_else(|| trimmed.strip_prefix("w/"))
        .unwrap_or(trimmed);
    let inner = without_weak
        .strip_prefix('"')
        .and_then(|rest| rest.strip_suffix('"'))
        .unwrap_or(without_weak);
    if inner.is_empty() || inner.contains('"') || inner.chars().any(is_forbidden_control_or_bidi) {
        return None;
    }
    RemoteEtag::new(format!("\"{inner}\""))
}

/// Computes bounded retry sleep duration in milliseconds, honoring numeric `Retry-After` if present.
fn compute_retry_delay_ms(
    response: &UreqResponse<Body>,
    base_delay_ms: u64,
    attempt: usize,
) -> u64 {
    if let Some(retry_after_secs) = response
        .headers()
        .get("retry-after")
        .and_then(|val| val.to_str().ok())
        .and_then(|raw| raw.trim().parse::<u64>().ok())
    {
        return retry_after_secs
            .saturating_mul(1_000)
            .clamp(base_delay_ms, MAX_RETRY_AFTER_MS);
    }
    exponential_backoff_ms(base_delay_ms, attempt)
}

/// Returns elapsed milliseconds since `started` clamped to `u64`.
fn elapsed_ms(started: Instant) -> u64 {
    u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX)
}

/// Computes bounded exponential backoff (`base_delay_ms * 2^attempt`) capped at [`MAX_RETRY_AFTER_MS`].
fn exponential_backoff_ms(base_delay_ms: u64, attempt: usize) -> u64 {
    let shift = u32::try_from(attempt.min(10)).unwrap_or(10);
    let factor = 1_u64.checked_shl(shift).unwrap_or(u64::MAX);
    base_delay_ms.saturating_mul(factor).min(MAX_RETRY_AFTER_MS)
}

/// Extracts and normalizes the `ETag` header from a `WebDAV` HTTP response.
fn extract_response_etag(response: &UreqResponse<Body>) -> Option<RemoteEtag> {
    let raw = response.headers().get("etag")?.to_str().ok()?;
    normalize_webdav_etag(raw)
}

/// Extracts and sanitizes a single-line diagnostic HTTP header value (such as `DAV`).
fn extract_sanitized_header(response: &UreqResponse<Body>, name: &str) -> Option<String> {
    let raw = response.headers().get(name)?.to_str().ok()?;
    let cleaned = sanitize_single_line_label(raw, 128);
    if cleaned.is_empty() {
        None
    } else {
        Some(cleaned)
    }
}

/// Returns `true` when `relative_path` targets `.stratomicon/` or any dot-prefixed hidden path.
fn is_hidden_or_metadata_path(relative_path: &str) -> bool {
    relative_path == ".stratomicon"
        || relative_path.starts_with(".stratomicon/")
        || relative_path
            .split('/')
            .any(|segment| segment.starts_with('.'))
}

/// Returns `true` when a `ureq` transport failure is transient and safe to retry with backoff.
fn is_transient_ureq_error(error: &UreqError) -> bool {
    match error {
        UreqError::Timeout(_) | UreqError::ConnectionFailed => true,
        UreqError::Io(io_error) => matches!(
            io_error.kind(),
            std::io::ErrorKind::ConnectionReset
                | std::io::ErrorKind::ConnectionAborted
                | std::io::ErrorKind::BrokenPipe
                | std::io::ErrorKind::TimedOut
                | std::io::ErrorKind::UnexpectedEof
                | std::io::ErrorKind::Interrupted
                | std::io::ErrorKind::WouldBlock
        ),
        _ => false,
    }
}

/// Reads a bounded `PROPFIND` `207 Multi-Status` XML body and parses it into [`crate::sync::webdav_xml::DavPropfindEntry`] records.
fn read_and_validate_propfind_xml(
    response: UreqResponse<Body>,
) -> Result<Vec<crate::sync::webdav_xml::DavPropfindEntry>, RemoteError> {
    let limit = u64::try_from(MAX_PROPFIND_XML_BYTES).unwrap_or(u64::MAX);
    let xml = response
        .into_body()
        .into_with_config()
        .limit(limit)
        .read_to_string()
        .map_err(|error| match error {
            UreqError::BodyExceedsLimit(_) => RemoteError::LimitExceeded {
                limit: MAX_PROPFIND_XML_BYTES,
                path: "<propfind>".to_owned(),
            },
            other => RemoteError::CorruptData {
                path: "<propfind>".to_owned(),
                reason: format!("Failed to read PROPFIND XML body: {other}"),
            },
        })?;
    parse_propfind_multistatus(&xml)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sync::credentials::SecretString;

    #[test]
    fn normalize_webdav_etag_canonicalizes_strong_weak_and_unquoted_validators() {
        assert_eq!(
            normalize_webdav_etag("\"abc-123\"")
                .expect("strong")
                .as_str(),
            "\"abc-123\""
        );
        assert_eq!(
            normalize_webdav_etag("W/\"weak-456\"")
                .expect("weak")
                .as_str(),
            "\"weak-456\""
        );
        assert_eq!(
            normalize_webdav_etag("unquoted-789")
                .expect("unquoted")
                .as_str(),
            "\"unquoted-789\""
        );
        assert!(normalize_webdav_etag("").is_none());
        assert!(normalize_webdav_etag("\"\"").is_none());
        assert!(normalize_webdav_etag("W/\"\"").is_none());
        assert!(normalize_webdav_etag("\"bad\nline\"").is_none());
    }

    #[test]
    fn webdav_remote_debug_never_exposes_credentials() {
        let config = WebDavConfig::new("https://cloud.example.com/dav");
        let auth = WebDavAuth::Basic {
            password: SecretString::new("top-secret-password").expect("secret"),
            username: "alice".to_owned(),
        };
        let remote = WebDavRemote::new(config, auth).expect("valid https remote");
        let debug_text = format!("{remote:?}");
        assert!(debug_text.contains("cloud.example.com"));
        assert!(debug_text.contains("[REDACTED]"));
        assert!(!debug_text.contains("top-secret-password"));
    }

    #[test]
    fn webdav_remote_rejects_plaintext_http_without_explicit_local_opt_in() {
        let config = WebDavConfig::new("http://127.0.0.1:8080/dav");
        assert!(matches!(
            WebDavRemote::new(config, WebDavAuth::None),
            Err(RemoteError::InvalidConfiguration { .. })
        ));
    }
}
