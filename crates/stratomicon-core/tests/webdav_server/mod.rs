// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Embedded local RFC 4918 `WebDAV` test server backed by `axum` with configurable XML namespace
//! dialects, strong/weak `ETag` modes, strict `If-Match` / `If-None-Match` -> `412` CAS semantics,
//! `MKCOL` parent-collection enforcement, Basic/Bearer auth verification, and injectable network
//! faults (HTTP `423`/`429`/`503`, `412` concurrent upload races, artificial delays, and real TCP
//! connection drops).

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::fmt::Write as _;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use axum::body::{to_bytes, Body};
use axum::extract::State;
use axum::http::header::{HeaderName, HeaderValue};
use axum::http::{header, Request, Response, StatusCode};
use axum::Router;
use stratomicon_library::{encode_base64, percent_decode_utf8, sha256_hex};
use tokio::io::copy_bidirectional;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{oneshot, Notify};

/// Maximum request body accepted by the embedded test `WebDAV` server (`16 MiB`).
const MAX_TEST_BODY_BYTES: usize = 16 * 1024 * 1024;

/// URL mount prefix served by [`TestWebDavServer`].
const DAV_MOUNT_PREFIX: &str = "/dav";

/// XML namespace formatting dialect emitted by `PROPFIND` responses.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum XmlNamespaceMode {
    /// Apache `mod_dav` style (`<D:multistatus xmlns:D="DAV:">`).
    ApacheUpperD,
    /// Unprefixed default namespace style (`<multistatus xmlns="DAV:">`).
    DefaultNamespace,
    /// Nextcloud / `SabreDAV` style (`<d:multistatus xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns">`)
    /// including non-DAV properties and an extra `404 Not Found` `<d:propstat>`.
    NextcloudLowerD,
}

/// Optional authentication policy enforced by [`TestWebDavServer`].
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum ExpectedAuth {
    /// Require HTTP Basic credentials matching `username` and `password`.
    Basic { password: String, username: String },
    /// Require HTTP Bearer token matching `token`.
    Bearer { token: String },
}

/// One-shot injectable fault consumed by matching incoming `WebDAV` requests.
#[derive(Clone, Debug)]
pub enum InjectedFault {
    /// Delay handling of a matching request by `delay_ms` milliseconds (for timeout testing).
    DelayMs {
        delay_ms: u64,
        method_filter: Option<String>,
    },
    /// Return an injected HTTP status (for example `503`, `429`, `423`, `500`) with optional `Retry-After`.
    HttpStatus {
        method_filter: Option<String>,
        path_contains: Option<String>,
        retry_after: Option<String>,
        status: u16,
    },
    /// Mutate `target_path` right before a matching `PUT` evaluates preconditions, forcing a real `412` race.
    MutateBeforePut {
        new_bytes: Vec<u8>,
        target_path: String,
    },
    /// Return a raw custom XML payload for the next `PROPFIND` (for testing href-escape attacks).
    RawPropfindXml { xml_body: String },
}

/// Recorded HTTP request entry stored by [`TestWebDavServer`] for protocol assertions.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RecordedRequest {
    pub if_match: Option<String>,
    pub if_none_match: Option<String>,
    pub method: String,
    pub path: String,
    pub status: u16,
}

/// Stored file object in the embedded test `WebDAV` server.
#[derive(Clone, Debug)]
struct StoredDavObject {
    bytes: Vec<u8>,
    etag_core: String,
    last_modified: String,
    version: u64,
}

/// Shared mutable state inside [`TestWebDavServer`].
struct WebDavServerState {
    auth: Option<ExpectedAuth>,
    collections: BTreeSet<String>,
    faults: VecDeque<InjectedFault>,
    next_version: u64,
    objects: BTreeMap<String, StoredDavObject>,
    omit_put_etag: bool,
    request_log: Vec<RecordedRequest>,
    weak_etags: bool,
    xml_mode: XmlNamespaceMode,
}

