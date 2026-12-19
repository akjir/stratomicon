// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Desktop-only embedded HTTP/MCP server lifecycle controller for `stratomicon-app`.
//!
//! On Android (`target_os = "android"`), `stratomicon-server` is excluded at compile time and
//! all lifecycle operations cleanly report mobile unavailability.

use std::net::SocketAddr;
#[cfg(not(target_os = "android"))]
use std::net::ToSocketAddrs;
use std::sync::{Arc, Mutex};
#[cfg(not(target_os = "android"))]
use std::time::Duration;

use stratomicon_core::CoreApi;
#[cfg(not(target_os = "android"))]
use stratomicon_server::{
    api_token_from_env, spawn_http_server, validate_auth_token, RunningServerHandle, ServerState,
};
#[cfg(not(target_os = "android"))]
use tokio::runtime::{Builder as TokioRuntimeBuilder, Runtime as TokioRuntime};

use crate::error::IpcError;

/// Maximum duration waited when tearing down the embedded server Tokio runtime on drop.
#[cfg(not(target_os = "android"))]
const SERVER_RUNTIME_SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(3);

/// Manages an optional in-process `stratomicon-server` instance on desktop targets (Linux/Windows).
pub struct EmbeddedServerManager {
    #[cfg(not(target_os = "android"))]
    handle: Option<RunningServerHandle>,
    #[cfg(not(target_os = "android"))]
    runtime: Option<TokioRuntime>,
}

impl EmbeddedServerManager {
    /// Creates an idle embedded server manager without spawning worker threads until started.
    #[must_use]
    pub const fn new() -> Self {
        Self {
            #[cfg(not(target_os = "android"))]
            handle: None,
            #[cfg(not(target_os = "android"))]
            runtime: None,
        }
    }

    /// Returns true on desktop platforms (Linux and Windows) and false on Android mobile.
    #[must_use]
    pub const fn is_desktop_supported() -> bool {
        cfg!(not(target_os = "android"))
    }

    /// Returns the active bound socket address if the embedded server is currently running.
    #[must_use]
    pub fn listen_address(&self) -> Option<SocketAddr> {
        #[cfg(not(target_os = "android"))]
        {
            self.handle
                .as_ref()
                .filter(|handle| handle.is_running())
                .map(RunningServerHandle::local_addr)
        }
        #[cfg(target_os = "android")]
        {
            None
        }
    }

    /// Starts the embedded HTTP/MCP server sharing `core` on `raw_bind_address` (desktop only).
    ///
    /// # Errors
    ///
    /// Returns [`IpcError::ServerUnavailableOnMobile`] on Android,
    /// [`IpcError::InvalidServerBindAddress`] for malformed bind addresses, or
    /// [`IpcError::ServerStartFailed`] when socket binding fails.
    pub fn start(
        &mut self,
        core: Arc<Mutex<CoreApi>>,
        raw_bind_address: &str,
    ) -> Result<SocketAddr, IpcError> {
        #[cfg(target_os = "android")]
        {
            let _ = (core, raw_bind_address);
            Err(IpcError::ServerUnavailableOnMobile)
        }

        #[cfg(not(target_os = "android"))]
        {
            let auth_token = api_token_from_env().map_err(|_| IpcError::ServerStartFailed)?;
            self.start_with_token(core, raw_bind_address, auth_token.as_deref())
        }
    }

    /// Starts the embedded HTTP/MCP server with an explicit optional bearer token (desktop only).
    ///
    /// # Errors
    ///
    /// Returns [`IpcError::InvalidServerBindAddress`] for malformed or unsupported bind addresses,
    /// or [`IpcError::ServerStartFailed`] when the bearer token is invalid or socket binding fails.
    #[cfg(not(target_os = "android"))]
    pub(crate) fn start_with_token(
        &mut self,
        core: Arc<Mutex<CoreApi>>,
        raw_bind_address: &str,
        raw_auth_token: Option<&str>,
    ) -> Result<SocketAddr, IpcError> {
        if let Some(existing) = self.listen_address() {
            return Ok(existing);
        }
        let bind_address = resolve_bind_address(raw_bind_address)?;
        let auth_token = match raw_auth_token {
            Some(token) => {
                Some(validate_auth_token(token).map_err(|_| IpcError::ServerStartFailed)?)
            }
            None => None,
        };

        let runtime = self.ensure_runtime()?;
        let server_state = ServerState::from_shared_core(core).with_auth_token(auth_token);
        let handle = runtime
            .block_on(spawn_http_server(bind_address, server_state))
            .map_err(|_| IpcError::ServerStartFailed)?;
        let actual_address = handle.local_addr();
        self.handle = Some(handle);
        Ok(actual_address)
    }

