// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Thread-safe server state composing [`CoreBridge`] with HTTP/MCP host policies and SSE fan-out.

use std::env;
use std::fmt::{Display, Formatter, Result as FmtResult};
use std::fs;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::str::FromStr;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

use stratomicon_core::{ConfigScope, CoreApi, EventSubscriptionId, MutationSource, RuntimeMode};
use stratomicon_library::constant_time_eq_bytes;
use stratomicon_protocol::{
    ConfigScopeDto, ConfigSnapshotDto, CoreBridge, RuntimeStatusDto, ServerStatusDto,
    VaultMutationResultDto, VaultSnapshotDto,
};
use tokio::sync::{broadcast, watch};

use crate::error::ServerError;
use crate::events::{self, EventStreamSetup, PreparedSseEvent, SseConnectionGuard};
use crate::security;

/// Maximum concurrent Server-Sent Events (`/api/events`) client streams permitted per server.
pub const MAX_SSE_CONNECTIONS: usize = 64;

/// Default fallback vault subfolder under the temporary directory when no path is supplied.
const DEFAULT_FALLBACK_VAULT_DIR: &str = "stratomicon-server-vault";

/// Capacity of the internal Tokio broadcast channel fanning out core events to SSE subscribers.
const EVENT_BROADCAST_CAPACITY: usize = 512;

/// Identifies whether `stratomicon-server` runs standalone or embedded inside `stratomicon-app`.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ServerHostMode {
    /// In-process HTTP/MCP server sharing `CoreApi` with the desktop application window.
    Embedded,
    /// Standalone headless CLI HTTP/MCP server owning its own `CoreApi`.
    Standalone,
}

impl ServerHostMode {
    /// Returns the canonical lowercase mode identifier for status reporting.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Embedded => "embedded",
            Self::Standalone => "standalone",
        }
    }
}

impl Display for ServerHostMode {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        formatter.write_str(self.as_str())
    }
}

impl FromStr for ServerHostMode {
    type Err = ServerError;

    fn from_str(raw_value: &str) -> Result<Self, Self::Err> {
        let trimmed = raw_value.trim();
        if trimmed.eq_ignore_ascii_case("embedded") {
            return Ok(Self::Embedded);
        }
        if trimmed.eq_ignore_ascii_case("standalone") {
            return Ok(Self::Standalone);
        }
        Err(ServerError::BadRequest {
            code: "invalid_host_mode",
            message: "Server host mode must be either embedded or standalone.",
        })
    }
}

/// Shared server state delegating synchronized core operations through [`CoreBridge`].
#[derive(Clone)]
pub struct ServerState {
    auth_token: Option<Arc<str>>,
    bridge: CoreBridge,
    canonical_frontend_dir: Option<Arc<PathBuf>>,
    default_vault_path: Option<Arc<PathBuf>>,
    frontend_dir: Option<Arc<PathBuf>>,
    inner: Arc<ServerStateInner>,
}

impl ServerState {
    /// Creates a new isolated standalone server state backed by an owned [`CoreApi`].
    #[must_use]
    pub fn new(mode: RuntimeMode) -> Self {
        let bridge = CoreBridge::new(mode, MutationSource::Api);
        Self::from_shared_bridge(&bridge, ServerHostMode::Standalone)
    }

    /// Creates an embedded server state sharing an existing [`Arc<Mutex<CoreApi>>`].
    #[must_use]
    pub fn from_shared_core(core: Arc<Mutex<CoreApi>>) -> Self {
        Self::from_shared_core_with_mode(core, ServerHostMode::Embedded)
    }

    /// Creates a server state sharing an existing [`CoreBridge`] (preserving shared lock telemetry).
    #[must_use]
    pub fn from_shared_bridge(bridge: &CoreBridge, host_mode: ServerHostMode) -> Self {
        let core = bridge.shared_core();
        let (event_broadcast, _) = broadcast::channel(EVENT_BROADCAST_CAPACITY);
        let (shutdown_sender, _) = watch::channel(false);
        let latest_event_sequence = Arc::new(AtomicU64::new(0));
        let latest_vault_epoch = Arc::new(AtomicU64::new(0));
        let subscription_id = events::subscribe_core_event_bus(
            &core,
            &event_broadcast,
            &latest_event_sequence,
            &latest_vault_epoch,
        );
        let api_bridge = bridge.with_source(MutationSource::Api);
        // Eagerly populate cached lock-free gates (non-blocking try_lock probe) when core is unlocked.
        let _ = api_bridge.is_mcp_enabled();

        Self {
            auth_token: None,
            bridge: api_bridge,
            canonical_frontend_dir: None,
            default_vault_path: None,
            frontend_dir: None,
            inner: Arc::new(ServerStateInner {
                active_sse_connections: Arc::new(AtomicUsize::new(0)),
                core,
                core_subscription_id: subscription_id,
                event_broadcast,
                host_mode,
                latest_event_sequence,
                latest_vault_epoch,
                listen_address: Mutex::new(None),
                shutdown_sender,
            }),
        }
    }