impl Default for WebDavServerState {
    fn default() -> Self {
        let mut collections = BTreeSet::new();
        collections.insert(String::new());
        Self {
            auth: None,
            collections,
            faults: VecDeque::new(),
            next_version: 1,
            objects: BTreeMap::new(),
            omit_put_etag: false,
            request_log: Vec::new(),
            weak_etags: false,
            xml_mode: XmlNamespaceMode::ApacheUpperD,
        }
    }
}

impl WebDavServerState {
    /// Formats `etag_core` according to the active strong vs weak `ETag` mode.
    fn format_etag(&self, etag_core: &str) -> String {
        if self.weak_etags {
            format!("W/\"{etag_core}\"")
        } else {
            format!("\"{etag_core}\"")
        }
    }

    /// Creates a path and all ancestor collections inside the server state.
    fn ensure_collections_recursive(&mut self, relative_collection: &str) {
        let trimmed = relative_collection.trim_matches('/');
        if trimmed.is_empty() {
            return;
        }
        let mut prefix = String::new();
        for segment in trimmed.split('/') {
            if segment.is_empty() {
                continue;
            }
            if !prefix.is_empty() {
                prefix.push('/');
            }
            prefix.push_str(segment);
            self.collections.insert(prefix.clone());
        }
    }

    /// Writes `bytes` to `relative_path`, creating parent collections and advancing version/ETag.
    fn write_object_unchecked(&mut self, relative_path: &str, bytes: Vec<u8>) -> String {
        let normalized = relative_path.trim_matches('/').to_owned();
        if let Some((parent, _)) = normalized.rsplit_once('/') {
            self.ensure_collections_recursive(parent);
        }
        let version = self.next_version;
        self.next_version = self.next_version.saturating_add(1);
        let digest = sha256_hex(&bytes);
        let short_digest = digest.get(..16).unwrap_or(digest.as_str());
        let etag_core = format!("v{version}-{short_digest}");
        let formatted_etag = self.format_etag(&etag_core);
        self.objects.insert(
            normalized,
            StoredDavObject {
                bytes,
                etag_core,
                last_modified: "Wed, 24 Dec 2026 08:00:00 GMT".to_owned(),
                version,
            },
        );
        formatted_etag
    }

    /// Verifies incoming `Authorization` header against configured [`ExpectedAuth`].
    fn check_auth(&self, auth_header: Option<&str>) -> bool {
        let Some(ref expected) = self.auth else {
            return true;
        };
        let Some(actual) = auth_header else {
            return false;
        };
        match expected {
            ExpectedAuth::Basic { password, username } => {
                let encoded = encode_base64(format!("{username}:{password}").as_bytes());
                actual == format!("Basic {encoded}")
            }
            ExpectedAuth::Bearer { token } => actual == format!("Bearer {token}"),
        }
    }

    /// Pops the first matching fault from `faults`, preserving non-matching entries in order.
    fn pop_matching_fault(&mut self, method: &str, relative_path: &str) -> Option<InjectedFault> {
        let position = self.faults.iter().position(|fault| match fault {
            InjectedFault::DelayMs { method_filter, .. } => method_filter
                .as_deref()
                .is_none_or(|filter| filter.eq_ignore_ascii_case(method)),
            InjectedFault::HttpStatus {
                method_filter,
                path_contains,
                ..
            } => {
                let method_ok = method_filter
                    .as_deref()
                    .is_none_or(|filter| filter.eq_ignore_ascii_case(method));
                let path_ok = path_contains
                    .as_deref()
                    .is_none_or(|needle| relative_path.contains(needle));
                method_ok && path_ok
            }
            InjectedFault::MutateBeforePut { target_path, .. } => {
                method.eq_ignore_ascii_case("PUT") && target_path == relative_path
            }
            InjectedFault::RawPropfindXml { .. } => method.eq_ignore_ascii_case("PROPFIND"),
        })?;
        self.faults.remove(position)
    }
}

