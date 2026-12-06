// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Thread-safe server state composing [`CoreBridge`] with HTTP/MCP host policies and sessions.

use std::collections::HashSet;
use std::env;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{SystemTime, UNIX_EPOCH};

use stratomicon_core::{
    ConfigScope, ConfigValue, CoreApi, CoreEventEnvelope, CoreVaultPhase, EventSubscriptionId,
    MutationSource, RuntimeMode,
};
use stratomicon_library::constant_time_eq_bytes;
use stratomicon_protocol::{
    build_server_status, ConfigSnapshotDto, CoreBridge, RuntimeStatusDto, ServerStatusDto,
    VaultMutationResultDto, VaultSnapshotDto,
};
use tokio::sync::broadcast;

use crate::error::ServerError;
use crate::events::EventStreamSetup;

/// Default fallback vault subfolder under the temporary directory when no path is supplied.
const DEFAULT_FALLBACK_VAULT_DIR: &str = "stratomicon-server-vault";

/// Capacity of the internal Tokio broadcast channel fanning out core events to SSE subscribers.
const EVENT_BROADCAST_CAPACITY: usize = 512;

/// Maximum concurrent active MCP sessions tracked in memory.
pub const MAX_MCP_SESSIONS: usize = 1024;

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

/// Shared server state delegating synchronized core operations through [`CoreBridge`].
#[derive(Clone)]
pub struct ServerState {
    bridge: CoreBridge,
    inner: Arc<ServerStateInner>,
}

impl ServerState {
    /// Creates a new isolated standalone server state backed by an owned [`CoreApi`].
    #[must_use]
    pub fn new(mode: RuntimeMode) -> Self {
        Self::from_shared_core_with_mode(
            Arc::new(Mutex::new(CoreApi::new(mode))),
            ServerHostMode::Standalone,
        )
    }

    /// Creates an embedded server state sharing an existing [`Arc<Mutex<CoreApi>>`].
    #[must_use]
    pub fn from_shared_core(core: Arc<Mutex<CoreApi>>) -> Self {
        Self::from_shared_core_with_mode(core, ServerHostMode::Embedded)
    }

    /// Creates a server state sharing `core` with an explicit [`ServerHostMode`] policy.
    #[must_use]
    pub fn from_shared_core_with_mode(
        core: Arc<Mutex<CoreApi>>,
        host_mode: ServerHostMode,
    ) -> Self {
        let (event_tx, _) = broadcast::channel(EVENT_BROADCAST_CAPACITY);
        let forward_tx = event_tx.clone();
        let subscription_id = core.lock().ok().and_then(|mut guard| {
            guard
                .subscribe_events(Arc::new(move |envelope| {
                    let _ = forward_tx.send(envelope.clone());
                }))
                .ok()
        });

        let bridge = CoreBridge::from_shared(Arc::clone(&core), MutationSource::Api);
        Self {
            bridge,
            inner: Arc::new(ServerStateInner {
                auth_token: None,
                core,
                core_subscription_id: subscription_id,
                default_vault_path: None,
                event_tx,
                frontend_dir: None,
                host_mode,
                listen_address: Mutex::new(None),
                mcp_sessions: Mutex::new(HashSet::new()),
                session_counter: AtomicU64::new(1),
            }),
        }
    }

    /// Returns a lightweight clone attributing core mutations to [`MutationSource::Mcp`].
    #[must_use]
    pub(crate) fn as_mcp(&self) -> Self {
        Self {
            bridge: self.bridge.with_source(MutationSource::Mcp),
            inner: Arc::clone(&self.inner),
        }
    }

    /// Configures an optional bearer authentication token and registers it for log redaction.
    #[must_use]
    pub fn with_auth_token(mut self, token: Option<String>) -> Self {
        if let Some(secret) = token.as_deref() {
            if let Ok(mut core) = self.inner.core.lock() {
                core.register_log_secret(secret);
            }
        }
        if let Some(inner) = Arc::get_mut(&mut self.inner) {
            inner.auth_token = token;
        }
        self
    }

    /// Configures an optional default vault directory path used when `open_vault` omits `rawPath`.
    #[must_use]
    pub fn with_default_vault_path(mut self, vault_path: Option<PathBuf>) -> Self {
        if let Some(inner) = Arc::get_mut(&mut self.inner) {
            inner.default_vault_path = vault_path;
        }
        self
    }

