// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Desktop-only embedded HTTP/MCP server lifecycle controller for `stratomicon-app`.
//!
//! On Android (`target_os = "android"`), `stratomicon-server` is excluded at compile time and
//! all lifecycle operations cleanly report mobile unavailability.

use std::net::SocketAddr;
#[cfg(test)]
use std::sync::{Arc, Mutex};
#[cfg(not(target_os = "android"))]
use std::thread;
#[cfg(not(target_os = "android"))]
use std::time::Duration;

#[cfg(test)]
use stratomicon_core::{CoreApi, MutationSource};
use stratomicon_protocol::CoreBridge;
#[cfg(not(target_os = "android"))]
use stratomicon_server::{
    api_token_from_env, parse_loopback_bind_address, spawn_http_server, validate_auth_token,
    RunningServerHandle, ServerHostMode, ServerState,
};
#[cfg(not(target_os = "android"))]
use tokio::runtime::{
    Builder as TokioRuntimeBuilder, Handle as TokioHandle, Runtime as TokioRuntime,
};

use crate::error::IpcError;

/// Maximum blocking pool threads spawned by the embedded desktop HTTP/MCP server runtime.
#[cfg(not(target_os = "android"))]
const EMBEDDED_SERVER_MAX_BLOCKING_THREADS: usize = 16;

/// Idle keep-alive timeout before shrinking embedded server Tokio blocking threads (`15 s`).
#[cfg(not(target_os = "android"))]
const EMBEDDED_SERVER_THREAD_KEEP_ALIVE_SECS: u64 = 15;

/// Worker thread count for the embedded desktop HTTP/MCP server Tokio runtime.
#[cfg(not(target_os = "android"))]
const EMBEDDED_SERVER_WORKER_THREADS: usize = 2;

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
    /// [`IpcError::InvalidServerBindAddress`] for malformed, non-loopback, or port-0 addresses, or
    /// [`IpcError::ServerStartFailed`] when socket binding fails.
    #[cfg(test)]
    pub(crate) fn start(
        &mut self,
        core: Arc<Mutex<CoreApi>>,
        raw_bind_address: &str,
    ) -> Result<SocketAddr, IpcError> {
        let bridge = CoreBridge::from_shared(core, MutationSource::Api);
        self.start_with_bridge(&bridge, raw_bind_address)
    }

    /// Starts the embedded HTTP/MCP server sharing `bridge` (including lock telemetry) on desktop.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError::ServerUnavailableOnMobile`] on Android,
    /// [`IpcError::InvalidServerBindAddress`] for malformed, non-loopback, or port-0 addresses, or
    /// [`IpcError::ServerStartFailed`] when socket binding fails.
    pub fn start_with_bridge(
        &mut self,
        bridge: &CoreBridge,
        raw_bind_address: &str,
    ) -> Result<SocketAddr, IpcError> {
        #[cfg(target_os = "android")]
        {
            let _ = (bridge, raw_bind_address);
            Err(IpcError::ServerUnavailableOnMobile)
        }

        #[cfg(not(target_os = "android"))]
        {
            let auth_token = api_token_from_env().map_err(|_| IpcError::ServerStartFailed)?;
            self.start_bridge_with_token(bridge, raw_bind_address, auth_token.as_deref())
        }
    }

    /// Starts the embedded HTTP/MCP server with an explicit optional bearer token (desktop only).
    ///
    /// # Errors
    ///
    /// Returns [`IpcError::InvalidServerBindAddress`] for malformed, non-loopback, or port-0
    /// bind addresses, or [`IpcError::ServerStartFailed`] when the bearer token is invalid or
    /// socket binding fails.
    #[cfg(not(target_os = "android"))]
    #[cfg(test)]
    pub(crate) fn start_with_token(
        &mut self,
        core: Arc<Mutex<CoreApi>>,
        raw_bind_address: &str,
        raw_auth_token: Option<&str>,
    ) -> Result<SocketAddr, IpcError> {
        let bridge = CoreBridge::from_shared(core, MutationSource::Api);
        self.start_bridge_with_token(&bridge, raw_bind_address, raw_auth_token)
    }

    /// Starts the embedded HTTP/MCP server from a shared [`CoreBridge`] and optional bearer token.
    #[cfg(not(target_os = "android"))]
    fn start_bridge_with_token(
        &mut self,
        bridge: &CoreBridge,
        raw_bind_address: &str,
        raw_auth_token: Option<&str>,
    ) -> Result<SocketAddr, IpcError> {
        if let Some(existing) = self.listen_address() {
            return Ok(existing);
        }
        let bind_address = parse_loopback_bind_address(raw_bind_address)
            .map_err(|_| IpcError::InvalidServerBindAddress)?;
        let auth_token = match raw_auth_token {
            Some(token) => {
                Some(validate_auth_token(token).map_err(|_| IpcError::ServerStartFailed)?)
            }
            None => None,
        };

        let runtime = self.ensure_runtime()?;
        let server_state = ServerState::from_shared_bridge(bridge, ServerHostMode::Embedded)
            .with_auth_token(auth_token);
        let handle = start_running_handle_safely(runtime, bind_address, server_state)?;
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
                    stop_running_handle_safely(runtime, handle);
                }
            }
            Ok(())
        }

        #[cfg(target_os = "android")]
        {
            Err(IpcError::ServerUnavailableOnMobile)
        }
    }

    /// Lazily builds a compact 2-worker, bounded-blocking-pool Tokio runtime for the embedded server.
    #[cfg(not(target_os = "android"))]
    fn ensure_runtime(&mut self) -> Result<&TokioRuntime, IpcError> {
        if self.runtime.is_none() {
            let built = TokioRuntimeBuilder::new_multi_thread()
                .worker_threads(EMBEDDED_SERVER_WORKER_THREADS)
                .max_blocking_threads(EMBEDDED_SERVER_MAX_BLOCKING_THREADS)
                .thread_keep_alive(Duration::from_secs(EMBEDDED_SERVER_THREAD_KEEP_ALIVE_SECS))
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
        #[cfg(not(target_os = "android"))]
        {
            let handle = self.handle.take();
            let runtime = self.runtime.take();
            if handle.is_none() && runtime.is_none() {
                return;
            }
            if TokioHandle::try_current().is_ok() {
                let worker = thread::Builder::new()
                    .name("stratomicon-server-drop".to_owned())
                    .spawn(move || shutdown_embedded_server(handle, runtime));
                if let Ok(join_handle) = worker {
                    let _ = join_handle.join();
                }
            } else {
                shutdown_embedded_server(handle, runtime);
            }
        }
    }
}