/// Live handle to an embedded loopback RFC 4918 `WebDAV` server running on a background thread.
pub struct TestWebDavServer {
    disconnect_notify: Arc<Notify>,
    drop_next_connections: Arc<AtomicUsize>,
    endpoint_url: String,
    offline: Arc<AtomicBool>,
    shutdown_tx: Option<oneshot::Sender<()>>,
    state: Arc<Mutex<WebDavServerState>>,
    thread_handle: Option<JoinHandle<()>>,
}

impl TestWebDavServer {
    /// Starts an embedded `WebDAV` server on an ephemeral loopback port (`http://127.0.0.1:<port>/dav`).
    pub fn start() -> Self {
        let state = Arc::new(Mutex::new(WebDavServerState::default()));
        let disconnect_notify = Arc::new(Notify::new());
        let drop_next_connections = Arc::new(AtomicUsize::new(0));
        let offline = Arc::new(AtomicBool::new(false));
        let (addr_tx, addr_rx) = std::sync::mpsc::channel::<SocketAddr>();
        let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();

        let state_bg = Arc::clone(&state);
        let disconnect_bg = Arc::clone(&disconnect_notify);
        let drops_bg = Arc::clone(&drop_next_connections);
        let offline_bg = Arc::clone(&offline);

        let thread_handle = thread::spawn(move || {
            let runtime = tokio::runtime::Builder::new_multi_thread()
                .worker_threads(2)
                .enable_all()
                .build()
                .expect("build test webdav tokio runtime");
            runtime.block_on(async move {
                let inner_listener = TcpListener::bind("127.0.0.1:0")
                    .await
                    .expect("bind inner webdav listener");
                let inner_addr = inner_listener.local_addr().expect("inner addr");

                let outer_listener = TcpListener::bind("127.0.0.1:0")
                    .await
                    .expect("bind outer proxy listener");
                let outer_addr = outer_listener.local_addr().expect("outer addr");
                let _ = addr_tx.send(outer_addr);

                let app = Router::new().fallback(handle_webdav_request).with_state(state_bg);
                let (inner_shutdown_tx, inner_shutdown_rx) = oneshot::channel::<()>();
                let axum_task = tokio::spawn(async move {
                    let _ = axum::serve(inner_listener, app)
                        .with_graceful_shutdown(async move {
                            let _ = inner_shutdown_rx.await;
                        })
                        .await;
                });

                let mut shutdown_rx = shutdown_rx;
                loop {
                    tokio::select! {
                        _ = &mut shutdown_rx => {
                            disconnect_bg.notify_waiters();
                            let _ = inner_shutdown_tx.send(());
                            break;
                        }
                        accepted = outer_listener.accept() => {
                            let Ok((mut client_stream, _)) = accepted else {
                                break;
                            };
                            if offline_bg.load(Ordering::SeqCst) {
                                drop(client_stream);
                                continue;
                            }
                            if decrement_if_positive(&drops_bg) {
                                drop(client_stream);
                                continue;
                            }
                            let conn_disconnect = Arc::clone(&disconnect_bg);
                            tokio::spawn(async move {
                                if let Ok(mut backend_stream) = TcpStream::connect(inner_addr).await {
                                    tokio::select! {
                                        () = conn_disconnect.notified() => {}
                                        _ = copy_bidirectional(&mut client_stream, &mut backend_stream) => {}
                                    }
                                }
                            });
                        }
                    }
                }
                let _ = axum_task.await;
            });
        });

        let addr = addr_rx.recv().expect("receive test webdav server address");
        Self {
            disconnect_notify,
            drop_next_connections,
            endpoint_url: format!("http://{addr}{DAV_MOUNT_PREFIX}"),
            offline,
            shutdown_tx: Some(shutdown_tx),
            state,
            thread_handle: Some(thread_handle),
        }
    }

    /// Returns the base endpoint URL (`http://127.0.0.1:<port>/dav`).
    pub fn endpoint_url(&self) -> &str {
        self.endpoint_url.as_str()
    }

    /// Configures required authentication (`None`, Basic, or Bearer).
    pub fn set_auth(&self, auth: Option<ExpectedAuth>) {
        self.state.lock().expect("lock state").auth = auth;
    }