    /// Creates a server state sharing `core` with an explicit [`ServerHostMode`] policy.
    #[must_use]
    pub fn from_shared_core_with_mode(
        core: Arc<Mutex<CoreApi>>,
        host_mode: ServerHostMode,
    ) -> Self {
        let bridge = CoreBridge::from_shared(core, MutationSource::Api);
        Self::from_shared_bridge(&bridge, host_mode)
    }

    /// Cleanly unloads the currently active vault when permitted by host mode policy.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError::VaultSwitchLockedByApp`] when embedded mode disallows remote vault
    /// switching, or [`ServerError::StateUnavailable`] when locking fails.
    pub fn close_vault(&self) -> Result<RuntimeStatusDto, ServerError> {
        if self.inner.host_mode == ServerHostMode::Standalone {
            return Ok(self.bridge.close_vault()?);
        }
        self.with_embedded_vault_switch_guard(|api| {
            let _ = api.close_vault();
            Ok(api.get_runtime_status())
        })
        .map(RuntimeStatusDto::from)
    }

    /// Attaches an explicit on-disk `config.nom` file path to the managed [`CoreApi`].
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when locking, path validation, parsing, or disk persistence fails.
    pub fn configure_config_path(&self, path: &Path) -> Result<ConfigSnapshotDto, ServerError> {
        Ok(self.bridge.configure_config_path(path)?)
    }

    /// Loads bundled Core plugins from `directory` into the managed core plugin registry.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when locking or manifest loading fails.
    pub fn configure_core_plugins_dir(&self, directory: &Path) -> Result<usize, ServerError> {
        Ok(self.bridge.configure_core_plugins_dir(directory)?)
    }

    /// Loads bundled Core plugins from `directory`, skipping plugin IDs matching `excluded_ids`.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when locking or manifest loading fails.
    pub fn configure_core_plugins_dir_excluding(
        &self,
        directory: &Path,
        excluded_ids: &[&str],
    ) -> Result<usize, ServerError> {
        Ok(self
            .bridge
            .configure_core_plugins_dir_excluding(directory, excluded_ids)?)
    }

    /// Returns the shared [`CoreBridge`] for entity-neutral core operations not gated by host mode.
    #[must_use]
    pub const fn core(&self) -> &CoreBridge {
        &self.bridge
    }

    /// Creates a new local vault directory under `parent_path`, opens it, and registers it.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when remote switching is locked, validation fails, or indexing fails.
    pub fn create_vault(
        &self,
        parent_path: &str,
        vault_name: &str,
        seed_if_empty: bool,
    ) -> Result<VaultMutationResultDto, ServerError> {
        if self.inner.host_mode == ServerHostMode::Standalone {
            return Ok(self
                .bridge
                .create_vault(parent_path, vault_name, seed_if_empty)?);
        }
        self.with_embedded_vault_switch_guard(|api| {
            Ok(api.create_vault(parent_path, vault_name, seed_if_empty)?)
        })
        .map(VaultMutationResultDto::from)
    }

    /// Returns the optional static frontend debug directory when `--frontend-dir` was configured.
    #[must_use]
    pub fn frontend_dir(&self) -> Option<&Path> {
        self.frontend_dir.as_deref().map(PathBuf::as_path)
    }

    /// Returns a snapshot of core runtime metadata, health, and active vault configuration.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError::StateUnavailable`] if the internal lock is poisoned.
    pub fn get_runtime_status(&self) -> Result<RuntimeStatusDto, ServerError> {
        Ok(self.bridge.get_runtime_status()?)
    }