    /// Stops the running embedded HTTP/MCP server cleanly and releases its TCP port (desktop only).
    ///
    /// # Errors
    ///
    /// Returns [`IpcError::ServerUnavailableOnMobile`] on Android.
    pub fn stop(&mut self) -> Result<(), IpcError> {
        if !Self::is_desktop_supported() {
            return Err(IpcError::ServerUnavailableOnMobile);
        }

        #[cfg(not(target_os = "android"))]
        {
            if let Some(handle) = self.handle.take() {
                if let Some(runtime) = self.runtime.as_ref() {
                    runtime.block_on(handle.stop());
                }
            }
            Ok(())
        }

        #[cfg(target_os = "android")]
        {
            Err(IpcError::ServerUnavailableOnMobile)
        }
    }

    /// Lazily builds a compact 2-worker Tokio runtime for the embedded desktop HTTP/MCP server.
    #[cfg(not(target_os = "android"))]
    fn ensure_runtime(&mut self) -> Result<&TokioRuntime, IpcError> {
        if self.runtime.is_none() {
            let built = TokioRuntimeBuilder::new_multi_thread()
                .worker_threads(2)
                .thread_name("stratomicon-embedded-server")
                .enable_all()
                .build()
                .map_err(|_| IpcError::ServerStartFailed)?;
            self.runtime = Some(built);
        }
        self.runtime.as_ref().ok_or(IpcError::ServerStartFailed)
    }
}

impl Default for EmbeddedServerManager {
    fn default() -> Self {
        Self::new()
    }
}

impl Drop for EmbeddedServerManager {
    fn drop(&mut self) {
        let _ = self.stop();
        #[cfg(not(target_os = "android"))]
        if let Some(runtime) = self.runtime.take() {
            runtime.shutdown_timeout(SERVER_RUNTIME_SHUTDOWN_TIMEOUT);
        }
    }
}

/// Parses an IP:port socket address or resolves `localhost:<port>` to a loopback address.
#[cfg(not(target_os = "android"))]
fn resolve_bind_address(raw_bind_address: &str) -> Result<SocketAddr, IpcError> {
    let trimmed = raw_bind_address.trim();
    if trimmed.is_empty() {
        return Err(IpcError::InvalidServerBindAddress);
    }
    if let Ok(parsed) = trimmed.parse::<SocketAddr>() {
        return Ok(parsed);
    }
    let Some((host, port_text)) = trimmed.rsplit_once(':') else {
        return Err(IpcError::InvalidServerBindAddress);
    };
    if !host.eq_ignore_ascii_case("localhost") {
        return Err(IpcError::InvalidServerBindAddress);
    }
    let port = port_text
        .parse::<u16>()
        .map_err(|_| IpcError::InvalidServerBindAddress)?;
    let mut resolved = (host, port)
        .to_socket_addrs()
        .map_err(|_| IpcError::InvalidServerBindAddress)?;
    let first = resolved.next();
    if let Some(first_address) = first {
        if first_address.is_ipv4() {
            return Ok(first_address);
        }
        return Ok(resolved.find(SocketAddr::is_ipv4).unwrap_or(first_address));
    }
    Err(IpcError::InvalidServerBindAddress)
}

#[cfg(all(test, not(target_os = "android")))]
mod tests {
    use std::io::{Read, Write};
    use std::net::TcpStream;
    use std::time::Instant;

    use stratomicon_core::RuntimeMode;

    use super::*;