    /// Sets the XML namespace dialect emitted by `PROPFIND`.
    pub fn set_xml_namespace_mode(&self, mode: XmlNamespaceMode) {
        self.state.lock().expect("lock state").xml_mode = mode;
    }

    /// Toggles weak `W/"..."` `ETag` formatting.
    pub fn set_weak_etags(&self, enabled: bool) {
        self.state.lock().expect("lock state").weak_etags = enabled;
    }

    /// Toggles omitting the `ETag` response header on `PUT` (forcing `HEAD` fallback).
    pub fn set_omit_put_etag(&self, omit: bool) {
        self.state.lock().expect("lock state").omit_put_etag = omit;
    }

    /// Forces the next `count` incoming TCP connections to drop immediately without response
    /// and severs any active pooled keep-alive sockets.
    pub fn drop_next_tcp_connections(&self, count: usize) {
        self.drop_next_connections
            .fetch_add(count, Ordering::SeqCst);
        self.disconnect_notify.notify_waiters();
    }

    /// Toggles complete network blackout (severs active sockets and drops new TCP connections).
    pub fn set_offline(&self, offline: bool) {
        self.offline.store(offline, Ordering::SeqCst);
        if offline {
            self.disconnect_notify.notify_waiters();
        }
    }

    /// Enqueues a one-shot [`InjectedFault`].
    pub fn inject_fault(&self, fault: InjectedFault) {
        self.state
            .lock()
            .expect("lock state")
            .faults
            .push_back(fault);
    }

    /// Creates a collection (and all missing ancestors) on the server directly.
    pub fn seed_collection(&self, relative_collection: &str) {
        self.state
            .lock()
            .expect("lock state")
            .ensure_collections_recursive(relative_collection);
    }

    /// Seeds or overwrites an object directly on the server, returning its formatted `ETag`.
    pub fn seed_object(&self, relative_path: &str, bytes: Vec<u8>) -> String {
        self.state
            .lock()
            .expect("lock state")
            .write_object_unchecked(relative_path, bytes)
    }

    /// Returns stored raw bytes for `relative_path` when present on the server.
    pub fn get_object(&self, relative_path: &str) -> Option<Vec<u8>> {
        let normalized = relative_path.trim_matches('/');
        self.state
            .lock()
            .expect("lock state")
            .objects
            .get(normalized)
            .map(|entry| entry.bytes.clone())
    }

    /// Drains and returns all recorded HTTP requests received so far.
    pub fn take_request_log(&self) -> Vec<RecordedRequest> {
        let mut guard = self.state.lock().expect("lock state");
        std::mem::take(&mut guard.request_log)
    }
}

impl Drop for TestWebDavServer {
    fn drop(&mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
        if let Some(handle) = self.thread_handle.take() {
            let _ = handle.join();
        }
    }
}

/// Atomically decrements `counter` when positive, returning `true` if a drop was consumed.
fn decrement_if_positive(counter: &AtomicUsize) -> bool {
    let mut current = counter.load(Ordering::SeqCst);
    while current > 0 {
        match counter.compare_exchange(current, current - 1, Ordering::SeqCst, Ordering::SeqCst) {
            Ok(_) => return true,
            Err(observed) => current = observed,
        }
    }
    false
}