    /// Returns live HTTP/MCP server lifecycle status combining `config.nom` and bound listener state.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError::StateUnavailable`] if internal locks are poisoned.
    pub fn get_server_status(&self) -> Result<ServerStatusDto, ServerError> {
        let listen_address = *self
            .inner
            .listen_address
            .lock()
            .map_err(|_| ServerError::StateUnavailable)?;
        Ok(self.bridge.build_server_status_from_core(
            listen_address,
            self.inner.host_mode.as_str(),
            true,
        )?)
    }

    /// Returns true when Streamable HTTP MCP endpoints are enabled by `config.nom`,
    /// reading the shared lock-free atomic gate on [`CoreBridge`].
    ///
    /// # Errors
    ///
    /// Returns [`ServerError::StateUnavailable`] if the internal lock is poisoned.
    pub fn is_mcp_enabled(&self) -> Result<bool, ServerError> {
        if self.inner.core.is_poisoned() {
            return Err(ServerError::StateUnavailable);
        }
        Ok(self.bridge.is_mcp_enabled())
    }

    /// Returns true when a vault is currently open and indexed inside `CoreApi`.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError::StateUnavailable`] if the internal lock is poisoned.
    pub fn is_vault_open(&self) -> Result<bool, ServerError> {
        Ok(self.bridge.get_runtime_status()?.vault_state == "open")
    }

    /// Moves a registered vault directory into `new_parent_path` preserving its stable vault ID.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when remote switching is locked, the vault is missing, or moving fails.
    pub fn move_vault(
        &self,
        vault_id: &str,
        new_parent_path: &str,
    ) -> Result<VaultMutationResultDto, ServerError> {
        if self.inner.host_mode == ServerHostMode::Standalone {
            return Ok(self.bridge.move_vault(vault_id, new_parent_path)?);
        }
        self.with_embedded_vault_switch_guard(|api| Ok(api.move_vault(vault_id, new_parent_path)?))
            .map(VaultMutationResultDto::from)
    }

    /// Opens an existing local vault directory without creating missing directories or seeding.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when remote switching is locked, the directory is missing, or indexing fails.
    pub fn open_existing_vault(&self, raw_path: &str) -> Result<VaultSnapshotDto, ServerError> {
        if self.inner.host_mode == ServerHostMode::Standalone {
            return Ok(self.bridge.open_existing_vault(raw_path)?);
        }
        self.with_embedded_vault_switch_guard(|api| Ok(api.open_existing_vault(raw_path)?))
            .map(VaultSnapshotDto::from)
    }

    /// Opens a local vault directory (using configured defaults when `raw_path` is omitted).
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when remote switching is locked, path is invalid, or indexing fails.
    pub fn open_vault(
        &self,
        raw_path: Option<&str>,
        seed_if_empty: bool,
    ) -> Result<VaultSnapshotDto, ServerError> {
        let default_path = self.default_vault_path.as_deref().map(PathBuf::as_path);
        if self.inner.host_mode == ServerHostMode::Standalone {
            let current_path =
                if raw_path.is_some_and(|raw| !raw.trim().is_empty()) || default_path.is_some() {
                    None
                } else {
                    self.bridge.get_runtime_status()?.vault_path
                };
            let target_path =
                resolve_target_vault_path(raw_path, default_path, current_path.as_deref());
            return Ok(self.bridge.open_vault(&target_path, seed_if_empty)?);
        }
        self.with_embedded_vault_switch_guard(|api| {
            let target_path = resolve_target_vault_path(
                raw_path,
                default_path,
                api.get_runtime_status().vault_path.as_deref(),
            );
            Ok(api.open_vault(&target_path, seed_if_empty)?)
        })
        .map(VaultSnapshotDto::from)
    }

    /// Renames a registered vault directory on disk while preserving its stable vault ID.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when remote switching is locked, the vault is missing, or renaming fails.
    pub fn rename_vault(
        &self,
        vault_id: &str,
        new_name: &str,
    ) -> Result<VaultMutationResultDto, ServerError> {
        if self.inner.host_mode == ServerHostMode::Standalone {
            return Ok(self.bridge.rename_vault(vault_id, new_name)?);
        }
        self.with_embedded_vault_switch_guard(|api| Ok(api.rename_vault(vault_id, new_name)?))
            .map(VaultMutationResultDto::from)
    }

    /// Returns true when bearer authentication is enabled for HTTP and MCP endpoints.
    #[must_use]
    pub const fn requires_auth(&self) -> bool {
        self.auth_token.is_some()
    }