/// Stops an optional [`RunningServerHandle`] and shuts down the embedded Tokio runtime cleanly.
#[cfg(not(target_os = "android"))]
fn shutdown_embedded_server(handle: Option<RunningServerHandle>, runtime: Option<TokioRuntime>) {
    if let (Some(running), Some(active_runtime)) = (handle, runtime.as_ref()) {
        active_runtime.block_on(running.stop());
    }
    if let Some(active_runtime) = runtime {
        active_runtime.shutdown_timeout(SERVER_RUNTIME_SHUTDOWN_TIMEOUT);
    }
}

/// Spawns the embedded HTTP server without panicking when called inside an active Tokio runtime.
#[cfg(not(target_os = "android"))]
fn start_running_handle_safely(
    runtime: &TokioRuntime,
    bind_address: SocketAddr,
    server_state: ServerState,
) -> Result<RunningServerHandle, IpcError> {
    if TokioHandle::try_current().is_ok() {
        let runtime_handle = runtime.handle().clone();
        let worker = thread::Builder::new()
            .name("stratomicon-server-start".to_owned())
            .spawn(move || runtime_handle.block_on(spawn_http_server(bind_address, server_state)))
            .map_err(|_| IpcError::ServerStartFailed)?;
        worker
            .join()
            .map_err(|_| IpcError::ServerStartFailed)?
            .map_err(|_| IpcError::ServerStartFailed)
    } else {
        runtime
            .block_on(spawn_http_server(bind_address, server_state))
            .map_err(|_| IpcError::ServerStartFailed)
    }
}

/// Stops a running embedded server handle without panicking when called inside an active Tokio runtime.
#[cfg(not(target_os = "android"))]
fn stop_running_handle_safely(runtime: &TokioRuntime, handle: RunningServerHandle) {
    if TokioHandle::try_current().is_ok() {
        let runtime_handle = runtime.handle().clone();
        let worker = thread::Builder::new()
            .name("stratomicon-server-stop".to_owned())
            .spawn(move || runtime_handle.block_on(handle.stop()));
        if let Ok(join_handle) = worker {
            let _ = join_handle.join();
        }
    } else {
        runtime.block_on(handle.stop());
    }
}

#[cfg(all(test, not(target_os = "android")))]
mod tests {
    use std::io::{Read, Write};
    use std::net::{TcpListener, TcpStream};
    use std::time::Instant;

    use stratomicon_core::RuntimeMode;

    use super::*;