/// Top-level `axum` fallback handler implementing RFC 4918 `OPTIONS`, `PROPFIND`, `MKCOL`,
/// `HEAD`, `GET`, `PUT`, and `DELETE`.
async fn handle_webdav_request(
    State(state): State<Arc<Mutex<WebDavServerState>>>,
    request: Request<Body>,
) -> Response<Body> {
    let method = request.method().as_str().to_ascii_uppercase();
    let raw_path = request.uri().path().to_owned();
    let auth_header = header_string(&request, header::AUTHORIZATION);
    let if_match = header_string(&request, header::IF_MATCH);
    let if_none_match = header_string(&request, header::IF_NONE_MATCH);
    let depth_header = request
        .headers()
        .get("depth")
        .and_then(|val| val.to_str().ok())
        .map(str::to_owned);
    let body_bytes = to_bytes(request.into_body(), MAX_TEST_BODY_BYTES)
        .await
        .map(|bytes| bytes.to_vec())
        .unwrap_or_default();

    let Some(relative_path) = decode_mount_relative_path(&raw_path) else {
        return simple_response(StatusCode::NOT_FOUND, &[], Vec::new());
    };

    let matched_fault = {
        let mut guard = state.lock().expect("lock state");
        if !guard.check_auth(auth_header.as_deref()) {
            guard.request_log.push(RecordedRequest {
                if_match,
                if_none_match,
                method,
                path: relative_path,
                status: 401,
            });
            return simple_response(
                StatusCode::UNAUTHORIZED,
                &[("www-authenticate", "Basic realm=\"StratomiconTest\"")],
                Vec::new(),
            );
        }
        guard.pop_matching_fault(&method, &relative_path)
    };

    if let Some(fault) = matched_fault {
        match fault {
            InjectedFault::DelayMs { delay_ms, .. } => {
                tokio::time::sleep(Duration::from_millis(delay_ms)).await;
            }
            InjectedFault::HttpStatus {
                status,
                retry_after,
                ..
            } => {
                let mut guard = state.lock().expect("lock state");
                guard.request_log.push(RecordedRequest {
                    if_match,
                    if_none_match,
                    method,
                    path: relative_path,
                    status,
                });
                let code = StatusCode::from_u16(status).unwrap_or(StatusCode::SERVICE_UNAVAILABLE);
                let mut headers_vec = Vec::new();
                if let Some(ref ra) = retry_after {
                    headers_vec.push(("retry-after", ra.as_str()));
                }
                return simple_response(code, &headers_vec, Vec::new());
            }
            InjectedFault::MutateBeforePut {
                target_path,
                new_bytes,
            } => {
                let mut guard = state.lock().expect("lock state");
                let _ = guard.write_object_unchecked(&target_path, new_bytes);
            }
            InjectedFault::RawPropfindXml { xml_body } => {
                let mut guard = state.lock().expect("lock state");
                guard.request_log.push(RecordedRequest {
                    if_match,
                    if_none_match,
                    method,
                    path: relative_path,
                    status: 207,
                });
                return simple_response(
                    StatusCode::MULTI_STATUS,
                    &[("content-type", "application/xml; charset=utf-8")],
                    xml_body.into_bytes(),
                );
            }
        }
    }

    let mut guard = state.lock().expect("lock state");
    let response = match method.as_str() {
        "OPTIONS" => simple_response(
            StatusCode::OK,
            &[
                ("dav", "1, 2"),
                ("allow", "OPTIONS, PROPFIND, MKCOL, HEAD, GET, PUT, DELETE"),
            ],
            Vec::new(),
        ),
        "PROPFIND" => handle_propfind(&guard, &relative_path, depth_header.as_deref()),
        "MKCOL" => handle_mkcol(&mut guard, &relative_path),
        "HEAD" => handle_head(&guard, &relative_path),
        "GET" => handle_get(&guard, &relative_path),
        "PUT" => handle_put(
            &mut guard,
            &relative_path,
            if_match.as_deref(),
            if_none_match.as_deref(),
            body_bytes,
        ),
        "DELETE" => handle_delete(&mut guard, &relative_path, if_match.as_deref()),
        _ => simple_response(StatusCode::METHOD_NOT_ALLOWED, &[], Vec::new()),
    };
    let status = response.status().as_u16();
    guard.request_log.push(RecordedRequest {
        if_match,
        if_none_match,
        method,
        path: relative_path,
        status,
    });
    response
}