    #[test]
    fn embedded_server_stop_returns_promptly_with_active_sse_client() {
        let core = Arc::new(Mutex::new(CoreApi::new(RuntimeMode::LocalVault)));
        let mut manager = EmbeddedServerManager::new();
        let listen = manager
            .start(core, "127.0.0.1:0")
            .expect("embedded server must bind ephemeral port");

        let mut stream = TcpStream::connect(listen).expect("connect to SSE endpoint");
        stream
            .set_read_timeout(Some(Duration::from_secs(2)))
            .expect("set read timeout");
        let request = format!(
            "GET /api/events HTTP/1.1\r\nHost: {listen}\r\nAccept: text/event-stream\r\n\r\n"
        );
        stream
            .write_all(request.as_bytes())
            .expect("write SSE request");

        let mut header_buffer = [0_u8; 512];
        let header_bytes = stream
            .read(&mut header_buffer)
            .expect("read initial SSE headers");
        let header_text = String::from_utf8_lossy(&header_buffer[..header_bytes]);
        assert!(
            header_text.starts_with("HTTP/1.1 200 OK"),
            "expected HTTP 200 SSE stream response: {header_text}"
        );

        let started_stop = Instant::now();
        manager
            .stop()
            .expect("stopping server with open SSE client must succeed");
        let stop_elapsed = started_stop.elapsed();
        assert!(
            stop_elapsed < Duration::from_secs(2),
            "server stop hung with active SSE client ({stop_elapsed:?})"
        );
        assert!(manager.listen_address().is_none());
        drop(stream);
    }

    #[test]
    fn embedded_server_resolves_localhost_bind_address_and_rejects_invalid_hosts() {
        let core = Arc::new(Mutex::new(CoreApi::new(RuntimeMode::LocalVault)));
        let mut manager = EmbeddedServerManager::new();
        let listen = manager
            .start(Arc::clone(&core), "localhost:0")
            .expect("embedded server must resolve localhost:0");
        assert!(
            listen.ip().is_loopback(),
            "resolved localhost must be loopback: {listen}"
        );
        manager.stop().expect("stop localhost server");

        assert!(matches!(
            manager.start(Arc::clone(&core), "example.com:3847"),
            Err(IpcError::InvalidServerBindAddress)
        ));
        assert!(matches!(
            manager.start(Arc::clone(&core), "localhost:notaport"),
            Err(IpcError::InvalidServerBindAddress)
        ));
        assert!(matches!(
            manager.start(core, "   "),
            Err(IpcError::InvalidServerBindAddress)
        ));
    }

    #[test]
    fn embedded_server_enforces_configured_bearer_token() {
        let core = Arc::new(Mutex::new(CoreApi::new(RuntimeMode::LocalVault)));
        let mut manager = EmbeddedServerManager::new();
        assert!(matches!(
            manager.start_with_token(Arc::clone(&core), "127.0.0.1:0", Some("bad token")),
            Err(IpcError::ServerStartFailed)
        ));

        let listen = manager
            .start_with_token(core, "127.0.0.1:0", Some("embedded-secret-token"))
            .expect("embedded server must start with valid bearer token");

        let unauthorized =
            send_http_get(listen, "/api/runtime/status", None).expect("unauthorized request");
        assert!(
            unauthorized.starts_with("HTTP/1.1 401"),
            "missing bearer token must be rejected with 401: {unauthorized}"
        );

        let wrong_token = send_http_get(listen, "/api/runtime/status", Some("wrong-token"))
            .expect("wrong-token request");
        assert!(
            wrong_token.starts_with("HTTP/1.1 401"),
            "wrong bearer token must be rejected with 401: {wrong_token}"
        );

        let authorized =
            send_http_get(listen, "/api/runtime/status", Some("embedded-secret-token"))
                .expect("authorized request");
        assert!(
            authorized.starts_with("HTTP/1.1 200 OK"),
            "valid bearer token must succeed with 200: {authorized}"
        );

        manager.stop().expect("stop authenticated server");
    }

    fn send_http_get(
        listen: SocketAddr,
        path: &str,
        bearer_token: Option<&str>,
    ) -> std::io::Result<String> {
        let mut stream = TcpStream::connect(listen)?;
        stream.set_read_timeout(Some(Duration::from_secs(2)))?;
        let auth_header = bearer_token
            .map(|token| format!("Authorization: Bearer {token}\r\n"))
            .unwrap_or_default();
        let request = format!(
            "GET {path} HTTP/1.1\r\nHost: {listen}\r\n{auth_header}Connection: close\r\n\r\n"
        );
        stream.write_all(request.as_bytes())?;
        let mut response = String::new();
        stream.read_to_string(&mut response)?;
        Ok(response)
    }
}