    /// Configures an optional static frontend directory served for local browser debugging.
    #[must_use]
    pub fn with_frontend_dir(mut self, frontend_dir: Option<PathBuf>) -> Self {
        if let Some(inner) = Arc::get_mut(&mut self.inner) {
            inner.frontend_dir = frontend_dir;
        }
        self
    }

    /// Cleanly unloads the currently active vault when permitted by host mode policy.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError::VaultSwitchLockedByApp`] when embedded mode disallows remote vault
    /// switching, or [`ServerError::StateUnavailable`] when locking fails.
    pub fn close_vault(&self) -> Result<RuntimeStatusDto, ServerError> {
        let mut core = self.lock_core()?;
        self.ensure_remote_vault_switch_allowed(&core)?;
        let status = core.with_mutation_source(self.bridge.source(), |api| {
            let _ = api.close_vault();
            api.get_runtime_status()
        });
        Ok(RuntimeStatusDto::from(status))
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

    /// Allocates and registers a bounded Streamable HTTP MCP session identifier.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when the session store is unavailable or at capacity.
    pub fn create_mcp_session(&self) -> Result<String, ServerError> {
        let mut sessions = self
            .inner
            .mcp_sessions
            .lock()
            .map_err(|_| ServerError::StateUnavailable)?;
        if sessions.len() >= MAX_MCP_SESSIONS {
            return Err(ServerError::BadRequest {
                code: "mcp_session_limit_exceeded",
                message: "Maximum active MCP session count has been reached.",
            });
        }
        let sequence = self.inner.session_counter.fetch_add(1, Ordering::Relaxed);
        let timestamp_nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0_u128, |duration| duration.as_nanos());
        let session_id = format!(
            "smcp-{:x}-{:x}-{:x}",
            std::process::id(),
            timestamp_nanos,
            sequence
        );
        sessions.insert(session_id.clone());
        Ok(session_id)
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
        let mut core = self.lock_core()?;
        self.ensure_remote_vault_switch_allowed(&core)?;
        let result = core.with_mutation_source(self.bridge.source(), |api| {
            api.create_vault(parent_path, vault_name, seed_if_empty)
        })?;
        Ok(VaultMutationResultDto::from(result))
    }

    /// Returns the optional static frontend debug directory when `--frontend-dir` was configured.
    #[must_use]
    pub fn frontend_dir(&self) -> Option<&Path> {
        self.inner.frontend_dir.as_deref()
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
        let config_doc = {
            let core = self.lock_core()?;
            core.get_config().document
        };
        let listen_address = *self
            .inner
            .listen_address
            .lock()
            .map_err(|_| ServerError::StateUnavailable)?;
        Ok(build_server_status(
            &config_doc,
            listen_address,
            self.inner.host_mode.as_str(),
            true,
        ))
    }

    /// Checks whether a Streamable HTTP MCP session identifier is currently active.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError::StateUnavailable`] if the session lock is poisoned.
    pub fn has_mcp_session(&self, session_id: &str) -> Result<bool, ServerError> {
        let sessions = self
            .inner
            .mcp_sessions
            .lock()
            .map_err(|_| ServerError::StateUnavailable)?;
        Ok(sessions.contains(session_id))
    }

    /// Returns true when Streamable HTTP MCP endpoints are enabled by `config.nom`.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError::StateUnavailable`] if the internal lock is poisoned.
    pub fn is_mcp_enabled(&self) -> Result<bool, ServerError> {
        let core = self.lock_core()?;
        let server_scope = ConfigScope::Module("server".to_owned());
        Ok(matches!(
            core.get_config_option(&server_scope, "mcp_enabled")
                .ok()
                .flatten(),
            None | Some(ConfigValue::Bool(true))
        ))
    }

    /// Returns true when a vault is currently open and indexed inside `CoreApi`.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError::StateUnavailable`] if the internal lock is poisoned.
    pub fn is_vault_open(&self) -> Result<bool, ServerError> {
        let core = self.lock_core()?;
        Ok(core.get_runtime_status().vault_state == CoreVaultPhase::Open)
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
        let mut core = self.lock_core()?;
        self.ensure_remote_vault_switch_allowed(&core)?;
        let result = core.with_mutation_source(self.bridge.source(), |api| {
            api.move_vault(vault_id, new_parent_path)
        })?;
        Ok(VaultMutationResultDto::from(result))
    }