/// Handles RFC 4918 `PROPFIND` (`Depth: 0` or `Depth: 1`).
fn handle_propfind(
    state: &WebDavServerState,
    relative_path: &str,
    depth_header: Option<&str>,
) -> Response<Body> {
    let depth = depth_header.unwrap_or("1").trim();
    if let Some(object) = state.objects.get(relative_path) {
        let xml = render_multistatus(state, &[(relative_path, Some(object))]);
        return simple_response(
            StatusCode::MULTI_STATUS,
            &[("content-type", "application/xml; charset=utf-8")],
            xml.into_bytes(),
        );
    }
    if !state.collections.contains(relative_path) {
        return simple_response(StatusCode::NOT_FOUND, &[], Vec::new());
    }

    let mut entries: Vec<(&str, Option<&StoredDavObject>)> = vec![(relative_path, None)];
    if depth != "0" {
        for collection in &state.collections {
            if is_direct_child(relative_path, collection) {
                entries.push((collection.as_str(), None));
            }
        }
        for (path, object) in &state.objects {
            if is_direct_child(relative_path, path) {
                entries.push((path.as_str(), Some(object)));
            }
        }
    }

    let xml = render_multistatus(state, &entries);
    simple_response(
        StatusCode::MULTI_STATUS,
        &[("content-type", "application/xml; charset=utf-8")],
        xml.into_bytes(),
    )
}

/// Handles RFC 4918 `MKCOL` enforcing missing-parent `409 Conflict` and existing `405 Method Not Allowed`.
fn handle_mkcol(state: &mut WebDavServerState, relative_path: &str) -> Response<Body> {
    if relative_path.is_empty()
        || state.collections.contains(relative_path)
        || state.objects.contains_key(relative_path)
    {
        return simple_response(StatusCode::METHOD_NOT_ALLOWED, &[], Vec::new());
    }
    let parent = parent_collection_path(relative_path);
    if !state.collections.contains(parent) {
        return simple_response(StatusCode::CONFLICT, &[], Vec::new());
    }
    state.collections.insert(relative_path.to_owned());
    simple_response(StatusCode::CREATED, &[], Vec::new())
}

/// Handles `HEAD` returning `ETag` and `Content-Length` without body.
fn handle_head(state: &WebDavServerState, relative_path: &str) -> Response<Body> {
    let Some(object) = state.objects.get(relative_path) else {
        return simple_response(StatusCode::NOT_FOUND, &[], Vec::new());
    };
    let etag = state.format_etag(&object.etag_core);
    let len = object.bytes.len().to_string();
    simple_response(
        StatusCode::OK,
        &[
            ("etag", etag.as_str()),
            ("content-length", len.as_str()),
            ("last-modified", object.last_modified.as_str()),
        ],
        Vec::new(),
    )
}

/// Handles `GET` returning raw bytes plus `ETag` and `Last-Modified`.
fn handle_get(state: &WebDavServerState, relative_path: &str) -> Response<Body> {
    let Some(object) = state.objects.get(relative_path) else {
        return simple_response(StatusCode::NOT_FOUND, &[], Vec::new());
    };
    let etag = state.format_etag(&object.etag_core);
    simple_response(
        StatusCode::OK,
        &[
            ("etag", etag.as_str()),
            ("last-modified", object.last_modified.as_str()),
        ],
        object.bytes.clone(),
    )
}

/// Handles CAS `PUT` enforcing missing-parent `409`, `If-None-Match: *` -> `412`, and `If-Match` -> `412`.
fn handle_put(
    state: &mut WebDavServerState,
    relative_path: &str,
    if_match: Option<&str>,
    if_none_match: Option<&str>,
    body: Vec<u8>,
) -> Response<Body> {
    if relative_path.is_empty() || state.collections.contains(relative_path) {
        return simple_response(StatusCode::CONFLICT, &[], Vec::new());
    }
    let parent = parent_collection_path(relative_path);
    if !state.collections.contains(parent) {
        return simple_response(StatusCode::CONFLICT, &[], Vec::new());
    }

    let existing = state.objects.get(relative_path);
    if let Some(inm) = if_none_match {
        if inm.trim() == "*" && existing.is_some() {
            return simple_response(StatusCode::PRECONDITION_FAILED, &[], Vec::new());
        }
    }
    if let Some(im) = if_match {
        let Some(current) = existing else {
            return simple_response(StatusCode::PRECONDITION_FAILED, &[], Vec::new());
        };
        if !etag_header_matches(im, &current.etag_core) {
            return simple_response(StatusCode::PRECONDITION_FAILED, &[], Vec::new());
        }
    }

    let existed = existing.is_some();
    let etag = state.write_object_unchecked(relative_path, body);
    let status = if existed {
        StatusCode::NO_CONTENT
    } else {
        StatusCode::CREATED
    };
    if state.omit_put_etag {
        simple_response(status, &[], Vec::new())
    } else {
        simple_response(status, &[("etag", etag.as_str())], Vec::new())
    }
}

