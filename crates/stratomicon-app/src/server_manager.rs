// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Desktop-only embedded HTTP/MCP server lifecycle controller for `stratomicon-app`.
//!
//! On Android (`target_os = "android"`), `stratomicon-server` is excluded at compile time and
//! all lifecycle operations cleanly report mobile unavailability.

use std::net::SocketAddr;
use std::sync::{Arc, Mutex};

use stratomicon_core::CoreApi;
#[cfg(not(target_os = "android"))]
use stratomicon_server::{spawn_http_server, RunningServerHandle, ServerState};
#[cfg(not(target_os = "android"))]
use tokio::runtime::{Builder as TokioRuntimeBuilder, Runtime as TokioRuntime};

use crate::error::IpcError;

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
            if let Some(existing) = self.listen_address() {
                return Ok(existing);
            }
            let bind_address = raw_bind_address
                .trim()
                .parse::<SocketAddr>()
                .map_err(|_| IpcError::InvalidServerBindAddress)?;

            let runtime = self.ensure_runtime()?;
            let server_state = ServerState::from_shared_core(core);
            let handle = runtime
                .block_on(spawn_http_server(bind_address, server_state))
                .map_err(|_| IpcError::ServerStartFailed)?;
            let actual_addr = handle.local_addr();
            self.handle = Some(handle);
            Ok(actual_addr)
        }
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
    }
}