    /// Opens an existing local vault directory without creating missing directories or seeding.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when remote switching is locked, the directory is missing, or indexing fails.
    pub fn open_existing_vault(&self, raw_path: &str) -> Result<VaultSnapshotDto, ServerError> {
        let mut core = self.lock_core()?;
        self.ensure_remote_vault_switch_allowed(&core)?;
        let snapshot = core.with_mutation_source(self.bridge.source(), |api| {
            api.open_existing_vault(raw_path)
        })?;
        Ok(VaultSnapshotDto::from(snapshot))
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
        let mut core = self.lock_core()?;
        self.ensure_remote_vault_switch_allowed(&core)?;
        let target_path = resolve_target_vault_path(
            raw_path,
            self.inner.default_vault_path.as_deref(),
            core.get_runtime_status().vault_path.as_deref(),
        );
        let snapshot = core.with_mutation_source(self.bridge.source(), |api| {
            api.open_vault(&target_path, seed_if_empty)
        })?;
        Ok(VaultSnapshotDto::from(snapshot))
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
        let broadcast_rx = self.inner.event_tx.subscribe();
        let core = self.lock_core()?;
        let current_seq = core.current_event_seq();
        let vault_epoch = core.vault_epoch();
        let replay = since.map(|last_seq| core.events_since(last_seq));
        Ok(EventStreamSetup {
            broadcast_rx,
            current_seq,
            replay,
            vault_epoch,
        })
    }

    /// Removes an active Streamable HTTP MCP session identifier, returning true if it existed.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError::StateUnavailable`] if the session lock is poisoned.
    pub fn remove_mcp_session(&self, session_id: &str) -> Result<bool, ServerError> {
        let mut sessions = self
            .inner
            .mcp_sessions
            .lock()
            .map_err(|_| ServerError::StateUnavailable)?;
        Ok(sessions.remove(session_id))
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
        let mut core = self.lock_core()?;
        self.ensure_remote_vault_switch_allowed(&core)?;
        let result = core.with_mutation_source(self.bridge.source(), |api| {
            api.rename_vault(vault_id, new_name)
        })?;
        Ok(VaultMutationResultDto::from(result))
    }

    /// Returns true when bearer authentication is enabled for HTTP and MCP endpoints.
    #[must_use]
    pub fn requires_auth(&self) -> bool {
        self.inner.auth_token.is_some()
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
        let mut core = self.lock_core()?;
        self.ensure_remote_vault_switch_allowed(&core)?;
        let status =
            core.with_mutation_source(self.bridge.source(), |api| api.set_vault_path(raw_path))?;
        Ok(RuntimeStatusDto::from(status))
    }

    /// Verifies a supplied bearer token against the configured auth token in constant time.
    #[must_use]
    pub fn verify_auth_token(&self, candidate: Option<&str>) -> bool {
        let Some(expected) = self.inner.auth_token.as_deref() else {
            return true;
        };
        let Some(provided) = candidate else {
            return false;
        };
        constant_time_eq_bytes(expected.as_bytes(), provided.as_bytes())
    }

    /// Enforces the host-mode active-vault switching policy (allowed standalone; opt-in embedded).
    fn ensure_remote_vault_switch_allowed(&self, core: &CoreApi) -> Result<(), ServerError> {
        if self.inner.host_mode == ServerHostMode::Standalone {
            return Ok(());
        }
        let server_scope = ConfigScope::Module("server".to_owned());
        let allowed = matches!(
            core.get_config_option(&server_scope, "allow_remote_vault_switch")
                .ok()
                .flatten(),
            Some(ConfigValue::Bool(true))
        );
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
}

/// Internal heap-allocated server state shared across concurrent HTTP handlers and MCP sessions.
struct ServerStateInner {
    auth_token: Option<String>,
    core: Arc<Mutex<CoreApi>>,
    core_subscription_id: Option<EventSubscriptionId>,
    default_vault_path: Option<PathBuf>,
    event_tx: broadcast::Sender<CoreEventEnvelope>,
    frontend_dir: Option<PathBuf>,
    host_mode: ServerHostMode,
    listen_address: Mutex<Option<SocketAddr>>,
    mcp_sessions: Mutex<HashSet<String>>,
    session_counter: AtomicU64,
}

impl Drop for ServerStateInner {
    fn drop(&mut self) {
        if let Some(subscription_id) = self.core_subscription_id {
            if let Ok(mut core) = self.core.lock() {
                let _ = core.unsubscribe_events(subscription_id);
            }
        }
    }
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