/// Handles CAS `DELETE` enforcing `If-Match` -> `412` and `404` when absent.
fn handle_delete(
    state: &mut WebDavServerState,
    relative_path: &str,
    if_match: Option<&str>,
) -> Response<Body> {
    let Some(existing) = state.objects.get(relative_path) else {
        return simple_response(StatusCode::NOT_FOUND, &[], Vec::new());
    };
    if let Some(im) = if_match {
        if !etag_header_matches(im, &existing.etag_core) {
            return simple_response(StatusCode::PRECONDITION_FAILED, &[], Vec::new());
        }
    }
    let _ = state.objects.remove(relative_path);
    simple_response(StatusCode::NO_CONTENT, &[], Vec::new())
}

/// Compares a client `If-Match` header against the server object's core validator token.
fn etag_header_matches(header_value: &str, expected_core: &str) -> bool {
    let trimmed = header_value.trim();
    if trimmed == "*" {
        return true;
    }
    let stripped = trimmed
        .strip_prefix("W/")
        .or_else(|| trimmed.strip_prefix("w/"))
        .unwrap_or(trimmed)
        .trim()
        .trim_matches('"');
    stripped == expected_core
}

/// Renders an RFC 4918 `207 Multi-Status` XML body using `state.xml_mode`.
fn render_multistatus(
    state: &WebDavServerState,
    entries: &[(&str, Option<&StoredDavObject>)],
) -> String {
    let (prefix, root_open, root_close) = match state.xml_mode {
        XmlNamespaceMode::ApacheUpperD => {
            ("D:", "<D:multistatus xmlns:D=\"DAV:\">", "</D:multistatus>")
        }
        XmlNamespaceMode::DefaultNamespace => {
            ("", "<multistatus xmlns=\"DAV:\">", "</multistatus>")
        }
        XmlNamespaceMode::NextcloudLowerD => (
            "d:",
            "<d:multistatus xmlns:d=\"DAV:\" xmlns:oc=\"http://owncloud.org/ns\">",
            "</d:multistatus>",
        ),
    };

    let mut xml = String::from("<?xml version=\"1.0\" encoding=\"utf-8\"?>");
    xml.push_str(root_open);
    for (relative_path, object) in entries {
        let is_collection = object.is_none();
        let href = encode_dav_href(relative_path, is_collection);
        let _ = write!(xml, "<{prefix}response>");
        let _ = write!(xml, "<{prefix}href>{href}</{prefix}href>");
        let _ = write!(xml, "<{prefix}propstat><{prefix}prop>");
        if let Some(obj) = object {
            let etag = xml_escape(&state.format_etag(&obj.etag_core));
            let _ = write!(xml, "<{prefix}resourcetype/>");
            let _ = write!(xml, "<{prefix}getetag>{etag}</{prefix}getetag>");
            let _ = write!(
                xml,
                "<{prefix}getcontentlength>{}</{prefix}getcontentlength>",
                obj.bytes.len()
            );
            let _ = write!(
                xml,
                "<{prefix}getlastmodified>{}</{prefix}getlastmodified>",
                obj.last_modified
            );
            if state.xml_mode == XmlNamespaceMode::NextcloudLowerD {
                let _ = write!(xml, "<oc:id>nc-obj-{}</oc:id>", obj.version);
            }
        } else {
            let _ = write!(
                xml,
                "<{prefix}resourcetype><{prefix}collection/></{prefix}resourcetype>"
            );
        }
        let _ = write!(
            xml,
            "</{prefix}prop><{prefix}status>HTTP/1.1 200 OK</{prefix}status></{prefix}propstat>"
        );
        if state.xml_mode == XmlNamespaceMode::NextcloudLowerD {
            let _ = write!(
                xml,
                "<{prefix}propstat><{prefix}prop><oc:permissions/></{prefix}prop><{prefix}status>HTTP/1.1 404 Not Found</{prefix}status></{prefix}propstat>"
            );
        }
        let _ = write!(xml, "</{prefix}response>");
    }
    xml.push_str(root_close);
    xml
}