    fn reserve_loopback_port() -> std::io::Result<u16> {
        let listener = TcpListener::bind("127.0.0.1:0")?;
        Ok(listener.local_addr()?.port())
    }

    #[test]
    fn embedded_server_stop_returns_promptly_with_active_sse_client() {
        let core = Arc::new(Mutex::new(CoreApi::new(RuntimeMode::LocalVault)));
        let mut manager = EmbeddedServerManager::new();
        let bind_address = format!(
            "127.0.0.1:{}",
            reserve_loopback_port().expect("reserve loopback port")
        );
        let listen = manager
            .start(core, &bind_address)
            .expect("embedded server must bind loopback port");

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
    fn embedded_server_enforces_loopback_only_and_rejects_port_zero_and_non_loopback() {
        let core = Arc::new(Mutex::new(CoreApi::new(RuntimeMode::LocalVault)));
        let mut manager = EmbeddedServerManager::new();
        let localhost_address = format!(
            "localhost:{}",
            reserve_loopback_port().expect("reserve localhost port")
        );
        let listen = manager
            .start(Arc::clone(&core), &localhost_address)
            .expect("embedded server must resolve localhost:<nonzero>");
        assert!(
            listen.ip().is_loopback(),
            "resolved localhost must be loopback: {listen}"
        );
        manager.stop().expect("stop localhost server");

        for rejected in [
            "127.0.0.1:0",
            "localhost:0",
            "[::1]:0",
            "0.0.0.0:3847",
            "192.168.1.10:3847",
            "[::]:3847",
            "example.com:3847",
            "localhost:notaport",
            "   ",
        ] {
            assert!(
                matches!(
                    manager.start(Arc::clone(&core), rejected),
                    Err(IpcError::InvalidServerBindAddress)
                ),
                "embedded server must reject `{rejected}` with InvalidServerBindAddress"
            );
        }
    }

    #[test]
    fn embedded_server_enforces_configured_bearer_token() {
        let core = Arc::new(Mutex::new(CoreApi::new(RuntimeMode::LocalVault)));
        let mut manager = EmbeddedServerManager::new();
        let bind_address = format!(
            "127.0.0.1:{}",
            reserve_loopback_port().expect("reserve bearer test port")
        );
        assert!(matches!(
            manager.start_with_token(Arc::clone(&core), &bind_address, Some("bad token")),
            Err(IpcError::ServerStartFailed)
        ));

        let listen = manager
            .start_with_token(core, &bind_address, Some("embedded-secret-token"))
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

    #[tokio::test]
    async fn dropping_embedded_server_inside_tokio_runtime_does_not_panic() {
        let core = Arc::new(Mutex::new(CoreApi::new(RuntimeMode::LocalVault)));
        let bind_address = format!(
            "127.0.0.1:{}",
            reserve_loopback_port().expect("reserve tokio drop port")
        );
        let mut manager = EmbeddedServerManager::new();
        let listen = tokio::task::spawn_blocking(move || {
            let address = manager
                .start(core, &bind_address)
                .expect("start embedded server");
            (manager, address)
        })
        .await
        .expect("spawn_blocking startup");

        let (running_manager, address) = listen;
        assert_eq!(running_manager.listen_address(), Some(address));
        // Dropping inside the active Tokio runtime must offload shutdown cleanly without panicking.
        drop(running_manager);
    }

    #[tokio::test]
    async fn starting_embedded_server_inside_tokio_runtime_does_not_panic() {
        let core = Arc::new(Mutex::new(CoreApi::new(RuntimeMode::LocalVault)));
        let bind_address = format!(
            "127.0.0.1:{}",
            reserve_loopback_port().expect("reserve loopback port")
        );
        let mut manager = EmbeddedServerManager::new();
        let listen = manager
            .start(core, &bind_address)
            .expect("start_with_bridge must not panic when invoked inside a Tokio runtime");
        assert_eq!(manager.listen_address(), Some(listen));
        manager.stop().expect("stop embedded server");
    }

    fn send_http_get(
        listen: SocketAddr,
        path: &str,
        bearer_token: Option<&str>,
    ) -> std::io::Result<String> {
        let mut stream = TcpStream::connect(listen)?;
        stream.set_read_timeout(Some(Duration::from_secs(2)))?;
        let auth_header =
            bearer_token.map_or_default(|token| format!("Authorization: Bearer {token}\r\n"));
        let request = format!(
            "GET {path} HTTP/1.1\r\nHost: {listen}\r\n{auth_header}Connection: close\r\n\r\n"
        );
        stream.write_all(request.as_bytes())?;
        let mut response = String::new();
        stream.read_to_string(&mut response)?;
        Ok(response)
    }
}