    /// Records the active bound TCP listener address for `/api/server/status` reporting.
    pub fn set_listen_address(&self, address: Option<SocketAddr>) {
        if let Ok(mut guard) = self.inner.listen_address.lock() {
            *guard = address;
        }
    }

    /// Validates and updates the configured vault path without opening files on disk.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when remote switching is locked, path is invalid, or lock is poisoned.
    pub fn set_vault_path(&self, raw_path: &str) -> Result<RuntimeStatusDto, ServerError> {
        if self.inner.host_mode == ServerHostMode::Standalone {
            return Ok(self.bridge.set_vault_path(raw_path)?);
        }
        self.with_embedded_vault_switch_guard(|api| Ok(api.set_vault_path(raw_path)?))
            .map(RuntimeStatusDto::from)
    }

    /// Verifies a supplied bearer token against the configured auth token in constant time.
    #[must_use]
    pub fn verify_auth_token(&self, candidate: Option<&str>) -> bool {
        let Some(expected) = self.auth_token.as_deref() else {
            return true;
        };
        let Some(provided) = candidate else {
            return false;
        };
        constant_time_eq_bytes(expected.as_bytes(), provided.as_bytes())
    }

    /// Configures an optional bearer authentication token and registers it for log redaction.
    #[must_use]
    pub fn with_auth_token(mut self, token: Option<String>) -> Self {
        if let Some(secret) = token.as_deref() {
            if let Ok(mut core) = self.inner.core.lock() {
                core.register_log_secret(secret);
            }
        }
        self.auth_token = token.map(Arc::from);
        self
    }

    /// Configures an optional default vault directory path used when `open_vault` omits `rawPath`.
    #[must_use]
    pub fn with_default_vault_path(mut self, vault_path: Option<PathBuf>) -> Self {
        self.default_vault_path = vault_path.map(Arc::new);
        self
    }

    /// Configures an optional static frontend directory served for local browser debugging,
    /// caching its canonical path once at configuration time.
    #[must_use]
    pub fn with_frontend_dir(mut self, frontend_dir: Option<PathBuf>) -> Self {
        self.canonical_frontend_dir = frontend_dir
            .as_deref()
            .and_then(|directory| fs::canonicalize(directory).ok())
            .map(Arc::new);
        self.frontend_dir = frontend_dir.map(Arc::new);
        self
    }

    /// Returns a lightweight clone attributing core mutations to [`MutationSource::Mcp`].
    #[must_use]
    pub(crate) fn as_mcp(&self) -> Self {
        Self {
            auth_token: self.auth_token.clone(),
            bridge: self.bridge.with_source(MutationSource::Mcp),
            canonical_frontend_dir: self.canonical_frontend_dir.clone(),
            default_vault_path: self.default_vault_path.clone(),
            frontend_dir: self.frontend_dir.clone(),
            inner: Arc::clone(&self.inner),
        }
    }

    /// Returns the cached canonical frontend directory handle when configured and accessible.
    #[must_use]
    pub(crate) fn canonical_frontend_dir(&self) -> Option<Arc<PathBuf>> {
        self.canonical_frontend_dir.as_ref().map(Arc::clone)
    }

    /// Rejects HTTP mutations targeting `server.allow_remote_vault_switch` in embedded mode.
    pub(crate) fn ensure_config_option_mutation_allowed(
        &self,
        scope_dto: &ConfigScopeDto,
        key: &str,
    ) -> Result<(), ServerError> {
        if self.inner.host_mode != ServerHostMode::Embedded {
            return Ok(());
        }
        let scope = ConfigScope::try_from(scope_dto.clone())?;
        if security::is_remote_vault_switch_option(&scope, key) {
            return Err(ServerError::VaultSwitchLockedByApp);
        }
        Ok(())
    }

    /// Atomically subscribes to the live broadcast channel and captures replay history for SSE.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError::StateUnavailable`] when the internal core lock is poisoned.
    pub(crate) fn prepare_event_stream(
        &self,
        since: Option<u64>,
    ) -> Result<EventStreamSetup, ServerError> {
        let broadcast_receiver = self.inner.event_broadcast.subscribe();
        let shutdown_receiver = self.subscribe_shutdown();
        let core = self.lock_core()?;
        let current_sequence = core.current_event_seq();
        let vault_epoch = core.vault_epoch();
        self.inner
            .latest_event_sequence
            .store(current_sequence, Ordering::Release);
        self.inner
            .latest_vault_epoch
            .store(vault_epoch, Ordering::Release);
        let replay = since.map(|last_sequence| core.events_since(last_sequence));
        Ok(EventStreamSetup {
            broadcast_receiver,
            current_sequence,
            latest_sequence: Arc::clone(&self.inner.latest_event_sequence),
            latest_vault_epoch: Arc::clone(&self.inner.latest_vault_epoch),
            replay,
            shutdown_receiver,
            vault_epoch,
        })
    }

