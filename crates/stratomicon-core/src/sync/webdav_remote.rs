// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Hardened RFC 4918 `WebDAV` remote adapter ([`WebDavRemote`]) implementing [`SyncRemote`].
//!
//! Supports `PROPFIND` (`Depth: 1` BFS discovery across arbitrary XML namespace prefixes),
//! `MKCOL` parent-collection creation on `409 Conflict` or `404 Not Found`, `GET` with bounded
//! body reads, Compare-And-Swap `PUT` (`If-None-Match: *` / `If-Match: <etag>` -> deterministic
//! `412` mapping to [`RemoteError::PreconditionFailed`]), idempotent CAS `DELETE`, strict `rustls`
//! TLS enforcement, disabled redirects, bounded transient backoff retries (`423`, `429`, `502`,
//! `503`, `504`, socket resets/timeouts), and full credential redaction.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt::{Debug, Formatter, Result as FmtResult};
use std::io::Read;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};

use stratomicon_library::{
    is_forbidden_control_or_bidi, sanitize_single_line_label, trim_http_ows, NomUtcTimestamp,
};
use ureq::config::Config as UreqConfig;
use ureq::http::{Method, Request as HttpRequest, Response as UreqResponse};
use ureq::tls::{RootCerts, TlsConfig, TlsProvider};
use ureq::{Agent, Body, Error as UreqError};

use crate::secret_store::SecretString;
use crate::settings::MAX_SETTINGS_SCOPES;
use crate::sync::credentials::WebDavAuth;
use crate::sync::remote::{
    shared_settings_plugin_id_from_remote_path, PutCondition, RemoteError, RemoteEtag,
    RemoteObject, RemoteObjectMeta, SyncRemote, MAX_REMOTE_OBJECTS, MAX_REMOTE_OBJECT_BYTES,
    SHARED_VAULT_PLUGIN_SETTINGS_COLLECTION_PATH, SHARED_VAULT_SETTINGS_REMOTE_PATH,
};
use crate::sync::webdav_config::{
    sanitize_webdav_error_text_with_secrets, validate_webdav_object_path, ValidatedWebDavEndpoint,
    WebDavConfig, WebDavConnectionTestResult, MAX_WEBDAV_CONNECT_TIMEOUT_MS,
    MAX_WEBDAV_REQUEST_TIMEOUT_MS, MAX_WEBDAV_RETRIES, MAX_WEBDAV_RETRY_BASE_DELAY_MS,
    MIN_WEBDAV_CONNECT_TIMEOUT_MS, MIN_WEBDAV_REQUEST_TIMEOUT_MS,
};
use crate::sync::webdav_xml::{
    parse_http_or_iso_timestamp, parse_propfind_multistatus, DavPropfindEntry,
    MAX_PROPFIND_XML_BYTES,
};

/// Payload threshold (`64 KiB`) above which `IfNoneMatch` `PUT` pre-creates unknown parent
/// collections via `MKCOL` first so large uploads are not transmitted twice on `409`/`404`.
const LARGE_PUT_MKCOL_PREFLIGHT_BYTES: usize = 64 * 1024;

/// Maximum collection nesting depth traversed during `PROPFIND` `Depth: 1` BFS discovery.
const MAX_COLLECTION_DEPTH: usize = 64;

/// Maximum concurrent `PROPFIND` collection requests issued per BFS level to avoid `423 Locked` storms.
const MAX_CONCURRENT_LIST_REQUESTS: usize = 4;

/// Maximum unread response body size (`8 KiB`) drained before dropping to preserve HTTP/1.1 keep-alive.
const MAX_DRAIN_KEEPALIVE_BYTES: usize = 8 * 1024;

/// Maximum number of verified remote collection URLs cached per [`WebDavRemote`] instance.
const MAX_KNOWN_REMOTE_COLLECTIONS: usize = 4_096;

/// Maximum full-BFS restarts when a child collection disappears mid-listing (`HTTP 404`).
const MAX_LIST_DRIFT_RETRIES: usize = 1;

/// Upper cap (`4 MiB`) on upfront `Vec::with_capacity` pre-allocation from untrusted `Content-Length`.
const MAX_PREALLOC_BODY_BYTES: usize = 4 * 1024 * 1024;

/// Maximum total collections visited during a single `PROPFIND` `Depth: 1` BFS traversal.
const MAX_REMOTE_COLLECTIONS: usize = 50_000;

/// Maximum bounded transient retry diagnostic records retained per [`WebDavRemote`] instance.
const MAX_RECORDED_WEBDAV_RETRIES: usize = 64;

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

/// Sanitized telemetry record emitted when [`WebDavRemote`] sleeps and retries a transient error.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct WebDavRetryDiagnostic {
    /// One-based retry attempt index.
    pub attempt: usize,
    /// Backoff delay in milliseconds before retrying.
    pub delay_ms: u64,
    /// HTTP/WebDAV method name (`PROPFIND`, `GET`, `PUT`, `DELETE`, `MKCOL`, `HEAD`, `OPTIONS`).
    pub method: String,
    /// Short non-secret classification (`http_423`, `http_429`, `http_503`, `transport_timeout`, etc.).
    pub reason: String,
    /// HTTP status code when the retry was triggered by a transient HTTP response.
    pub status: Option<u16>,
}

impl WebDavRetryDiagnostic {
    /// Populates structured non-secret diagnostic log fields for `sync.webdav.retry`.
    pub fn populate_log_fields(&self, fields: &mut BTreeMap<String, String>) {
        fields.insert("method".to_owned(), self.method.clone());
        fields.insert("attempt".to_owned(), self.attempt.to_string());
        fields.insert("delay_ms".to_owned(), self.delay_ms.to_string());
        fields.insert("reason".to_owned(), self.reason.clone());
        if let Some(status) = self.status {
            fields.insert("status".to_owned(), status.to_string());
        }
    }
}

/// Production RFC 4918 `WebDAV` implementation of [`SyncRemote`].
pub struct WebDavRemote {
    agent: Agent,
    auth: WebDavAuth,
    auth_header: Option<SecretString>,
    config: WebDavConfig,
    endpoint: ValidatedWebDavEndpoint,
    known_collections: Mutex<BTreeSet<String>>,
    redaction_tokens: Vec<SecretString>,
    retry_events: Mutex<Vec<WebDavRetryDiagnostic>>,
    #[cfg(test)]
    sleep_recorder: Option<Mutex<Vec<u64>>>,
}