/// Encodes a mount-relative path into a percent-encoded RFC 4918 `<href>` path under `/dav/`.
fn encode_dav_href(relative_path: &str, is_collection: bool) -> String {
    let trimmed = relative_path.trim_matches('/');
    if trimmed.is_empty() {
        return format!("{DAV_MOUNT_PREFIX}/");
    }
    let mut encoded = String::from(DAV_MOUNT_PREFIX);
    for segment in trimmed.split('/') {
        encoded.push('/');
        for byte in segment.as_bytes() {
            if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~') {
                encoded.push(char::from(*byte));
            } else {
                let _ = write!(encoded, "%{byte:02X}");
            }
        }
    }
    if is_collection {
        encoded.push('/');
    }
    xml_escape(&encoded)
}

/// Escapes XML special characters for text nodes.
fn xml_escape(raw: &str) -> String {
    raw.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

/// Decodes a request path under `/dav` into a normalized mount-relative path.
fn decode_mount_relative_path(raw_path: &str) -> Option<String> {
    let stripped = if raw_path == DAV_MOUNT_PREFIX {
        ""
    } else {
        raw_path.strip_prefix(&format!("{DAV_MOUNT_PREFIX}/"))?
    };
    let trimmed = stripped.trim_matches('/');
    if trimmed.is_empty() {
        return Some(String::new());
    }
    let mut segments = Vec::new();
    for segment in trimmed.split('/') {
        if segment.is_empty() {
            continue;
        }
        let decoded = percent_decode_utf8(segment).ok()?;
        if decoded == "." || decoded == ".." || decoded.contains('/') || decoded.contains('\0') {
            return None;
        }
        segments.push(decoded);
    }
    Some(segments.join("/"))
}

/// Returns the parent collection path (`""` for top-level entries).
fn parent_collection_path(relative_path: &str) -> &str {
    relative_path
        .rsplit_once('/')
        .map_or("", |(parent, _)| parent)
}

/// Returns `true` when `candidate` is an immediate child of `parent` collection.
fn is_direct_child(parent: &str, candidate: &str) -> bool {
    if candidate.is_empty() || candidate == parent {
        return false;
    }
    if parent.is_empty() {
        !candidate.contains('/')
    } else {
        candidate
            .strip_prefix(parent)
            .and_then(|rest| rest.strip_prefix('/'))
            .is_some_and(|rest| !rest.is_empty() && !rest.contains('/'))
    }
}

/// Extracts an HTTP header as a UTF-8 string.
fn header_string(request: &Request<Body>, name: header::HeaderName) -> Option<String> {
    request
        .headers()
        .get(name)
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned)
}

/// Builds a simple `axum` response with status, headers, and body bytes.
fn simple_response(status: StatusCode, headers: &[(&str, &str)], body: Vec<u8>) -> Response<Body> {
    let mut builder = Response::builder().status(status);
    for (name, value) in headers {
        if let (Ok(h_name), Ok(h_val)) = (
            HeaderName::from_bytes(name.as_bytes()),
            HeaderValue::from_str(value),
        ) {
            builder = builder.header(h_name, h_val);
        }
    }
    builder
        .body(Body::from(body))
        .expect("build test webdav response")
}