    /// Resets the shutdown signal to `false` when starting a server listener on this state.
    pub(crate) fn reset_shutdown(&self) {
        let _ = self.inner.shutdown_sender.send_replace(false);
    }

    /// Saves raw `config.nom` text while blocking changes to `server.allow_remote_vault_switch`
    /// in embedded mode.
    pub(crate) fn save_raw_config_nom(
        &self,
        raw_source: &str,
    ) -> Result<ConfigSnapshotDto, ServerError> {
        if self.inner.host_mode == ServerHostMode::Standalone {
            return Ok(self.bridge.save_raw_config_nom(raw_source)?);
        }
        let incoming_allowed = security::extract_raw_remote_vault_switch(raw_source);
        let snapshot = {
            let mut core = self.lock_core()?;
            let current_allowed = core
                .config_document()
                .get_module_bool("server", "allow_remote_vault_switch")
                .unwrap_or(false);
            if incoming_allowed.is_some_and(|flag| flag != current_allowed) {
                return Err(ServerError::VaultSwitchLockedByApp);
            }
            core.with_mutation_source(self.bridge.source(), |api| {
                api.save_raw_config_nom(raw_source)
            })?
        };
        Ok(ConfigSnapshotDto::from(snapshot))
    }

    /// Signals all active SSE streams backed by this state to terminate immediately.
    pub(crate) fn signal_shutdown(&self) {
        let _ = self.inner.shutdown_sender.send_replace(true);
    }

    /// Subscribes a watch receiver that flips to `true` when the server begins shutting down.
    #[must_use]
    pub(crate) fn subscribe_shutdown(&self) -> watch::Receiver<bool> {
        self.inner.shutdown_sender.subscribe()
    }

    /// Reserves one concurrent SSE connection slot up to [`MAX_SSE_CONNECTIONS`].
    ///
    /// # Errors
    ///
    /// Returns [`ServerError::SseConnectionLimitExceeded`] when the connection cap is full.
    pub(crate) fn try_acquire_sse_slot(&self) -> Result<SseConnectionGuard, ServerError> {
        let counter = &self.inner.active_sse_connections;
        let updated = counter.try_update(Ordering::AcqRel, Ordering::Acquire, |current| {
            (current < MAX_SSE_CONNECTIONS).then_some(current + 1)
        });
        if updated.is_err() {
            return Err(ServerError::SseConnectionLimitExceeded);
        }
        Ok(SseConnectionGuard::new(Arc::clone(counter)))
    }

    /// Enforces the host-mode active-vault switching policy (allowed standalone; opt-in embedded).
    fn ensure_remote_vault_switch_allowed(&self, core: &CoreApi) -> Result<(), ServerError> {
        if self.inner.host_mode == ServerHostMode::Standalone {
            return Ok(());
        }
        let allowed = core
            .config_document()
            .get_module_bool("server", "allow_remote_vault_switch")
            .unwrap_or(false);
        if allowed {
            Ok(())
        } else {
            Err(ServerError::VaultSwitchLockedByApp)
        }
    }

    /// Locks the managed core API instance, mapping mutex poisoning to [`ServerError::StateUnavailable`].
    fn lock_core(&self) -> Result<MutexGuard<'_, CoreApi>, ServerError> {
        Ok(self.bridge.lock_core()?)
    }

    /// Locks core in embedded mode, enforces `server.allow_remote_vault_switch` atomically,
    /// runs `operation` under the bridge's [`MutationSource`], and drops the mutex before returning
    /// so DTO projection always executes off-lock.
    fn with_embedded_vault_switch_guard<F, T>(&self, operation: F) -> Result<T, ServerError>
    where
        F: FnOnce(&mut CoreApi) -> Result<T, ServerError>,
    {
        let mut core = self.lock_core()?;
        self.ensure_remote_vault_switch_allowed(&core)?;
        let outcome = core.with_mutation_source(self.bridge.source(), operation);
        drop(core);
        outcome
    }
}