/// Outcome of one collection-level `PROPFIND` (`Depth: 1`) request inside [`WebDavRemote::list_objects`].
enum CollectionPropfindOutcome {
    Drift404,
    Entries(Vec<DavPropfindEntry>),
    Error(RemoteError),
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
        let auth_header = if auth.is_configured() {
            Some(auth.authorization_header_value().ok_or_else(|| {
                RemoteError::InvalidConfiguration {
                    reason: "WebDAV authentication credentials exceed maximum header size or contain invalid characters."
                        .to_owned(),
                }
            })?)
        } else {
            None
        };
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
        let redaction_tokens = auth.redaction_secret_tokens();
        Ok(Self {
            agent,
            auth,
            auth_header,
            config,
            endpoint,
            known_collections: Mutex::new(BTreeSet::new()),
            redaction_tokens,
            retry_events: Mutex::new(Vec::new()),
            #[cfg(test)]
            sleep_recorder: None,
        })
    }

    /// Enables deterministic retry-delay capture in unit tests without wall-clock sleeping.
    #[cfg(test)]
    fn with_recorded_sleeps(mut self) -> Self {
        self.sleep_recorder = Some(Mutex::new(Vec::new()));
        self
    }

    /// Returns captured retry backoff durations recorded when [`Self::with_recorded_sleeps`] is active.
    #[cfg(test)]
    fn recorded_sleep_delays(&self) -> Vec<u64> {
        self.sleep_recorder
            .as_ref()
            .map_or_default(|mutex| match mutex.lock() {
                Ok(guard) => guard.clone(),
                Err(poisoned) => poisoned.into_inner().clone(),
            })
    }

    /// Sleeps for `delay_ms` during production retries, or records `delay_ms` in test sleep-capture mode.
    #[cfg(test)]
    fn sleep_for_retry(&self, delay_ms: u64) {
        if let Some(recorder) = &self.sleep_recorder {
            let mut guard = match recorder.lock() {
                Ok(guard) => guard,
                Err(poisoned) => poisoned.into_inner(),
            };
            guard.push(delay_ms);
            return;
        }
        thread::sleep(Duration::from_millis(delay_ms));
    }

    /// Sleeps for `delay_ms` between transient retry attempts.
    #[cfg(not(test))]
    fn sleep_for_retry(&self, delay_ms: u64) {
        let _ = &self.config;
        thread::sleep(Duration::from_millis(delay_ms));
    }

    /// Returns the validated, normalized [`ValidatedWebDavEndpoint`].
    #[must_use]
    pub const fn endpoint(&self) -> &ValidatedWebDavEndpoint {
        &self.endpoint
    }

    /// Drains bounded transient retry diagnostics captured during off-lock HTTP operations.
    #[must_use]
    pub fn take_retry_diagnostics(&self) -> Vec<WebDavRetryDiagnostic> {
        match self.retry_events.lock() {
            Ok(mut guard) => std::mem::take(&mut *guard),
            Err(poisoned) => std::mem::take(&mut *poisoned.into_inner()),
        }
    }

    /// Records one bounded transient retry diagnostic off-lock (no-op once capped).
    fn record_retry_diagnostic(
        &self,
        method: &str,
        attempt: usize,
        delay_ms: u64,
        status: Option<u16>,
        reason: &str,
    ) {
        let mut guard = match self.retry_events.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        if guard.len() >= MAX_RECORDED_WEBDAV_RETRIES {
            return;
        }
        guard.push(WebDavRetryDiagnostic {
            attempt,
            delay_ms,
            method: method.to_owned(),
            reason: reason.to_owned(),
            status,
        });
    }

    /// Returns secret redaction tokens bound to this remote client for error/event scrubbing.
    #[must_use]
    pub(crate) fn redaction_tokens(&self) -> &[SecretString] {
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
            if let Err(error) = read_and_validate_propfind_xml(response) {
                return self.build_test_error_result(started, Some(status), &error);
            }
            if dav_header.is_none() {
                if let Ok(options_resp) = self.send_with_retry("OPTIONS", &root_url, &[], &[], true)
                {
                    dav_header = extract_sanitized_header(&options_resp, "dav");
                    drain_small_response_body(options_resp);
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

        drain_small_response_body(response);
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
        let sanitized =
            sanitize_webdav_error_text_with_secrets(&error.to_string(), &self.redaction_tokens);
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

    /// Ensures every missing parent collection (and `base_path` segment) exists top-down via
    /// `MKCOL`, skipping already-verified collections unless `force_recheck` is set.
    fn ensure_parent_collections(
        &self,
        normalized_path: &str,
        force_recheck: bool,
    ) -> Result<bool, RemoteError> {
        let parent_urls = self.endpoint.parent_collection_urls(normalized_path)?;
        if parent_urls.is_empty() {
            return Ok(false);
        }
        if force_recheck {
            self.forget_known_collections(&parent_urls);
        }
        for collection_url in parent_urls {
            if !force_recheck && self.is_known_collection(&collection_url) {
                continue;
            }
            let response = self.send_with_retry("MKCOL", &collection_url, &[], &[], true)?;
            let status = response.status().as_u16();
            drain_small_response_body(response);
            match status {
                // 201 Created, 200/204, or 405 Method Not Allowed when the collection already
                // exists (for example created concurrently). Redirects (301/302) are rejected.
                200 | 201 | 204 | 405 => {
                    self.record_known_collection(collection_url);
                }
                409 => {
                    // Check if the collection already exists (for example concurrent MKCOL race);
                    // otherwise propagate the failure.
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
                    drain_small_response_body(probe);
                    if probe_status != 207 && probe_status != 200 {
                        let mapped_status =
                            if matches!(probe_status, 401 | 403 | 423 | 429 | 500..=599) {
                                probe_status
                            } else {
                                status
                            };
                        return Err(self.map_http_error_status(mapped_status, normalized_path));
                    }
                    self.record_known_collection(collection_url);
                }
                other => return Err(self.map_http_error_status(other, normalized_path)),
            }
        }
        Ok(true)
    }

    /// Removes `urls` from the verified remote-collection cache after an unexpected `404`/`409`.
    fn forget_known_collections(&self, urls: &[String]) {
        let mut guard = match self.known_collections.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        for url in urls {
            guard.remove(url);
        }
    }

    /// Returns `true` when `collection_url` was previously confirmed to exist on the server.
    fn is_known_collection(&self, collection_url: &str) -> bool {
        let guard = match self.known_collections.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        guard.contains(collection_url)
    }

    /// Records `collection_url` in the bounded verified remote-collection cache.
    fn record_known_collection(&self, collection_url: String) {
        let mut guard = match self.known_collections.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        if guard.len() < MAX_KNOWN_REMOTE_COLLECTIONS {
            guard.insert(collection_url);
        }
    }

    /// Records all parent collection URLs of `normalized_path` as verified after a successful `PUT`.
    fn record_known_parent_collections(&self, normalized_path: &str) {
        let Ok(parent_urls) = self.endpoint.parent_collection_urls(normalized_path) else {
            return;
        };
        if parent_urls.is_empty() {
            return;
        }
        let mut guard = match self.known_collections.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        for url in parent_urls {
            if guard.len() >= MAX_KNOWN_REMOTE_COLLECTIONS {
                break;
            }
            guard.insert(url);
        }
    }

    /// Executes a lightweight `HEAD` (falling back to `PROPFIND Depth: 0`) to fetch the current
    /// server `ETag` when a `WebDAV` server omits `ETag` on `PUT` or `PROPFIND` responses.
    fn fetch_etag_fallback(&self, url: &str, path: &str) -> Result<RemoteEtag, RemoteError> {
        let head_response = self.send_with_retry("HEAD", url, &[], &[], true)?;
        let head_status = head_response.status().as_u16();
        let head_etag = extract_response_etag(&head_response);
        drain_small_response_body(head_response);
        match head_status {
            200..=299 => {
                if let Some(etag) = head_etag {
                    return Ok(etag);
                }
            }
            // Fall through to PROPFIND only when the server does not support HEAD.
            405 | 501 => {}
            other => return Err(self.map_http_error_status(other, path)),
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
        let propfind_status = propfind_response.status().as_u16();
        if propfind_status != 207 && propfind_status != 200 {
            drain_small_response_body(propfind_response);
            return Err(self.map_http_error_status(propfind_status, path));
        }
        let entries = read_and_validate_propfind_xml(propfind_response)?;
        let mut matched_etag = None;
        for entry in entries {
            let Some(relative_path) = self.endpoint.relative_path_from_href(&entry.href)? else {
                continue;
            };
            if entry.is_collection || relative_path != path {
                continue;
            }
            if matched_etag.is_none() {
                matched_etag = entry.etag.as_deref().and_then(normalize_webdav_etag);
            }
        }
        if let Some(etag) = matched_etag {
            return Ok(etag);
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
                message: sanitize_webdav_error_text_with_secrets(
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
                message: sanitize_webdav_error_text_with_secrets(
                    &format!("Could not connect to WebDAV server: {error}"),
                    &self.redaction_tokens,
                ),
            },
            UreqError::Tls(_) => RemoteError::Unavailable {
                message: sanitize_webdav_error_text_with_secrets(
                    &format!("WebDAV TLS verification failed: {error}"),
                    &self.redaction_tokens,
                ),
            },
            UreqError::BodyExceedsLimit(_) => RemoteError::LimitExceeded {
                limit: MAX_REMOTE_OBJECT_BYTES,
                path: path_hint.to_owned(),
            },
            UreqError::Io(io_error) => RemoteError::Unavailable {
                message: sanitize_webdav_error_text_with_secrets(
                    &format!("WebDAV network I/O error: {io_error}"),
                    &self.redaction_tokens,
                ),
            },
            other => RemoteError::Io {
                message: sanitize_webdav_error_text_with_secrets(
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
        drain_small_response_body(response);
        if (200..300).contains(&status) && dav_header.is_some() {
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
        if (200..300).contains(&status) || matches!(status, 405 | 501) {
            let propfind_response = match self.send_with_retry(
                "PROPFIND",
                &root_endpoint,
                &[
                    ("Content-Type", "application/xml; charset=utf-8"),
                    ("Depth", "0"),
                ],
                PROPFIND_REQUEST_BODY,
                true,
            ) {
                Ok(resp) => resp,
                Err(error) => return self.build_test_error_result(started, None, &error),
            };
            let propfind_status = propfind_response.status().as_u16();
            let propfind_dav = extract_sanitized_header(&propfind_response, "dav");
            if propfind_status == 207 || propfind_status == 200 {
                if let Err(error) = read_and_validate_propfind_xml(propfind_response) {
                    return self.build_test_error_result(started, Some(propfind_status), &error);
                }
                return WebDavConnectionTestResult {
                    base_collection_exists: false,
                    base_path: self.endpoint.base_path().to_owned(),
                    dav_header: propfind_dav,
                    endpoint_url: self.endpoint.endpoint_url(),
                    error_code: None,
                    http_status: Some(propfind_status),
                    latency_ms: elapsed_ms(started),
                    message: "WebDAV server is reachable; the configured vault base folder will be created on first sync."
                        .to_owned(),
                    ok: true,
                };
            }
            drain_small_response_body(propfind_response);
            if matches!(propfind_status, 401 | 403) {
                let mapped = self.map_http_error_status(propfind_status, "<endpoint-root>");
                return self.build_test_error_result(started, Some(propfind_status), &mapped);
            }
            let error = RemoteError::InvalidConfiguration {
                reason: "Endpoint did not advertise WebDAV support (missing DAV header and valid PROPFIND response)."
                    .to_owned(),
            };
            return self.build_test_error_result(started, Some(status), &error);
        }
        let mapped = self.map_http_error_status(status, "<endpoint-root>");
        self.build_test_error_result(started, Some(status), &mapped)
    }

    /// Executes one HTTP/WebDAV request with bounded exponential backoff on transient failures
    /// (`423`, `429`, `503`, and `502`/`504`/timeouts/connection resets when transport retry is allowed).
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
            .clamp(1, MAX_WEBDAV_RETRY_BASE_DELAY_MS.min(MAX_RETRY_AFTER_MS));
        let total_attempts = max_retries.saturating_add(1);

        for attempt in 0..total_attempts {
            let mut builder = HttpRequest::builder().method(method.clone()).uri(url);
            if let Some(auth_value) = &self.auth_header {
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
                    let is_transient_status = matches!(status, 423 | 429 | 503)
                        || (allow_transport_retry && matches!(status, 502 | 504));
                    if is_transient_status && attempt + 1 < total_attempts {
                        let delay = compute_retry_delay_ms(&response, base_delay_ms, attempt);
                        drain_small_response_body(response);
                        let reason = match status {
                            423 => "http_423_locked",
                            429 => "http_429_rate_limited",
                            502 => "http_502_bad_gateway",
                            504 => "http_504_gateway_timeout",
                            _ => "http_503_unavailable",
                        };
                        self.record_retry_diagnostic(
                            method_str,
                            attempt + 1,
                            delay,
                            Some(status),
                            reason,
                        );
                        self.sleep_for_retry(delay);
                        continue;
                    }
                    return Ok(response);
                }
                Err(error) => {
                    let retryable = allow_transport_retry && is_transient_ureq_error(&error);
                    if retryable && attempt + 1 < total_attempts {
                        let delay = exponential_backoff_ms(base_delay_ms, attempt);
                        let reason = match &error {
                            UreqError::Timeout(_) => "transport_timeout",
                            UreqError::Io(_) => "transport_io",
                            _ => "transport_transient",
                        };
                        self.record_retry_diagnostic(method_str, attempt + 1, delay, None, reason);
                        self.sleep_for_retry(delay);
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

    /// Executes `PROPFIND` (`Depth: 1`) across all collections in one BFS level using a bounded
    /// worker pool (`<= MAX_CONCURRENT_LIST_REQUESTS`) sharing `self.agent`, cancelling remaining
    /// queued collections atomically on tree-drift `404` or fatal transport/protocol errors.
    fn propfind_collection_level(
        &self,
        collections: &[String],
    ) -> Vec<Option<CollectionPropfindOutcome>> {
        if collections.len() <= 1 {
            return collections
                .iter()
                .map(|collection| Some(self.propfind_collection_once(collection)))
                .collect();
        }
        let next_index = AtomicUsize::new(0);
        let cancel = AtomicBool::new(false);
        let worker_count = collections.len().min(MAX_CONCURRENT_LIST_REQUESTS);
        let mut ordered_outcomes: Vec<Option<CollectionPropfindOutcome>> =
            (0..collections.len()).map(|_| None).collect();

        thread::scope(|scope| {
            let mut handles = Vec::with_capacity(worker_count);
            for _ in 0..worker_count {
                handles.push(scope.spawn(|| {
                    let mut local_results = Vec::new();
                    loop {
                        if cancel.load(Ordering::Acquire) {
                            break;
                        }
                        let index = next_index.fetch_add(1, Ordering::Relaxed);
                        if index >= collections.len() {
                            break;
                        }
                        let outcome = self.propfind_collection_once(&collections[index]);
                        if !matches!(outcome, CollectionPropfindOutcome::Entries(_)) {
                            cancel.store(true, Ordering::Release);
                        }
                        local_results.push((index, outcome));
                    }
                    local_results
                }));
            }
            for handle in handles {
                if let Ok(worker_results) = handle.join() {
                    for (index, outcome) in worker_results {
                        ordered_outcomes[index] = Some(outcome);
                    }
                }
            }
        });
        ordered_outcomes
    }

    /// Executes one `PROPFIND` (`Depth: 1`) request for `current_collection` and parses its XML.
    fn propfind_collection_once(&self, current_collection: &str) -> CollectionPropfindOutcome {
        let url = match self.endpoint.collection_url(current_collection) {
            Ok(resolved) => resolved,
            Err(error) => return CollectionPropfindOutcome::Error(error),
        };
        let response = match self.send_with_retry(
            "PROPFIND",
            &url,
            &[
                ("Content-Type", "application/xml; charset=utf-8"),
                ("Depth", "1"),
            ],
            PROPFIND_REQUEST_BODY,
            true,
        ) {
            Ok(resp) => resp,
            Err(error) => return CollectionPropfindOutcome::Error(error),
        };
        let status = response.status().as_u16();
        if status == 404 {
            drain_small_response_body(response);
            if current_collection.is_empty() {
                let missing_path = if self.endpoint.base_path().is_empty() {
                    "/".to_owned()
                } else {
                    self.endpoint.base_path().to_owned()
                };
                return CollectionPropfindOutcome::Error(RemoteError::NotFound {
                    path: missing_path,
                });
            }
            return CollectionPropfindOutcome::Drift404;
        }
        if status != 207 && status != 200 {
            drain_small_response_body(response);
            let path_label = if current_collection.is_empty() {
                "/"
            } else {
                current_collection
            };
            return CollectionPropfindOutcome::Error(
                self.map_http_error_status(status, path_label),
            );
        }
        self.record_known_collection(url);
        match read_and_validate_propfind_xml(response) {
            Ok(entries) => CollectionPropfindOutcome::Entries(entries),
            Err(error) => CollectionPropfindOutcome::Error(error),
        }
    }

    /// Validates `Content-Length`, pre-allocates the body buffer, extracts `Last-Modified`, and
    /// reads a bounded `GET` response body.
    fn read_bounded_get_body(
        &self,
        response: UreqResponse<Body>,
        normalized: &str,
    ) -> Result<(Vec<u8>, Option<NomUtcTimestamp>), RemoteError> {
        let max_read = u64::try_from(MAX_REMOTE_OBJECT_BYTES).unwrap_or(u64::MAX);
        let validated_length = parse_content_length_header(&response);
        if let Some(content_length) = validated_length {
            if content_length > max_read {
                return Err(RemoteError::LimitExceeded {
                    limit: MAX_REMOTE_OBJECT_BYTES,
                    path: normalized.to_owned(),
                });
            }
        }
        let modified_utc = response
            .headers()
            .get("last-modified")
            .and_then(|val| val.to_str().ok())
            .and_then(parse_http_or_iso_timestamp);
        let initial_capacity = validated_length
            .and_then(|length| usize::try_from(length).ok())
            .map_or(0, |length| length.min(MAX_PREALLOC_BODY_BYTES));
        let mut bytes = Vec::with_capacity(initial_capacity);
        let mut reader = response
            .into_body()
            .into_with_config()
            .limit(max_read)
            .reader();
        reader
            .read_to_end(&mut bytes)
            .map_err(|io_error| self.map_ureq_error(&UreqError::from(io_error), normalized))?;
        if bytes.len() > MAX_REMOTE_OBJECT_BYTES {
            return Err(RemoteError::LimitExceeded {
                limit: MAX_REMOTE_OBJECT_BYTES,
                path: normalized.to_owned(),
            });
        }
        Ok((bytes, modified_utc))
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
        'drift_retry: for drift_attempt in 0..=MAX_LIST_DRIFT_RETRIES {
            let mut current_level: Vec<String> = vec![String::new()];
            let mut depth: usize = 0;
            let mut visited: BTreeSet<String> = BTreeSet::new();
            let mut objects: BTreeMap<String, (RemoteEtag, Option<NomUtcTimestamp>, u64)> =
                BTreeMap::new();
            visited.insert(String::new());

            while !current_level.is_empty() {
                let mut outcomes = self.propfind_collection_level(&current_level);
                for slot in &mut outcomes {
                    match slot {
                        Some(CollectionPropfindOutcome::Error(_)) => {
                            if let Some(CollectionPropfindOutcome::Error(error)) = slot.take() {
                                return Err(error);
                            }
                        }
                        Some(CollectionPropfindOutcome::Drift404) => {
                            if drift_attempt < MAX_LIST_DRIFT_RETRIES {
                                self.record_retry_diagnostic(
                                    "PROPFIND",
                                    drift_attempt + 1,
                                    0,
                                    Some(404),
                                    "tree_drift_404",
                                );
                                continue 'drift_retry;
                            }
                            return Err(RemoteError::Unavailable {
                                message: "WebDAV directory tree changed concurrently during listing (HTTP 404 on child collection)."
                                    .to_owned(),
                            });
                        }
                        Some(CollectionPropfindOutcome::Entries(_)) | None => {}
                    }
                }

                let mut next_level: Vec<String> = Vec::new();
                for (current_collection, maybe_outcome) in current_level.into_iter().zip(outcomes) {
                    let Some(CollectionPropfindOutcome::Entries(entries)) = maybe_outcome else {
                        return Err(RemoteError::Unavailable {
                            message: "WebDAV directory listing worker terminated unexpectedly."
                                .to_owned(),
                        });
                    };
                    for entry in entries {
                        let Some(relative_path) =
                            self.endpoint.relative_path_from_href(&entry.href)?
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
                            let segment_depth = relative_path.split('/').count();
                            if depth >= MAX_COLLECTION_DEPTH || segment_depth > MAX_COLLECTION_DEPTH
                            {
                                return Err(RemoteError::LimitExceeded {
                                    limit: MAX_COLLECTION_DEPTH,
                                    path: relative_path,
                                });
                            }
                            if !is_direct_child_path(&current_collection, &relative_path) {
                                continue;
                            }
                            if !visited.contains(&relative_path) {
                                if visited.len() >= MAX_REMOTE_COLLECTIONS {
                                    return Err(RemoteError::LimitExceeded {
                                        limit: MAX_REMOTE_COLLECTIONS,
                                        path: relative_path,
                                    });
                                }
                                visited.insert(relative_path.clone());
                                next_level.push(relative_path);
                            }
                            continue;
                        }

                        if !is_direct_child_path(&current_collection, &relative_path) {
                            continue;
                        }

                        let normalized_file = validate_webdav_object_path(&relative_path)?;
                        let etag = if let Some(parsed) =
                            entry.etag.as_deref().and_then(normalize_webdav_etag)
                        {
                            parsed
                        } else {
                            let file_url = self.endpoint.object_url(&normalized_file)?;
                            match self.fetch_etag_fallback(&file_url, &normalized_file) {
                                Ok(found) => found,
                                Err(RemoteError::NotFound { .. }) => continue,
                                Err(error) => return Err(error),
                            }
                        };
                        if !objects.contains_key(&normalized_file)
                            && objects.len() >= MAX_REMOTE_OBJECTS
                        {
                            return Err(RemoteError::LimitExceeded {
                                limit: MAX_REMOTE_OBJECTS,
                                path: normalized_file,
                            });
                        }
                        objects.insert(
                            normalized_file,
                            (etag, entry.last_modified, entry.content_length.unwrap_or(0)),
                        );
                    }
                }
                current_level = next_level;
                depth += 1;
            }

            return Ok(objects
                .into_iter()
                .map(
                    |(path, (etag, modified_utc, size_bytes))| RemoteObjectMeta {
                        etag,
                        modified_utc,
                        path,
                        size_bytes,
                    },
                )
                .collect());
        }

        Err(RemoteError::Unavailable {
            message: "WebDAV directory listing exceeded concurrent tree-drift retries.".to_owned(),
        })
    }

    fn list_shared_settings_objects(&self) -> Result<Vec<RemoteObjectMeta>, RemoteError> {
        let mut objects: BTreeMap<String, (RemoteEtag, Option<NomUtcTimestamp>, u64)> =
            BTreeMap::new();
        if let Some(global_meta) = self.head_object(SHARED_VAULT_SETTINGS_REMOTE_PATH)? {
            objects.insert(
                global_meta.path,
                (
                    global_meta.etag,
                    global_meta.modified_utc,
                    global_meta.size_bytes,
                ),
            );
        }

        let plugins_url = self.endpoint.shared_plugin_settings_collection_url();
        let response = self.send_with_retry(
            "PROPFIND",
            &plugins_url,
            &[
                ("Content-Type", "application/xml; charset=utf-8"),
                ("Depth", "1"),
            ],
            PROPFIND_REQUEST_BODY,
            true,
        )?;
        let status = response.status().as_u16();
        if matches!(status, 404 | 409) {
            drain_small_response_body(response);
            return Ok(objects
                .into_iter()
                .map(
                    |(path, (etag, modified_utc, size_bytes))| RemoteObjectMeta {
                        etag,
                        modified_utc,
                        path,
                        size_bytes,
                    },
                )
                .collect());
        }
        if status != 207 && status != 200 {
            drain_small_response_body(response);
            return Err(
                self.map_http_error_status(status, SHARED_VAULT_PLUGIN_SETTINGS_COLLECTION_PATH)
            );
        }
        self.record_known_collection(plugins_url);

        let entries = read_and_validate_propfind_xml(response)?;
        let mut plugin_count: usize = 0;
        for entry in entries {
            let Some(relative_path) = self.endpoint.relative_path_from_href(&entry.href)? else {
                continue;
            };
            if entry.is_collection
                || relative_path == SHARED_VAULT_PLUGIN_SETTINGS_COLLECTION_PATH
                || shared_settings_plugin_id_from_remote_path(&relative_path).is_none()
            {
                continue;
            }
            if !objects.contains_key(&relative_path) && plugin_count >= MAX_SETTINGS_SCOPES {
                return Err(RemoteError::LimitExceeded {
                    limit: MAX_SETTINGS_SCOPES,
                    path: relative_path,
                });
            }
            let etag = if let Some(parsed) = entry.etag.as_deref().and_then(normalize_webdav_etag) {
                parsed
            } else {
                let file_url = self.endpoint.object_url(&relative_path)?;
                match self.fetch_etag_fallback(&file_url, &relative_path) {
                    Ok(found) => found,
                    Err(RemoteError::NotFound { .. }) => continue,
                    Err(error) => return Err(error),
                }
            };
            if !objects.contains_key(&relative_path) {
                plugin_count = plugin_count.saturating_add(1);
            }
            objects.insert(
                relative_path,
                (etag, entry.last_modified, entry.content_length.unwrap_or(0)),
            );
        }
        Ok(objects
            .into_iter()
            .map(
                |(path, (etag, modified_utc, size_bytes))| RemoteObjectMeta {
                    etag,
                    modified_utc,
                    path,
                    size_bytes,
                },
            )
            .collect())
    }

    fn get_object(&self, path: &str) -> Result<Option<RemoteObject>, RemoteError> {
        let normalized = validate_webdav_object_path(path)?;
        let url = self.endpoint.object_url(&normalized)?;
        let response = self.send_with_retry("GET", &url, &[], &[], true)?;
        let status = response.status().as_u16();
        if status == 404 {
            drain_small_response_body(response);
            return Ok(None);
        }
        if status != 200 {
            drain_small_response_body(response);
            return Err(self.map_http_error_status(status, &normalized));
        }

        if let Some(etag) = extract_response_etag(&response) {
            let (bytes, modified_utc) = self.read_bounded_get_body(response, &normalized)?;
            let size_bytes = u64::try_from(bytes.len()).unwrap_or(u64::MAX);
            return Ok(Some(RemoteObject {
                bytes,
                meta: RemoteObjectMeta {
                    etag,
                    modified_utc,
                    path: normalized,
                    size_bytes,
                },
            }));
        }

        // `GET` omitted `ETag`: drain small unvalidated bodies (or drop large ones), probe `ETag`
        // via `HEAD`/`PROPFIND`, and re-issue one bounded `GET` guarded by `If-Match`.
        drain_small_response_body(response);
        let fallback_etag = match self.fetch_etag_fallback(&url, &normalized) {
            Ok(found) => found,
            Err(RemoteError::NotFound { .. }) => return Ok(None),
            Err(error) => return Err(error),
        };
        let matched_response = self.send_with_retry(
            "GET",
            &url,
            &[("If-Match", fallback_etag.as_str())],
            &[],
            true,
        )?;
        let matched_status = matched_response.status().as_u16();
        if matched_status == 404 {
            drain_small_response_body(matched_response);
            return Ok(None);
        }
        if matched_status == 412 {
            drain_small_response_body(matched_response);
            return Err(RemoteError::Unavailable {
                message: format!(
                    "WebDAV object '{normalized}' changed concurrently while validating missing GET ETag (HTTP 412)."
                ),
            });
        }
        if matched_status != 200 {
            drain_small_response_body(matched_response);
            return Err(self.map_http_error_status(matched_status, &normalized));
        }
        let etag = extract_response_etag(&matched_response).unwrap_or(fallback_etag);
        let (bytes, modified_utc) = self.read_bounded_get_body(matched_response, &normalized)?;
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

    fn head_object(&self, path: &str) -> Result<Option<RemoteObjectMeta>, RemoteError> {
        let normalized = validate_webdav_object_path(path)?;
        let url = self.endpoint.object_url(&normalized)?;
        let response = self.send_with_retry("HEAD", &url, &[], &[], true)?;
        let status = response.status().as_u16();
        let modified_utc = response
            .headers()
            .get("last-modified")
            .and_then(|val| val.to_str().ok())
            .and_then(parse_http_or_iso_timestamp);
        let size_bytes = parse_content_length_header(&response).unwrap_or(0);
        let head_etag = extract_response_etag(&response);
        drain_small_response_body(response);
        match status {
            404 => return Ok(None),
            200..=299 => {
                if let Some(etag) = head_etag {
                    return Ok(Some(RemoteObjectMeta {
                        etag,
                        modified_utc,
                        path: normalized,
                        size_bytes,
                    }));
                }
            }
            405 | 501 => {}
            other => return Err(self.map_http_error_status(other, &normalized)),
        }

        let propfind_response = self.send_with_retry(
            "PROPFIND",
            &url,
            &[
                ("Content-Type", "application/xml; charset=utf-8"),
                ("Depth", "0"),
            ],
            PROPFIND_REQUEST_BODY,
            true,
        )?;
        let propfind_status = propfind_response.status().as_u16();
        if propfind_status == 404 {
            drain_small_response_body(propfind_response);
            return Ok(None);
        }
        if propfind_status != 207 && propfind_status != 200 {
            drain_small_response_body(propfind_response);
            return Err(self.map_http_error_status(propfind_status, &normalized));
        }
        let entries = read_and_validate_propfind_xml(propfind_response)?;
        for entry in entries {
            let Some(relative_path) = self.endpoint.relative_path_from_href(&entry.href)? else {
                continue;
            };
            if entry.is_collection || relative_path != normalized {
                continue;
            }
            if let Some(etag) = entry.etag.as_deref().and_then(normalize_webdav_etag) {
                return Ok(Some(RemoteObjectMeta {
                    etag,
                    modified_utc: entry.last_modified,
                    path: normalized,
                    size_bytes: entry.content_length.unwrap_or(0),
                }));
            }
        }
        Err(RemoteError::CorruptData {
            path: normalized,
            reason: "WebDAV server did not return a valid ETag for remote object".to_owned(),
        })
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

        // For large first-time uploads, ensure unknown parent collections exist via MKCOL before
        // streaming a multi-MiB body twice on 409/404.
        if matches!(condition, PutCondition::IfNoneMatch)
            && bytes.len() >= LARGE_PUT_MKCOL_PREFLIGHT_BYTES
        {
            let parent_urls = self.endpoint.parent_collection_urls(&normalized)?;
            if parent_urls
                .iter()
                .any(|parent| !self.is_known_collection(parent))
            {
                let _ = self.ensure_parent_collections(&normalized, false)?;
            }
        }

        let mut response = self.execute_put_once(&url, bytes, &condition)?;
        let mut status = response.status().as_u16();

        if status == 409 || status == 404 {
            drain_small_response_body(response);
            // If-Match targets an already-existing object: 404/409 means the remote object was
            // deleted or replaced concurrently, so map directly to PreconditionFailed without MKCOL.
            if matches!(condition, PutCondition::IfMatch(_)) {
                return Err(RemoteError::PreconditionFailed {
                    actual: None,
                    expected,
                    path: normalized,
                });
            }
            // RFC 4918: 409 Conflict (and 404 Not Found on servers such as Nginx WebDAV) on
            // If-None-Match PUT indicates missing parent collection(s). Ensure parents via MKCOL
            // and retry once; root-level paths with no parent collections fall through.
            let ensured_parents = self.ensure_parent_collections(&normalized, true)?;
            if ensured_parents {
                response = self.execute_put_once(&url, bytes, &condition)?;
                status = response.status().as_u16();
            } else {
                return match status {
                    409 => Err(RemoteError::PreconditionFailed {
                        actual: None,
                        expected,
                        path: normalized,
                    }),
                    other => Err(self.map_http_error_status(other, &normalized)),
                };
            }
        }

        let response_etag = extract_response_etag(&response);
        drain_small_response_body(response);
        match status {
            200 | 201 | 204 => {
                self.record_known_parent_collections(&normalized);
                match response_etag {
                    Some(etag) => Ok(etag),
                    None => self.fetch_etag_fallback(&url, &normalized),
                }
            }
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
        drain_small_response_body(response);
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

/// Normalizes a raw HTTP or `PROPFIND` `ETag` token (handling RFC 9110 case-sensitive weak
/// `W/"..."`, strong `"..."`, and unquoted server tokens) into a canonical quoted strong
/// [`RemoteEtag`].
#[must_use]
pub fn normalize_webdav_etag(raw: &str) -> Option<RemoteEtag> {
    let trimmed = trim_http_ows(raw);
    if trimmed.is_empty() || trimmed.chars().any(is_forbidden_control_or_bidi) {
        return None;
    }
    let inner = if let Some(after_weak) = trimmed.strip_prefix("W/") {
        // RFC 9110 Section 8.8.3: weak prefix is case-sensitive `W/` and MUST be followed by quotes.
        after_weak
            .strip_prefix('"')
            .and_then(|rest| rest.strip_suffix('"'))?
    } else if trimmed.starts_with("w/") {
        return None;
    } else if trimmed.starts_with('"') || trimmed.ends_with('"') {
        trimmed
            .strip_prefix('"')
            .and_then(|rest| rest.strip_suffix('"'))?
    } else {
        trimmed
    };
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
        let min_delay_ms = base_delay_ms.min(MAX_RETRY_AFTER_MS);
        return retry_after_secs
            .saturating_mul(1_000)
            .clamp(min_delay_ms, MAX_RETRY_AFTER_MS);
    }
    exponential_backoff_ms(base_delay_ms, attempt)
}

/// Drains up to [`MAX_DRAIN_KEEPALIVE_BYTES`] from an unread HTTP response body so `ureq` can
/// return the HTTP/1.1 keep-alive connection to its pool instead of tearing down the TLS socket.
fn drain_small_response_body(response: UreqResponse<Body>) {
    let max_drain = u64::try_from(MAX_DRAIN_KEEPALIVE_BYTES).unwrap_or(u64::MAX);
    if parse_content_length_header(&response).is_some_and(|length| length > max_drain) {
        return;
    }
    let mut reader = response
        .into_body()
        .into_with_config()
        .limit(max_drain)
        .reader();
    let mut scratch = [0_u8; 1_024];
    loop {
        match reader.read(&mut scratch) {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
    }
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

/// Returns `true` when `candidate_path` is an immediate child of `parent_collection`.
fn is_direct_child_path(parent_collection: &str, candidate_path: &str) -> bool {
    if parent_collection.is_empty() {
        return !candidate_path.is_empty() && !candidate_path.contains('/');
    }
    candidate_path
        .strip_prefix(parent_collection)
        .and_then(|rest| rest.strip_prefix('/'))
        .is_some_and(|child| !child.is_empty() && !child.contains('/'))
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

/// Parses an optional numeric `Content-Length` HTTP header.
fn parse_content_length_header(response: &UreqResponse<Body>) -> Option<u64> {
    response
        .headers()
        .get("content-length")
        .and_then(|val| val.to_str().ok())
        .and_then(|raw| raw.trim().parse::<u64>().ok())
}

/// Reads a bounded `PROPFIND` `207 Multi-Status` XML body and parses it into [`DavPropfindEntry`] records.
fn read_and_validate_propfind_xml(
    response: UreqResponse<Body>,
) -> Result<Vec<DavPropfindEntry>, RemoteError> {
    let limit = u64::try_from(MAX_PROPFIND_XML_BYTES).unwrap_or(u64::MAX);
    let validated_length = parse_content_length_header(&response);
    if let Some(content_length) = validated_length {
        if content_length > limit {
            return Err(RemoteError::LimitExceeded {
                limit: MAX_PROPFIND_XML_BYTES,
                path: "<propfind>".to_owned(),
            });
        }
    }
    let initial_capacity = validated_length
        .and_then(|length| usize::try_from(length).ok())
        .map_or(0, |length| length.min(MAX_PREALLOC_BODY_BYTES));
    let mut bytes = Vec::with_capacity(initial_capacity);
    let mut reader = response
        .into_body()
        .into_with_config()
        .limit(limit)
        .reader();
    reader
        .read_to_end(&mut bytes)
        .map_err(|io_error| match UreqError::from(io_error) {
            UreqError::BodyExceedsLimit(_) => RemoteError::LimitExceeded {
                limit: MAX_PROPFIND_XML_BYTES,
                path: "<propfind>".to_owned(),
            },
            other => RemoteError::CorruptData {
                path: "<propfind>".to_owned(),
                reason: format!("Failed to read PROPFIND XML body: {other}"),
            },
        })?;
    let xml = String::from_utf8(bytes).map_err(|_| RemoteError::CorruptData {
        path: "<propfind>".to_owned(),
        reason: "PROPFIND XML body is not valid UTF-8.".to_owned(),
    })?;
    parse_propfind_multistatus(&xml)
}

#[cfg(test)]
mod tests {
    use std::fmt::Write as _;
    use std::io::{Read, Write};
    use std::net::{TcpListener, TcpStream};
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::{Arc, Condvar, Mutex};
    use std::thread::{self, JoinHandle};

    use crate::sync::credentials::{SecretString, MAX_WEBDAV_SECRET_BYTES};
    use crate::sync::webdav_config::MAX_WEBDAV_USERNAME_BYTES;

    use super::*;

    struct ScriptedHttpServer {
        handle: Option<JoinHandle<()>>,
        port: u16,
        recorded_requests: Arc<Mutex<Vec<String>>>,
        shutdown: Arc<AtomicBool>,
    }

    impl ScriptedHttpServer {
        fn start(responses: Vec<String>) -> Self {
            let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback listener");
            let port = listener.local_addr().expect("listener addr").port();
            let recorded_requests = Arc::new(Mutex::new(Vec::new()));
            let recorded_clone = Arc::clone(&recorded_requests);
            let shutdown = Arc::new(AtomicBool::new(false));
            let shutdown_clone = Arc::clone(&shutdown);
            let handle = thread::spawn(move || {
                for response in responses {
                    if shutdown_clone.load(Ordering::Acquire) {
                        break;
                    }
                    let Ok((mut stream, _)) = listener.accept() else {
                        break;
                    };
                    if shutdown_clone.load(Ordering::Acquire) {
                        break;
                    }
                    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                    let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));
                    let request_head = read_http_request(&mut stream);
                    if let Ok(mut log) = recorded_clone.lock() {
                        log.push(request_head);
                    }
                    let _ = stream.write_all(response.as_bytes());
                    let _ = stream.flush();
                }
            });
            Self {
                handle: Some(handle),
                port,
                recorded_requests,
                shutdown,
            }
        }

        fn endpoint_url(&self) -> String {
            format!("http://127.0.0.1:{}/dav", self.port)
        }

        fn requests(&self) -> Vec<String> {
            self.recorded_requests
                .lock()
                .expect("lock requests")
                .clone()
        }
    }

    impl Drop for ScriptedHttpServer {
        fn drop(&mut self) {
            self.shutdown.store(true, Ordering::Release);
            let _ = TcpStream::connect(("127.0.0.1", self.port));
            if let Some(handle) = self.handle.take() {
                let _ = handle.join();
            }
        }
    }

    fn read_http_request(stream: &mut TcpStream) -> String {
        let mut buffer = Vec::new();
        let mut chunk = [0_u8; 4096];
        let mut header_end = None;
        while header_end.is_none() {
            match stream.read(&mut chunk) {
                Ok(0) | Err(_) => break,
                Ok(read_count) => {
                    buffer.extend_from_slice(&chunk[..read_count]);
                    if let Some(position) =
                        buffer.windows(4).position(|window| window == b"\r\n\r\n")
                    {
                        header_end = Some(position + 4);
                    }
                }
            }
        }
        let header_end_index = header_end.unwrap_or(buffer.len());
        let headers_text = String::from_utf8_lossy(&buffer[..header_end_index]).into_owned();
        let content_length = headers_text
            .lines()
            .find_map(|line| {
                let (name, value) = line.split_once(':')?;
                name.eq_ignore_ascii_case("content-length")
                    .then(|| value.trim().parse::<usize>().ok())
                    .flatten()
            })
            .unwrap_or(0);
        while buffer.len() < header_end_index.saturating_add(content_length) {
            match stream.read(&mut chunk) {
                Ok(0) | Err(_) => break,
                Ok(read_count) => buffer.extend_from_slice(&chunk[..read_count]),
            }
        }
        headers_text
    }

    fn http_response(status_line: &str, headers: &[(&str, &str)], body: &str) -> String {
        let mut text = format!("HTTP/1.1 {status_line}\r\n");
        for &(name, value) in headers {
            let _ = write!(text, "{name}: {value}\r\n");
        }
        let _ = write!(
            text,
            "Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        text
    }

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
        assert!(normalize_webdav_etag("w/\"lowercase-weak\"").is_none());
        assert!(normalize_webdav_etag("W/unquoted-weak").is_none());
        assert!(normalize_webdav_etag("\"unterminated").is_none());
        assert!(normalize_webdav_etag("unopened\"").is_none());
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

    #[test]
    fn compute_retry_delay_ms_does_not_panic_when_base_delay_exceeds_max_retry_after() {
        for retry_after in ["0", "1", "10", "18446744073709551615"] {
            let response = UreqResponse::builder()
                .status(503)
                .header("Retry-After", retry_after)
                .body(Body::builder().data(b"".as_slice()))
                .expect("build synthetic 503 response");
            for base_delay_ms in [
                0_u64,
                1,
                MAX_RETRY_AFTER_MS,
                MAX_RETRY_AFTER_MS + 1,
                MAX_WEBDAV_RETRY_BASE_DELAY_MS,
                u64::MAX,
            ] {
                let delay_ms = compute_retry_delay_ms(&response, base_delay_ms, 0);
                assert!(delay_ms <= MAX_RETRY_AFTER_MS);
                assert!(delay_ms >= base_delay_ms.min(MAX_RETRY_AFTER_MS));
            }
        }
    }

    #[test]
    fn retry_after_does_not_panic_when_retry_base_delay_exceeds_max_retry_after() {
        let server = ScriptedHttpServer::start(vec![
            http_response("503 Service Unavailable", &[("Retry-After", "1")], ""),
            http_response(
                "207 Multi-Status",
                &[("DAV", "1")],
                "<d:multistatus xmlns:d=\"DAV:\"></d:multistatus>",
            ),
        ]);
        let mut config = WebDavConfig::new(server.endpoint_url());
        config.allow_insecure_local_http = true;
        config.max_retries = 1;
        config.retry_base_delay_ms = MAX_WEBDAV_RETRY_BASE_DELAY_MS;
        let remote = WebDavRemote::new(config, WebDavAuth::None)
            .expect("valid config")
            .with_recorded_sleeps();

        let result = remote.test_connection();
        assert!(result.ok, "retry after 503 should succeed: {result:?}");
        assert_eq!(server.requests().len(), 2);
        assert_eq!(remote.recorded_sleep_delays(), vec![MAX_RETRY_AFTER_MS]);
    }

    #[test]
    fn list_objects_rejects_collection_exceeding_max_segment_depth() {
        let deep_segments = vec!["a"; MAX_COLLECTION_DEPTH + 6].join("/");
        let deep_xml = format!(
            "<d:multistatus xmlns:d=\"DAV:\"><d:response><d:href>/dav/{deep_segments}/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>"
        );
        let empty_xml = "<d:multistatus xmlns:d=\"DAV:\"></d:multistatus>";
        let server = ScriptedHttpServer::start(vec![
            http_response("207 Multi-Status", &[], &deep_xml),
            http_response("207 Multi-Status", &[], empty_xml),
        ]);
        let mut config = WebDavConfig::new(server.endpoint_url());
        config.allow_insecure_local_http = true;
        config.max_retries = 0;
        let remote = WebDavRemote::new(config, WebDavAuth::None).expect("valid config");

        let result = remote.list_objects();
        assert!(
            matches!(
                result,
                Err(RemoteError::LimitExceeded {
                    limit: MAX_COLLECTION_DEPTH,
                    ..
                })
            ),
            "expected LimitExceeded for >64-segment collection, got {result:?}"
        );
        assert_eq!(server.requests().len(), 1);
    }

    #[test]
    fn list_objects_bounds_total_collections_visited() {
        let mut xml = String::from("<d:multistatus xmlns:d=\"DAV:\">");
        for index in 0..50_005usize {
            let _ = write!(
                xml,
                "<d:response><d:href>/dav/c{index}/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>"
            );
        }
        xml.push_str("</d:multistatus>");
        let server = ScriptedHttpServer::start(vec![
            http_response("207 Multi-Status", &[], &xml),
            http_response("500 Internal Server Error", &[], ""),
        ]);
        let mut config = WebDavConfig::new(server.endpoint_url());
        config.allow_insecure_local_http = true;
        config.max_retries = 0;
        let remote = WebDavRemote::new(config, WebDavAuth::None).expect("valid config");

        let result = remote.list_objects();
        assert!(
            matches!(result, Err(RemoteError::LimitExceeded { .. })),
            "expected LimitExceeded on excessive collection count, got {result:?}"
        );
        assert_eq!(server.requests().len(), 1);
    }

    #[test]
    fn put_object_retries_after_409_when_parent_collection_created_concurrently() {
        let server = ScriptedHttpServer::start(vec![
            http_response("409 Conflict", &[], ""),
            http_response("405 Method Not Allowed", &[], ""),
            http_response("201 Created", &[("ETag", "\"v1\"")], ""),
        ]);
        let mut config = WebDavConfig::new(server.endpoint_url());
        config.allow_insecure_local_http = true;
        config.max_retries = 0;
        let remote = WebDavRemote::new(config, WebDavAuth::None).expect("valid config");

        let etag = remote
            .put_object("Notes/A.nom", b"hello", PutCondition::IfNoneMatch)
            .expect("retry PUT should succeed once concurrent peer created parent collection");
        assert_eq!(etag.as_str(), "\"v1\"");
        assert_eq!(server.requests().len(), 3);
    }

    #[test]
    fn fetch_etag_fallback_maps_401_to_unauthorized_instead_of_corrupt_data() {
        let server = ScriptedHttpServer::start(vec![
            http_response("200 OK", &[], "ok"),
            http_response("401 Unauthorized", &[], ""),
            http_response("401 Unauthorized", &[], ""),
        ]);
        let mut config = WebDavConfig::new(server.endpoint_url());
        config.allow_insecure_local_http = true;
        config.max_retries = 0;
        let remote = WebDavRemote::new(config, WebDavAuth::None).expect("valid config");

        let result = remote.get_object("Note.nom");
        assert!(
            matches!(result, Err(RemoteError::Unauthorized { .. })),
            "expected Unauthorized when ETag fallback hits 401, got {result:?}"
        );
    }

    #[test]
    fn webdav_remote_sends_max_length_auth_headers_and_rejects_unencodable_auth() {
        let token = SecretString::new("t".repeat(MAX_WEBDAV_SECRET_BYTES)).expect("valid token");
        let server = ScriptedHttpServer::start(vec![
            http_response(
                "207 Multi-Status",
                &[("DAV", "1")],
                "<d:multistatus xmlns:d=\"DAV:\"></d:multistatus>",
            ),
            http_response(
                "207 Multi-Status",
                &[("DAV", "1")],
                "<d:multistatus xmlns:d=\"DAV:\"></d:multistatus>",
            ),
        ]);
        let mut config = WebDavConfig::new(server.endpoint_url());
        config.allow_insecure_local_http = true;
        config.max_retries = 0;

        let bearer_remote = WebDavRemote::new(config.clone(), WebDavAuth::Bearer { token })
            .expect("valid max-length bearer remote");
        assert!(bearer_remote.test_connection().ok);

        let basic_auth = WebDavAuth::Basic {
            password: SecretString::new("p".repeat(3_100)).expect("valid 3100-byte password"),
            username: "alice".to_owned(),
        };
        let basic_remote = WebDavRemote::new(config.clone(), basic_auth)
            .expect("valid long-password basic remote");
        assert!(basic_remote.test_connection().ok);

        let requests = server.requests();
        assert_eq!(requests.len(), 2);
        assert!(requests[0].lines().any(|line| line
            .to_ascii_lowercase()
            .starts_with("authorization: bearer ")));
        assert!(requests[1].lines().any(|line| line
            .to_ascii_lowercase()
            .starts_with("authorization: basic ")));

        let invalid_auth = WebDavAuth::Basic {
            password: SecretString::new("secret").expect("valid secret"),
            username: "u".repeat(MAX_WEBDAV_USERNAME_BYTES + 1),
        };
        assert!(matches!(
            WebDavRemote::new(config, invalid_auth),
            Err(RemoteError::InvalidConfiguration { .. })
        ));
    }

    #[test]
    fn list_objects_skips_non_child_collection_hrefs() {
        let root_xml = "<d:multistatus xmlns:d=\"DAV:\"><d:response><d:href>/dav/Sub/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>";
        let sub_xml = concat!(
            "<d:multistatus xmlns:d=\"DAV:\">",
            "<d:response><d:href>/dav/Other/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>",
            "<d:response><d:href>/dav/Sub/A/B/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>",
            "<d:response><d:href>/dav/Sub/Doc.nom</d:href><d:propstat><d:prop><d:getetag>\"e1\"</d:getetag><d:getcontentlength>4</d:getcontentlength></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>",
            "</d:multistatus>"
        );
        let server = ScriptedHttpServer::start(vec![
            http_response("207 Multi-Status", &[], root_xml),
            http_response("207 Multi-Status", &[], sub_xml),
        ]);
        let mut config = WebDavConfig::new(server.endpoint_url());
        config.allow_insecure_local_http = true;
        config.max_retries = 0;
        let remote = WebDavRemote::new(config, WebDavAuth::None).expect("valid config");

        let objects = remote.list_objects().expect("list objects");
        assert_eq!(objects.len(), 1);
        assert_eq!(objects[0].path, "Sub/Doc.nom");
        assert_eq!(server.requests().len(), 2);
    }

    #[test]
    fn put_object_retries_after_409_on_mkcol_409_propfind_207_and_204_and_not_at_root() {
        // 1. MKCOL 409 + PROPFIND 207 confirms concurrent creation -> retry PUT succeeds.
        let server_race = ScriptedHttpServer::start(vec![
            http_response("409 Conflict", &[], ""),
            http_response("409 Conflict", &[], ""),
            http_response(
                "207 Multi-Status",
                &[],
                "<d:multistatus xmlns:d=\"DAV:\"></d:multistatus>",
            ),
            http_response("201 Created", &[("ETag", "\"v2\"")], ""),
        ]);
        let mut config_race = WebDavConfig::new(server_race.endpoint_url());
        config_race.allow_insecure_local_http = true;
        config_race.max_retries = 0;
        let remote_race = WebDavRemote::new(config_race, WebDavAuth::None).expect("valid config");
        let etag_race = remote_race
            .put_object("Notes/B.nom", b"data", PutCondition::IfNoneMatch)
            .expect("retry PUT after MKCOL 409 + PROPFIND 207");
        assert_eq!(etag_race.as_str(), "\"v2\"");
        assert_eq!(server_race.requests().len(), 4);

        // 2. MKCOL 204 -> retry PUT succeeds.
        let server_204 = ScriptedHttpServer::start(vec![
            http_response("409 Conflict", &[], ""),
            http_response("204 No Content", &[], ""),
            http_response("201 Created", &[("ETag", "\"v3\"")], ""),
        ]);
        let mut config_204 = WebDavConfig::new(server_204.endpoint_url());
        config_204.allow_insecure_local_http = true;
        config_204.max_retries = 0;
        let remote_204 = WebDavRemote::new(config_204, WebDavAuth::None).expect("valid config");
        let etag_204 = remote_204
            .put_object("Notes/C.nom", b"data", PutCondition::IfNoneMatch)
            .expect("retry PUT after MKCOL 204");
        assert_eq!(etag_204.as_str(), "\"v3\"");

        // 3. Root-level file with empty base_path has no parent collections -> no retry.
        let server_root = ScriptedHttpServer::start(vec![http_response("409 Conflict", &[], "")]);
        let mut config_root = WebDavConfig::new(server_root.endpoint_url());
        config_root.allow_insecure_local_http = true;
        config_root.max_retries = 0;
        let remote_root = WebDavRemote::new(config_root, WebDavAuth::None).expect("valid config");
        assert!(matches!(
            remote_root.put_object("Root.nom", b"data", PutCondition::IfNoneMatch),
            Err(RemoteError::PreconditionFailed { .. })
        ));
        assert_eq!(server_root.requests().len(), 1);
    }

    #[test]
    fn fetch_etag_fallback_maps_propfind_errors_and_allows_head_405_fallback() {
        // 1. HEAD 405 -> falls back to PROPFIND -> 403 maps to Unauthorized.
        let server_403 = ScriptedHttpServer::start(vec![
            http_response("200 OK", &[], "ok"),
            http_response("405 Method Not Allowed", &[], ""),
            http_response("403 Forbidden", &[], ""),
        ]);
        let mut config_403 = WebDavConfig::new(server_403.endpoint_url());
        config_403.allow_insecure_local_http = true;
        config_403.max_retries = 0;
        let remote_403 = WebDavRemote::new(config_403, WebDavAuth::None).expect("valid config");
        assert!(matches!(
            remote_403.get_object("Note.nom"),
            Err(RemoteError::Unauthorized { .. })
        ));

        // 2. HEAD 404 on get_object maps concurrent delete to Ok(None); put_object ETag fallback
        // still maps HEAD 404 directly to NotFound.
        let server_404 = ScriptedHttpServer::start(vec![
            http_response("200 OK", &[], "ok"),
            http_response("404 Not Found", &[], ""),
            http_response("201 Created", &[], ""),
            http_response("404 Not Found", &[], ""),
        ]);
        let mut config_404 = WebDavConfig::new(server_404.endpoint_url());
        config_404.allow_insecure_local_http = true;
        config_404.max_retries = 0;
        let remote_404 = WebDavRemote::new(config_404, WebDavAuth::None).expect("valid config");
        assert!(
            remote_404
                .get_object("Note.nom")
                .expect("HEAD 404 during get_object fallback must return Ok(None)")
                .is_none(),
            "concurrent delete during get_object ETag fallback must return None"
        );
        assert!(matches!(
            remote_404.put_object("Note.nom", b"ok", PutCondition::IfNoneMatch),
            Err(RemoteError::NotFound { .. })
        ));

        // 3. HEAD 200 (no ETag) + PROPFIND 500 maps to Unavailable.
        let server_500 = ScriptedHttpServer::start(vec![
            http_response("200 OK", &[], "ok"),
            http_response("200 OK", &[], ""),
            http_response("500 Internal Server Error", &[], ""),
        ]);
        let mut config_500 = WebDavConfig::new(server_500.endpoint_url());
        config_500.allow_insecure_local_http = true;
        config_500.max_retries = 0;
        let remote_500 = WebDavRemote::new(config_500, WebDavAuth::None).expect("valid config");
        assert!(matches!(
            remote_500.get_object("Note.nom"),
            Err(RemoteError::Unavailable { .. })
        ));

        // 4. HEAD 200 (no ETag) + PROPFIND 207 (no ETag) still returns CorruptData.
        let server_no_etag = ScriptedHttpServer::start(vec![
            http_response("200 OK", &[], "ok"),
            http_response("200 OK", &[], ""),
            http_response(
                "207 Multi-Status",
                &[],
                "<d:multistatus xmlns:d=\"DAV:\"><d:response><d:href>/dav/Note.nom</d:href><d:propstat><d:prop/><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>",
            ),
        ]);
        let mut config_no_etag = WebDavConfig::new(server_no_etag.endpoint_url());
        config_no_etag.allow_insecure_local_http = true;
        config_no_etag.max_retries = 0;
        let remote_no_etag =
            WebDavRemote::new(config_no_etag, WebDavAuth::None).expect("valid config");
        assert!(matches!(
            remote_no_etag.get_object("Note.nom"),
            Err(RemoteError::CorruptData { .. })
        ));
    }

    #[test]
    fn webdav_propfind_rejects_non_ascii_and_oversized_etags_that_break_if_match() {
        let xml = "<d:multistatus xmlns:d=\"DAV:\"><d:response><d:href>/dav/Note.nom</d:href><d:propstat><d:prop><d:getetag>\"v1-café\"</d:getetag><d:getcontentlength>4</d:getcontentlength></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>";
        let server = ScriptedHttpServer::start(vec![
            http_response("207 Multi-Status", &[], xml),
            http_response("200 OK", &[("ETag", "\"v1-ascii\"")], ""),
            http_response("204 No Content", &[("ETag", "\"v2\"")], ""),
        ]);
        let mut config = WebDavConfig::new(server.endpoint_url());
        config.allow_insecure_local_http = true;
        config.max_retries = 0;
        let remote = WebDavRemote::new(config, WebDavAuth::None).expect("valid config");

        let objects = remote.list_objects().expect(
            "list_objects must fall back to HEAD ASCII ETag when PROPFIND returns non-ASCII ETag",
        );
        assert_eq!(objects.len(), 1);
        assert_eq!(
            objects[0].etag.as_str(),
            "\"v1-ascii\"",
            "non-ASCII PROPFIND ETag must be rejected so fallback fetches a valid ASCII ETag"
        );
        let put_etag = remote
            .put_object(
                "Note.nom",
                b"updated",
                PutCondition::IfMatch(objects[0].etag.clone()),
            )
            .expect("put_object with normalized ASCII ETag must succeed");
        assert_eq!(put_etag.as_str(), "\"v2\"");
    }

    #[test]
    fn bearer_auth_rejects_control_whitespace_bidi_and_non_ascii_tokens() {
        let config = WebDavConfig::new("https://cloud.example.com/dav");
        for bad_token in [
            "tok\x1ben",
            "tok\x7fen",
            "tok\x01en",
            "   ",
            "tok en",
            "tok\ten",
            "tok\u{202E}en",
            "töken",
        ] {
            if let Some(token) = SecretString::new(bad_token) {
                let auth = WebDavAuth::Bearer { token };
                assert!(
                    auth.authorization_header_value().is_none(),
                    "invalid Bearer token {bad_token:?} must return None from authorization_header_value"
                );
                assert!(
                    matches!(
                        WebDavRemote::new(config.clone(), auth),
                        Err(RemoteError::InvalidConfiguration { .. })
                    ),
                    "WebDavRemote::new must reject invalid Bearer token {bad_token:?}"
                );
            }
        }
    }

    #[test]
    fn fetch_etag_fallback_validates_href_containment_and_matches_target_file() {
        // 1. Multi-entry PROPFIND with parent collection before target file must not return collection ETag.
        let multi_xml = concat!(
            "<d:multistatus xmlns:d=\"DAV:\">",
            "<d:response><d:href>/dav/Notes/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype><d:getetag>\"dir-etag\"</d:getetag></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>",
            "<d:response><d:href>/dav/Notes/Other.nom</d:href><d:propstat><d:prop><d:resourcetype/><d:getetag>\"sibling-etag\"</d:getetag></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>",
            "<d:response><d:href>/dav/Notes/Target.nom</d:href><d:propstat><d:prop><d:resourcetype/><d:getetag>\"target-etag\"</d:getetag></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>",
            "</d:multistatus>"
        );
        let server = ScriptedHttpServer::start(vec![
            http_response("200 OK", &[], "payload"),
            http_response("405 Method Not Allowed", &[], ""),
            http_response("207 Multi-Status", &[], multi_xml),
            http_response("200 OK", &[], "payload"),
        ]);
        let mut config = WebDavConfig::new(server.endpoint_url());
        config.allow_insecure_local_http = true;
        config.max_retries = 0;
        let remote = WebDavRemote::new(config, WebDavAuth::None).expect("valid config");
        let fetched = remote
            .get_object("Notes/Target.nom")
            .expect("get_object")
            .expect("object exists");
        assert_eq!(fetched.meta.etag.as_str(), "\"target-etag\"");
        assert_eq!(fetched.bytes, b"payload");
        let requests = server.requests();
        assert_eq!(requests.len(), 4);
        assert!(
            requests[3]
                .lines()
                .any(|line| line.eq_ignore_ascii_case("if-match: \"target-etag\"")),
            "conditional re-GET must send If-Match validator: {:?}",
            requests[3]
        );

        // 2. Escaping or cross-origin href in PROPFIND fallback must be rejected with InvalidPath.
        let escape_xml = "<d:multistatus xmlns:d=\"DAV:\"><d:response><d:href>https://evil.example.com/dav/Notes/Target.nom</d:href><d:propstat><d:prop><d:getetag>\"evil\"</d:getetag></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>";
        let escape_server = ScriptedHttpServer::start(vec![
            http_response("200 OK", &[], "payload"),
            http_response("405 Method Not Allowed", &[], ""),
            http_response("207 Multi-Status", &[], escape_xml),
        ]);
        let mut escape_config = WebDavConfig::new(escape_server.endpoint_url());
        escape_config.allow_insecure_local_http = true;
        escape_config.max_retries = 0;
        let escape_remote =
            WebDavRemote::new(escape_config, WebDavAuth::None).expect("valid config");
        assert!(matches!(
            escape_remote.get_object("Notes/Target.nom"),
            Err(RemoteError::InvalidPath { .. })
        ));
    }

    #[test]
    fn list_objects_restarts_bfs_on_mid_traversal_child_404_and_returns_consistent_tree() {
        let initial_root_xml = "<d:multistatus xmlns:d=\"DAV:\"><d:response><d:href>/dav/OldDir/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>";
        let restarted_root_xml = "<d:multistatus xmlns:d=\"DAV:\"><d:response><d:href>/dav/NewDir/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>";
        let new_dir_xml = "<d:multistatus xmlns:d=\"DAV:\"><d:response><d:href>/dav/NewDir/Note.nom</d:href><d:propstat><d:prop><d:getetag>\"e9\"</d:getetag><d:getcontentlength>10</d:getcontentlength></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>";
        let server = ScriptedHttpServer::start(vec![
            http_response("207 Multi-Status", &[], initial_root_xml),
            http_response("404 Not Found", &[], ""),
            http_response("207 Multi-Status", &[], restarted_root_xml),
            http_response("207 Multi-Status", &[], new_dir_xml),
        ]);
        let mut config = WebDavConfig::new(server.endpoint_url());
        config.allow_insecure_local_http = true;
        config.max_retries = 0;
        let remote = WebDavRemote::new(config, WebDavAuth::None).expect("valid config");

        let objects = remote
            .list_objects()
            .expect("list_objects must restart BFS on child 404 and return consistent listing");
        assert_eq!(objects.len(), 1);
        assert_eq!(objects[0].path, "NewDir/Note.nom");
        assert_eq!(server.requests().len(), 4);
        let retries = remote.take_retry_diagnostics();
        assert_eq!(retries.len(), 1);
        assert_eq!(retries[0].reason, "tree_drift_404");
        assert_eq!(retries[0].status, Some(404));
    }

    #[test]
    fn list_objects_returns_unavailable_after_repeated_mid_traversal_child_404() {
        let root_xml = "<d:multistatus xmlns:d=\"DAV:\"><d:response><d:href>/dav/Ghost/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>";
        let server = ScriptedHttpServer::start(vec![
            http_response("207 Multi-Status", &[], root_xml),
            http_response("404 Not Found", &[], ""),
            http_response("207 Multi-Status", &[], root_xml),
            http_response("404 Not Found", &[], ""),
        ]);
        let mut config = WebDavConfig::new(server.endpoint_url());
        config.allow_insecure_local_http = true;
        config.max_retries = 0;
        let remote = WebDavRemote::new(config, WebDavAuth::None).expect("valid config");

        let result = remote.list_objects();
        assert!(
            matches!(result, Err(RemoteError::Unavailable { .. })),
            "repeated mid-BFS child 404 must fail with Unavailable instead of returning a torn listing, got {result:?}"
        );
        assert_eq!(server.requests().len(), 4);
    }

    #[test]
    fn test_connection_rejects_plain_html_200_and_non_dav_options_endpoints() {
        // 1. Plain HTML 200 OK on PROPFIND must return ok: false.
        let html_server = ScriptedHttpServer::start(vec![http_response(
            "200 OK",
            &[("Content-Type", "text/html")],
            "<html><body>Welcome</body></html>",
        )]);
        let mut html_config = WebDavConfig::new(html_server.endpoint_url());
        html_config.allow_insecure_local_http = true;
        html_config.max_retries = 0;
        let html_remote =
            WebDavRemote::new(html_config, WebDavAuth::None).expect("valid html config");
        let html_result = html_remote.test_connection();
        assert!(
            !html_result.ok,
            "plain HTML 200 OK response to PROPFIND must fail connection test: {html_result:?}"
        );
        assert_eq!(html_result.http_status, Some(200));

        // 2. Missing base_path + plain HTTP OPTIONS 200 without DAV header + non-DAV PROPFIND must fail.
        let non_dav_server = ScriptedHttpServer::start(vec![
            http_response("404 Not Found", &[], ""),
            http_response("200 OK", &[("Allow", "GET, HEAD, OPTIONS")], ""),
            http_response("405 Method Not Allowed", &[], ""),
        ]);
        let mut non_dav_config = WebDavConfig::new(non_dav_server.endpoint_url());
        non_dav_config.allow_insecure_local_http = true;
        non_dav_config.base_path = "vault".to_owned();
        non_dav_config.max_retries = 0;
        let non_dav_remote =
            WebDavRemote::new(non_dav_config, WebDavAuth::None).expect("valid non-dav config");
        let non_dav_result = non_dav_remote.test_connection();
        assert!(
            !non_dav_result.ok,
            "non-DAV OPTIONS 200 without DAV header or valid PROPFIND must fail: {non_dav_result:?}"
        );

        // 3. Missing base_path + OPTIONS 200 without DAV header + valid PROPFIND Depth: 0 XML succeeds.
        let propfind_fallback_server = ScriptedHttpServer::start(vec![
            http_response("404 Not Found", &[], ""),
            http_response("200 OK", &[], ""),
            http_response(
                "207 Multi-Status",
                &[("DAV", "1")],
                "<d:multistatus xmlns:d=\"DAV:\"></d:multistatus>",
            ),
        ]);
        let mut fallback_config = WebDavConfig::new(propfind_fallback_server.endpoint_url());
        fallback_config.allow_insecure_local_http = true;
        fallback_config.base_path = "vault".to_owned();
        fallback_config.max_retries = 0;
        let fallback_remote =
            WebDavRemote::new(fallback_config, WebDavAuth::None).expect("valid fallback config");
        let fallback_result = fallback_remote.test_connection();
        assert!(
            fallback_result.ok,
            "missing base_path with valid root PROPFIND fallback should succeed: {fallback_result:?}"
        );
        assert!(!fallback_result.base_collection_exists);
        assert_eq!(fallback_result.dav_header.as_deref(), Some("1"));
    }

    #[test]
    fn get_object_missing_etag_reissues_if_match_get_and_maps_412_to_unavailable() {
        // 1. Missing ETag on GET probes HEAD and re-issues bounded GET with If-Match so returned
        // bytes match the validator rather than the initial unvalidated body.
        let server_matched = ScriptedHttpServer::start(vec![
            http_response("200 OK", &[], "stale-v1-bytes"),
            http_response("200 OK", &[("ETag", "\"v2-etag\"")], ""),
            http_response("200 OK", &[], "fresh-v2-bytes"),
        ]);
        let mut config_matched = WebDavConfig::new(server_matched.endpoint_url());
        config_matched.allow_insecure_local_http = true;
        config_matched.max_retries = 0;
        let remote_matched =
            WebDavRemote::new(config_matched, WebDavAuth::None).expect("valid config");

        let fetched = remote_matched
            .get_object("Note.nom")
            .expect("matched re-GET succeeds")
            .expect("object present");
        assert_eq!(fetched.meta.etag.as_str(), "\"v2-etag\"");
        assert_eq!(fetched.bytes, b"fresh-v2-bytes");
        assert_eq!(fetched.meta.size_bytes, 14);
        let matched_requests = server_matched.requests();
        assert_eq!(matched_requests.len(), 3);
        assert!(matched_requests[0].starts_with("GET /dav/Note.nom "));
        assert!(matched_requests[1].starts_with("HEAD /dav/Note.nom "));
        assert!(matched_requests[2].starts_with("GET /dav/Note.nom "));
        assert!(
            matched_requests[2]
                .lines()
                .any(|line| line.eq_ignore_ascii_case("if-match: \"v2-etag\"")),
            "second GET must include If-Match header: {:?}",
            matched_requests[2]
        );

        // 2. Concurrent update between HEAD and conditional GET returns 412 -> Unavailable.
        let server_412 = ScriptedHttpServer::start(vec![
            http_response("200 OK", &[], "v1-bytes"),
            http_response("200 OK", &[("ETag", "\"v2-etag\"")], ""),
            http_response("412 Precondition Failed", &[], ""),
        ]);
        let mut config_412 = WebDavConfig::new(server_412.endpoint_url());
        config_412.allow_insecure_local_http = true;
        config_412.max_retries = 0;
        let remote_412 = WebDavRemote::new(config_412, WebDavAuth::None).expect("valid config");

        let result_412 = remote_412.get_object("Note.nom");
        assert!(
            matches!(result_412, Err(RemoteError::Unavailable { .. })),
            "412 on conditional re-GET must map to RemoteError::Unavailable, got {result_412:?}"
        );
        let requests_412 = server_412.requests();
        assert_eq!(requests_412.len(), 3);
        assert!(
            requests_412[2]
                .lines()
                .any(|line| line.eq_ignore_ascii_case("if-match: \"v2-etag\"")),
            "412 re-GET must carry If-Match header: {:?}",
            requests_412[2]
        );
    }

    #[test]
    fn get_object_missing_etag_maps_concurrent_delete_404_to_none() {
        // 1. Concurrent delete observed during HEAD fallback -> Ok(None).
        let server_head_404 = ScriptedHttpServer::start(vec![
            http_response("200 OK", &[], "stale"),
            http_response("404 Not Found", &[], ""),
        ]);
        let mut config_head = WebDavConfig::new(server_head_404.endpoint_url());
        config_head.allow_insecure_local_http = true;
        config_head.max_retries = 0;
        let remote_head = WebDavRemote::new(config_head, WebDavAuth::None).expect("valid config");
        assert!(
            remote_head
                .get_object("Note.nom")
                .expect("HEAD 404 returns Ok(None)")
                .is_none(),
            "HEAD 404 during missing-ETag fallback must return Ok(None)"
        );

        // 2. Concurrent delete observed during PROPFIND fallback -> Ok(None).
        let server_propfind_404 = ScriptedHttpServer::start(vec![
            http_response("200 OK", &[], "stale"),
            http_response("405 Method Not Allowed", &[], ""),
            http_response("404 Not Found", &[], ""),
        ]);
        let mut config_propfind = WebDavConfig::new(server_propfind_404.endpoint_url());
        config_propfind.allow_insecure_local_http = true;
        config_propfind.max_retries = 0;
        let remote_propfind =
            WebDavRemote::new(config_propfind, WebDavAuth::None).expect("valid config");
        assert!(
            remote_propfind
                .get_object("Note.nom")
                .expect("PROPFIND 404 returns Ok(None)")
                .is_none(),
            "PROPFIND 404 during missing-ETag fallback must return Ok(None)"
        );

        // 3. Concurrent delete observed during conditional If-Match re-GET -> Ok(None).
        let server_reget_404 = ScriptedHttpServer::start(vec![
            http_response("200 OK", &[], "stale"),
            http_response("200 OK", &[("ETag", "\"v2-etag\"")], ""),
            http_response("404 Not Found", &[], ""),
        ]);
        let mut config_reget = WebDavConfig::new(server_reget_404.endpoint_url());
        config_reget.allow_insecure_local_http = true;
        config_reget.max_retries = 0;
        let remote_reget = WebDavRemote::new(config_reget, WebDavAuth::None).expect("valid config");
        assert!(
            remote_reget
                .get_object("Note.nom")
                .expect("conditional GET 404 returns Ok(None)")
                .is_none(),
            "404 on conditional If-Match re-GET must return Ok(None)"
        );
    }

    struct ConcurrentPropfindServer {
        handle: Option<JoinHandle<()>>,
        peak_concurrency: Arc<AtomicUsize>,
        port: u16,
        request_count: Arc<AtomicUsize>,
        shutdown: Arc<AtomicBool>,
    }

    impl ConcurrentPropfindServer {
        fn start(
            responses_by_path: BTreeMap<String, String>,
            inject_first_drift_404_path: Option<String>,
            hold_first_wave_target: usize,
        ) -> Self {
            let listener = TcpListener::bind("127.0.0.1:0").expect("bind concurrent listener");
            let port = listener.local_addr().expect("listener addr").port();
            let shutdown = Arc::new(AtomicBool::new(false));
            let shutdown_clone = Arc::clone(&shutdown);
            let active_requests = Arc::new(AtomicUsize::new(0));
            let peak_concurrency = Arc::new(AtomicUsize::new(0));
            let peak_clone = Arc::clone(&peak_concurrency);
            let request_count = Arc::new(AtomicUsize::new(0));
            let count_clone = Arc::clone(&request_count);
            let drift_fired = Arc::new(AtomicBool::new(false));
            let drift_target = Arc::new(inject_first_drift_404_path);
            let wave_gate = Arc::new((Mutex::new((0_usize, false)), Condvar::new()));
            let responses = Arc::new(responses_by_path);

            let handle = thread::spawn(move || {
                let mut workers: Vec<JoinHandle<()>> = Vec::new();
                while !shutdown_clone.load(Ordering::Acquire) {
                    let Ok((mut stream, _)) = listener.accept() else {
                        break;
                    };
                    if shutdown_clone.load(Ordering::Acquire) {
                        break;
                    }
                    let active_ref = Arc::clone(&active_requests);
                    let peak_ref = Arc::clone(&peak_clone);
                    let count_ref = Arc::clone(&count_clone);
                    let drift_ref = Arc::clone(&drift_fired);
                    let drift_path = Arc::clone(&drift_target);
                    let gate_ref = Arc::clone(&wave_gate);
                    let responses_ref = Arc::clone(&responses);

                    workers.push(thread::spawn(move || {
                        let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                        let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));
                        let request_head = read_http_request(&mut stream);
                        let request_path = request_head
                            .lines()
                            .next()
                            .and_then(|line| line.split_ascii_whitespace().nth(1))
                            .unwrap_or("")
                            .to_owned();
                        if request_path.is_empty() {
                            return;
                        }
                        count_ref.fetch_add(1, Ordering::Relaxed);
                        let is_child_collection = request_path != "/dav/" && request_path != "/dav";
                        if is_child_collection {
                            let current = active_ref.fetch_add(1, Ordering::SeqCst) + 1;
                            peak_ref.fetch_max(current, Ordering::SeqCst);
                            if hold_first_wave_target > 1 {
                                let (lock, cvar) = &*gate_ref;
                                if let Ok(mut guard) = lock.lock() {
                                    if !guard.1 {
                                        guard.0 += 1;
                                        if guard.0 >= hold_first_wave_target {
                                            // Hold briefly so any excess (>4) worker would enter too.
                                            drop(guard);
                                            thread::sleep(Duration::from_millis(20));
                                            if let Ok(mut release_guard) = lock.lock() {
                                                release_guard.1 = true;
                                                cvar.notify_all();
                                            }
                                        } else {
                                            let _ = cvar.wait_timeout_while(
                                                guard,
                                                Duration::from_millis(500),
                                                |state| !state.1,
                                            );
                                        }
                                    }
                                }
                            }
                        }

                        let response_text = if drift_path.as_deref() == Some(request_path.as_str())
                            && !drift_ref.swap(true, Ordering::SeqCst)
                        {
                            http_response("404 Not Found", &[], "")
                        } else if let Some(xml) = responses_ref.get(&request_path) {
                            http_response("207 Multi-Status", &[], xml)
                        } else {
                            http_response("404 Not Found", &[], "")
                        };
                        let _ = stream.write_all(response_text.as_bytes());
                        let _ = stream.flush();
                        if is_child_collection {
                            active_ref.fetch_sub(1, Ordering::SeqCst);
                        }
                    }));
                }
                for worker in workers {
                    let _ = worker.join();
                }
            });
            Self {
                handle: Some(handle),
                peak_concurrency,
                port,
                request_count,
                shutdown,
            }
        }

        fn endpoint_url(&self) -> String {
            format!("http://127.0.0.1:{}/dav", self.port)
        }

        fn peak_concurrency(&self) -> usize {
            self.peak_concurrency.load(Ordering::SeqCst)
        }

        fn request_count(&self) -> usize {
            self.request_count.load(Ordering::Relaxed)
        }
    }

    impl Drop for ConcurrentPropfindServer {
        fn drop(&mut self) {
            self.shutdown.store(true, Ordering::Release);
            let _ = TcpStream::connect(("127.0.0.1", self.port));
            if let Some(handle) = self.handle.take() {
                let _ = handle.join();
            }
        }
    }

    #[test]
    fn list_objects_parallelizes_bfs_levels_bounded_to_four_concurrent_requests_and_cancels_on_drift_404(
    ) {
        let mut responses = BTreeMap::new();
        let mut expected_paths = Vec::new();
        let mut root_xml = String::from("<d:multistatus xmlns:d=\"DAV:\">");
        for folder_index in 0..8usize {
            let folder_name = format!("dir_{folder_index:02}");
            let _ = write!(
                root_xml,
                "<d:response><d:href>/dav/{folder_name}/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>"
            );
            let mut folder_xml = String::from("<d:multistatus xmlns:d=\"DAV:\">");
            let file_path = format!("{folder_name}/index.nom");
            expected_paths.push(file_path.clone());
            let _ = write!(
                folder_xml,
                "<d:response><d:href>/dav/{file_path}</d:href><d:propstat><d:prop><d:getetag>\"etag-{folder_index}-root\"</d:getetag><d:getcontentlength>32</d:getcontentlength></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>"
            );
            for sub_name in ["sub_a", "sub_b"] {
                let sub_path = format!("{folder_name}/{sub_name}");
                let _ = write!(
                    folder_xml,
                    "<d:response><d:href>/dav/{sub_path}/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>"
                );
                let leaf_path = format!("{sub_path}/leaf.nom");
                expected_paths.push(leaf_path.clone());
                let leaf_xml = format!(
                    "<d:multistatus xmlns:d=\"DAV:\"><d:response><d:href>/dav/{leaf_path}</d:href><d:propstat><d:prop><d:getetag>\"etag-{folder_index}-{sub_name}\"</d:getetag><d:getcontentlength>64</d:getcontentlength></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>"
                );
                responses.insert(format!("/dav/{sub_path}/"), leaf_xml);
            }
            folder_xml.push_str("</d:multistatus>");
            responses.insert(format!("/dav/{folder_name}/"), folder_xml);
        }
        root_xml.push_str("</d:multistatus>");
        responses.insert("/dav/".to_owned(), root_xml);
        expected_paths.sort();

        // 1. Multi-folder BFS executes in parallel with peak concurrency in [2, 4] and exact sorted output.
        let parallel_server =
            ConcurrentPropfindServer::start(responses.clone(), None, MAX_CONCURRENT_LIST_REQUESTS);
        let mut config = WebDavConfig::new(parallel_server.endpoint_url());
        config.allow_insecure_local_http = true;
        config.max_retries = 0;
        let remote = WebDavRemote::new(config, WebDavAuth::None).expect("valid parallel config");

        let objects = remote
            .list_objects()
            .expect("parallel multi-folder list_objects succeeds");
        let actual_paths: Vec<String> = objects.iter().map(|meta| meta.path.clone()).collect();
        assert_eq!(
            actual_paths, expected_paths,
            "parallel BFS must produce identical deterministic BTreeMap output"
        );
        let peak = parallel_server.peak_concurrency();
        assert!(
            peak >= 2,
            "multi-folder BFS level must execute concurrently across workers, observed peak={peak}"
        );
        assert!(
            peak <= MAX_CONCURRENT_LIST_REQUESTS,
            "multi-folder BFS peak concurrency {peak} must stay bounded <= {MAX_CONCURRENT_LIST_REQUESTS}"
        );
        assert_eq!(parallel_server.request_count(), 25);

        // 2. Single-shot child 404 triggers atomic level cancellation and full deterministic restart.
        let drift_server =
            ConcurrentPropfindServer::start(responses, Some("/dav/dir_00/".to_owned()), 1);
        let mut drift_config = WebDavConfig::new(drift_server.endpoint_url());
        drift_config.allow_insecure_local_http = true;
        drift_config.max_retries = 0;
        let drift_remote =
            WebDavRemote::new(drift_config, WebDavAuth::None).expect("valid drift config");

        let drift_objects = drift_remote
            .list_objects()
            .expect("drift-404 restart must converge to complete listing");
        let drift_paths: Vec<String> = drift_objects.into_iter().map(|meta| meta.path).collect();
        assert_eq!(drift_paths, expected_paths);
        let retries = drift_remote.take_retry_diagnostics();
        assert_eq!(retries.len(), 1);
        assert_eq!(retries[0].reason, "tree_drift_404");
        assert_eq!(retries[0].status, Some(404));
        assert!(
            drift_server.peak_concurrency() <= MAX_CONCURRENT_LIST_REQUESTS,
            "drift restart must preserve <= {MAX_CONCURRENT_LIST_REQUESTS} concurrency cap"
        );
    }

    #[test]
    fn list_objects_skips_vanished_object_when_etag_fallback_returns_not_found() {
        let xml = concat!(
            "<d:multistatus xmlns:d=\"DAV:\">",
            "<d:response><d:href>/dav/Gone.nom</d:href><d:propstat><d:prop><d:getcontentlength>4</d:getcontentlength></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>",
            "<d:response><d:href>/dav/Alive.nom</d:href><d:propstat><d:prop><d:getetag>\"alive-1\"</d:getetag><d:getcontentlength>8</d:getcontentlength></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>",
            "</d:multistatus>"
        );
        let server = ScriptedHttpServer::start(vec![
            http_response("207 Multi-Status", &[], xml),
            http_response("404 Not Found", &[], ""),
        ]);
        let mut config = WebDavConfig::new(server.endpoint_url());
        config.allow_insecure_local_http = true;
        config.max_retries = 0;
        let remote = WebDavRemote::new(config, WebDavAuth::None).expect("valid config");

        let objects = remote
            .list_objects()
            .expect("list_objects must skip vanished file on ETag fallback 404");
        assert_eq!(objects.len(), 1);
        assert_eq!(objects[0].path, "Alive.nom");
        assert_eq!(objects[0].etag.as_str(), "\"alive-1\"");
    }

    #[test]
    fn put_object_if_match_404_maps_directly_to_precondition_failed_and_mkcol_rejects_redirects() {
        // 1. If-Match PUT receiving 404 maps straight to PreconditionFailed with zero MKCOL retries.
        let server_if_match =
            ScriptedHttpServer::start(vec![http_response("404 Not Found", &[], "")]);
        let mut config_if_match = WebDavConfig::new(server_if_match.endpoint_url());
        config_if_match.allow_insecure_local_http = true;
        config_if_match.max_retries = 0;
        let remote_if_match =
            WebDavRemote::new(config_if_match, WebDavAuth::None).expect("valid config");
        let if_match_result = remote_if_match.put_object(
            "Notes/Deleted.nom",
            b"updated",
            PutCondition::IfMatch(RemoteEtag::new("\"v1\"").expect("etag")),
        );
        assert!(
            matches!(if_match_result, Err(RemoteError::PreconditionFailed { .. })),
            "If-Match 404 must map directly to PreconditionFailed, got {if_match_result:?}"
        );
        assert_eq!(server_if_match.requests().len(), 1);

        // 2. MKCOL returning 301/302 redirect must fail instead of being treated as success.
        for redirect_status in ["301 Moved Permanently", "302 Found"] {
            let server_redirect = ScriptedHttpServer::start(vec![
                http_response("409 Conflict", &[], ""),
                http_response(redirect_status, &[("Location", "/dav/Notes/")], ""),
            ]);
            let mut config_redirect = WebDavConfig::new(server_redirect.endpoint_url());
            config_redirect.allow_insecure_local_http = true;
            config_redirect.max_retries = 0;
            let remote_redirect =
                WebDavRemote::new(config_redirect, WebDavAuth::None).expect("valid config");
            let redirect_result =
                remote_redirect.put_object("Notes/Item.nom", b"body", PutCondition::IfNoneMatch);
            assert!(
                matches!(redirect_result, Err(RemoteError::Io { .. })),
                "MKCOL {redirect_status} must be rejected, got {redirect_result:?}"
            );
            assert_eq!(server_redirect.requests().len(), 2);
        }
    }

    #[test]
    fn large_if_none_match_put_preflights_mkcol_once_and_caches_known_collections() {
        let large_payload = vec![b'A'; LARGE_PUT_MKCOL_PREFLIGHT_BYTES];
        let server = ScriptedHttpServer::start(vec![
            http_response("201 Created", &[], ""),
            http_response("201 Created", &[("ETag", "\"big-1\"")], ""),
            http_response("201 Created", &[("ETag", "\"big-2\"")], ""),
        ]);
        let mut config = WebDavConfig::new(server.endpoint_url());
        config.allow_insecure_local_http = true;
        config.max_retries = 0;
        let remote = WebDavRemote::new(config, WebDavAuth::None).expect("valid config");

        let etag1 = remote
            .put_object("Assets/One.bin", &large_payload, PutCondition::IfNoneMatch)
            .expect("first large put");
        assert_eq!(etag1.as_str(), "\"big-1\"");

        let etag2 = remote
            .put_object("Assets/Two.bin", &large_payload, PutCondition::IfNoneMatch)
            .expect("second large put in cached collection");
        assert_eq!(etag2.as_str(), "\"big-2\"");

        let requests = server.requests();
        assert_eq!(requests.len(), 3);
        assert!(requests[0].starts_with("MKCOL /dav/Assets/ "));
        assert!(requests[1].starts_with("PUT /dav/Assets/One.bin "));
        assert!(requests[2].starts_with("PUT /dav/Assets/Two.bin "));
    }

    #[test]
    fn keep_alive_response_drain_reuses_single_tcp_connection_across_requests() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind keep-alive listener");
        let port = listener.local_addr().expect("addr").port();
        let accepted_connections = Arc::new(AtomicUsize::new(0));
        let accepted_clone = Arc::clone(&accepted_connections);

        let server_handle = thread::spawn(move || {
            let Ok((mut stream, _)) = listener.accept() else {
                return;
            };
            accepted_clone.fetch_add(1, Ordering::SeqCst);
            let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
            let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));
            for index in 0..2usize {
                let request_head = read_http_request(&mut stream);
                if request_head.is_empty() {
                    break;
                }
                let body = "small-ok-body";
                let response = format!(
                    "HTTP/1.1 201 Created\r\nETag: \"e{index}\"\r\nContent-Length: {}\r\nConnection: keep-alive\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(response.as_bytes());
                let _ = stream.flush();
            }
        });

        let mut config = WebDavConfig::new(format!("http://127.0.0.1:{port}/dav"));
        config.allow_insecure_local_http = true;
        config.max_retries = 0;
        let remote = WebDavRemote::new(config, WebDavAuth::None).expect("valid config");

        let first = remote
            .put_object("First.nom", b"a", PutCondition::IfNoneMatch)
            .expect("first put");
        assert_eq!(first.as_str(), "\"e0\"");
        let second = remote
            .put_object("Second.nom", b"b", PutCondition::IfNoneMatch)
            .expect("second put on pooled connection");
        assert_eq!(second.as_str(), "\"e1\"");

        server_handle.join().expect("join keep-alive server");
        assert_eq!(
            accepted_connections.load(Ordering::SeqCst),
            1,
            "drained small responses must reuse the pooled HTTP/1.1 keep-alive connection"
        );
    }
}
