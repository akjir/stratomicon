// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Desktop-only embedded HTTP/MCP server lifecycle controller for `stratomicon-app`.
//!
//! On Android (`target_os = "android"`), `stratomicon-server` is excluded at compile time and
//! all lifecycle operations cleanly report mobile unavailability.

use std::net::SocketAddr;
use std::sync::{Arc, Mutex};

use stratomicon_core::{ConfigDocument, ConfigScope, CoreApi, DEFAULT_SERVER_BIND_ADDRESS};
use stratomicon_protocol::ServerStatusDto;
#[cfg(not(target_os = "android"))]
use stratomicon_server::{spawn_http_server, RunningServerHandle, ServerState};
#[cfg(not(target_os = "android"))]
use tokio::runtime::{Builder as TokioRuntimeBuilder, Runtime as TokioRuntime};

use crate::error::IpcError;

/// Serializable embedded server lifecycle status sharing `stratomicon-protocol`'s [`ServerStatusDto`].
pub type EmbeddedServerStatusDto = ServerStatusDto;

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
        #[cfg(target_os = "android")]
        {
            Err(IpcError::ServerUnavailableOnMobile)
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

/// Builds a normalized [`EmbeddedServerStatusDto`] from `config.nom` and current runtime state.
#[must_use]
pub fn build_server_status(
    document: &ConfigDocument,
    listen_address: Option<SocketAddr>,
    desktop_supported: bool,
) -> EmbeddedServerStatusDto {
    let server_scope = ConfigScope::Module("server".to_owned());
    let bind_address = document
        .get_str(&server_scope, "bind_address")
        .unwrap_or(DEFAULT_SERVER_BIND_ADDRESS)
        .to_owned();
    let mcp_enabled = document
        .get_bool(&server_scope, "mcp_enabled")
        .unwrap_or(true);

    if !desktop_supported {
        return EmbeddedServerStatusDto {
            allow_remote_vault_switch: false,
            auto_start: false,
            bind_address,
            listen_address: None,
            mcp_enabled,
            mcp_url: None,
            mode: "unavailable",
            state: "unavailable",
        };
    }

    let allow_remote_vault_switch = document
        .get_bool(&server_scope, "allow_remote_vault_switch")
        .unwrap_or(false);
    let auto_start = document
        .get_bool(&server_scope, "auto_start")
        .unwrap_or(false);
    let formatted_listen = listen_address.map(|addr| addr.to_string());
    let mcp_url = if mcp_enabled {
        formatted_listen
            .as_deref()
            .map(|addr| format!("http://{addr}/mcp"))
    } else {
        None
    };

    EmbeddedServerStatusDto {
        allow_remote_vault_switch,
        auto_start,
        bind_address,
        listen_address: formatted_listen,
        mcp_enabled,
        mcp_url,
        mode: "embedded",
        state: if listen_address.is_some() {
            "running"
        } else {
            "stopped"
        },
    }
}

#[cfg(test)]
mod tests {
    use stratomicon_core::ConfigValue;

    use super::*;

    #[test]
    fn build_server_status_reports_unavailable_on_mobile_and_running_or_stopped_on_desktop() {
        let mut document = ConfigDocument::with_defaults();
        document
            .set(
                ConfigScope::module("server").expect("scope"),
                "auto_start",
                ConfigValue::Bool(true),
            )
            .expect("set auto_start");

        let mobile = build_server_status(&document, None, false);
        assert_eq!(mobile.mode, "unavailable");
        assert_eq!(mobile.state, "unavailable");
        assert!(!mobile.auto_start);
        assert!(mobile.listen_address.is_none());
        assert!(mobile.mcp_url.is_none());

        let desktop_stopped = build_server_status(&document, None, true);
        assert_eq!(desktop_stopped.mode, "embedded");
        assert_eq!(desktop_stopped.state, "stopped");
        assert!(desktop_stopped.auto_start);

        let bound: SocketAddr = "127.0.0.1:4173".parse().expect("valid addr");
        let desktop_running = build_server_status(&document, Some(bound), true);
        assert_eq!(desktop_running.mode, "embedded");
        assert_eq!(desktop_running.state, "running");
        assert_eq!(
            desktop_running.listen_address.as_deref(),
            Some("127.0.0.1:4173")
        );
        assert_eq!(
            desktop_running.mcp_url.as_deref(),
            Some("http://127.0.0.1:4173/mcp")
        );
    }
}