/// Internal heap-allocated server state shared across concurrent HTTP handlers and SSE streams.
struct ServerStateInner {
    active_sse_connections: Arc<AtomicUsize>,
    core: Arc<Mutex<CoreApi>>,
    core_subscription_id: Option<EventSubscriptionId>,
    event_broadcast: broadcast::Sender<Arc<PreparedSseEvent>>,
    host_mode: ServerHostMode,
    latest_event_sequence: Arc<AtomicU64>,
    latest_vault_epoch: Arc<AtomicU64>,
    listen_address: Mutex<Option<SocketAddr>>,
    shutdown_sender: watch::Sender<bool>,
}

impl Drop for ServerStateInner {
    fn drop(&mut self) {
        let _ = self.shutdown_sender.send_replace(true);
        if let Some(subscription_id) = self.core_subscription_id {
            if let Ok(mut core) = self.core.lock() {
                let _ = core.unsubscribe_events(subscription_id);
            }
        }
    }
}

/// Runs a blocking core, filesystem, or WASM operation on Tokio's blocking thread pool.
///
/// # Errors
///
/// Propagates the inner [`ServerError`] or returns [`ServerError::StateUnavailable`] if the
/// blocking worker task fails to join.
pub(crate) async fn run_blocking<F, T>(operation: F) -> Result<T, ServerError>
where
    F: FnOnce() -> Result<T, ServerError> + Send + 'static,
    T: Send + 'static,
{
    tokio::task::spawn_blocking(operation)
        .await
        .map_err(|_| ServerError::StateUnavailable)?
}

/// Resolves an explicit vault path or falls back to configured default, active path, or temp vault.
fn resolve_target_vault_path(
    explicit_path: Option<&str>,
    default_vault_path: Option<&Path>,
    current_vault_path: Option<&str>,
) -> String {
    if let Some(raw) = explicit_path {
        if !raw.trim().is_empty() {
            return raw.to_owned();
        }
    }
    if let Some(default_path) = default_vault_path {
        return default_path.to_string_lossy().into_owned();
    }
    if let Some(active) = current_vault_path {
        if !active.trim().is_empty() {
            return active.to_owned();
        }
    }
    env::temp_dir()
        .join(DEFAULT_FALLBACK_VAULT_DIR)
        .to_string_lossy()
        .into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builder_methods_remain_fail_closed_even_after_cloning_state() {
        let base_state = ServerState::new(RuntimeMode::LocalVault);
        let shared_clone = base_state.clone();
        let temp_dir = env::temp_dir();

        let configured = base_state
            .with_auth_token(Some("top-secret".to_owned()))
            .with_default_vault_path(Some(temp_dir.clone()))
            .with_frontend_dir(Some(temp_dir));

        assert!(!shared_clone.requires_auth());
        assert!(configured.requires_auth());
        assert!(!configured.verify_auth_token(None));
        assert!(!configured.verify_auth_token(Some("wrong")));
        assert!(configured.verify_auth_token(Some("top-secret")));
        assert!(configured.canonical_frontend_dir().is_some());
    }

    #[test]
    fn sse_connection_slots_enforce_cap_and_release_on_drop() {
        let state = ServerState::new(RuntimeMode::LocalVault);
        let mut guards = Vec::with_capacity(MAX_SSE_CONNECTIONS);
        for _ in 0..MAX_SSE_CONNECTIONS {
            guards.push(
                state
                    .try_acquire_sse_slot()
                    .expect("slot within MAX_SSE_CONNECTIONS"),
            );
        }
        assert!(matches!(
            state.try_acquire_sse_slot(),
            Err(ServerError::SseConnectionLimitExceeded)
        ));

        guards.pop();
        let replacement = state
            .try_acquire_sse_slot()
            .expect("dropping one guard must free one SSE slot");
        drop(replacement);
        drop(guards);
    }

    #[test]
    fn server_host_mode_implements_display_and_from_str() {
        assert_eq!(ServerHostMode::Embedded.to_string(), "embedded");
        assert_eq!(ServerHostMode::Standalone.to_string(), "standalone");
        assert_eq!(
            "EMBEDDED".parse::<ServerHostMode>().ok(),
            Some(ServerHostMode::Embedded)
        );
        assert_eq!(
            " standalone ".parse::<ServerHostMode>().ok(),
            Some(ServerHostMode::Standalone)
        );
        assert!("remote".parse::<ServerHostMode>().is_err());
    }
}
