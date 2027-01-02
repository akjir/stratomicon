// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Thread-safe server state composing [`CoreBridge`] with HTTP/MCP host policies and SSE fan-out.

use std::any::Any;
use std::collections::BTreeMap;
use std::fmt::{Display, Formatter, Result as FmtResult};
use std::fs;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::str::FromStr;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

use stratomicon_core::{
    CoreApi, CoreError, EventSubscriptionId, LogLevel, LogSubsystem, MutationSource, RuntimeMode,
    SettingsScope,
};
use stratomicon_library::constant_time_eq_bytes;
use stratomicon_protocol::{
    CacheClearReportDto, CacheClearRequestDto, CoreBridge, RuntimeStatusDto, ServerStatusDto,
    SettingsBatchEntryDto, SettingsScopeDto, SettingsSnapshotDto, VaultMutationResultDto,
    VaultRegistrySnapshotDto, VaultSnapshotDto,
};
use tokio::sync::{broadcast, watch, Semaphore};

use crate::error::ServerError;
use crate::events::{self, BroadcastCoreEvent, EventStreamSetup, SseConnectionGuard};
use crate::security;

/// Maximum concurrent streaming `/api/files/raw/*` HTTP media readers permitted per server.
pub const MAX_CONCURRENT_HTTP_MEDIA_STREAMS: usize = 32;

/// Maximum concurrent Server-Sent Events (`/api/events`) client streams permitted per server.
pub const MAX_SSE_CONNECTIONS: usize = 64;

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
    shutdown_sender: watch::Sender<bool>,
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
        let api_bridge = bridge.with_source(MutationSource::Api);
        let (event_broadcast, _) = broadcast::channel(EVENT_BROADCAST_CAPACITY);
        let (shutdown_sender, _) = watch::channel(false);
        let latest_event_sequence = Arc::new(AtomicU64::new(0));
        let latest_vault_epoch = Arc::new(AtomicU64::new(0));
        // Acquire CoreBridge::lock_core once so lock-free gates (mcp_enabled_gate,
        // log_filter_gate, read_handle) and event bus subscription initialize atomically.
        let subscription_id = if let Ok(mut guard) = api_bridge.lock_core() {
            events::subscribe_core_event_bus(
                &mut guard,
                &event_broadcast,
                &latest_event_sequence,
                &latest_vault_epoch,
            )
        } else {
            eprintln!("[warn][transport] Failed to lock core while subscribing to core event bus.");
            None
        };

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
                inflight_async_logs: Arc::new(AtomicUsize::new(0)),
                latest_event_sequence,
                latest_vault_epoch,
                listener_slot: Mutex::new(ListenerSlot {
                    address: None,
                    generation: 0,
                }),
                media_stream_semaphore: Arc::new(Semaphore::new(MAX_CONCURRENT_HTTP_MEDIA_STREAMS)),
                shutdown_sender: shutdown_sender.clone(),
            }),
            shutdown_sender,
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

    /// Clears disposable `LOCAL_CACHE` and/or `LOCAL_TEMP` entries, rejecting host-wide
    /// (`vault_only = false`) clears in embedded mode unless remote vault switching is allowed.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError::VaultSwitchLockedByApp`] when embedded mode disallows cross-vault
    /// clears, or [`ServerError`] on invalid scope, missing open vault, or disk I/O error.
    pub fn clear_cache(
        &self,
        request: &CacheClearRequestDto,
    ) -> Result<CacheClearReportDto, ServerError> {
        if self.inner.host_mode == ServerHostMode::Embedded && !request.vault_only {
            let allowed = {
                let core = self.lock_core()?;
                self.ensure_remote_vault_switch_allowed(&core)
            };
            if let Err(error) = allowed {
                let _ = self.bridge.log_event_lazy(
                    LogLevel::Warn,
                    LogSubsystem::Transport,
                    "server.cache.clear_locked_by_app",
                    None,
                    |fields| {
                        fields.insert("route".to_owned(), "/api/cache/clear".to_owned());
                        fields.insert("status".to_owned(), "409".to_owned());
                        fields.insert("vault_only".to_owned(), "false".to_owned());
                    },
                );
                return Err(error);
            }
        }
        Ok(self.bridge.clear_cache(request)?)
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

    /// Attaches an explicit on-disk `device` `settings.json` file path to the managed [`CoreApi`].
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when locking, path validation, or disk persistence fails.
    pub fn configure_settings_path(&self, path: &Path) -> Result<SettingsSnapshotDto, ServerError> {
        Ok(self.bridge.configure_settings_path(path)?)
    }

    /// Configures an explicit device-local override root deriving `LOCAL_APP_DATA`, `LOCAL_CACHE`,
    /// `LOCAL_TEMP`, and `LOCAL_THUMBNAILS` underneath `directory`.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when locking or path validation fails.
    pub fn configure_local_data_dir(&self, directory: &Path) -> Result<(), ServerError> {
        Ok(self.bridge.configure_local_data_dir(directory)?)
    }

    /// Configures explicit OS-native [`stratomicon_core::StorageRoots`] across all storage gateways.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when locking or path validation fails.
    pub fn configure_storage_roots(
        &self,
        roots: stratomicon_core::StorageRoots,
    ) -> Result<(), ServerError> {
        Ok(self.bridge.configure_storage_roots(roots)?)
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

    /// Returns live HTTP/MCP server lifecycle status combining settings and bound listener state.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError::StateUnavailable`] if internal locks are poisoned.
    pub fn get_server_status(&self) -> Result<ServerStatusDto, ServerError> {
        let listen_address = self
            .inner
            .listener_slot
            .lock()
            .map_err(|_| ServerError::StateUnavailable)?
            .address;
        Ok(self.bridge.build_server_status_from_core(
            listen_address,
            self.inner.host_mode.as_str(),
            true,
        )?)
    }

    /// Returns true when Streamable HTTP MCP endpoints are enabled by `global:server.mcp_enabled`,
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
        let trimmed = raw_path.trim();
        if trimmed.is_empty() {
            return Err(ServerError::Core(CoreError::EmptyVaultPath));
        }
        if self.inner.host_mode == ServerHostMode::Standalone {
            return Ok(self.bridge.open_existing_vault(trimmed)?);
        }
        self.with_embedded_vault_switch_guard(|api| Ok(api.open_existing_vault(trimmed)?))
            .map(VaultSnapshotDto::from)
    }

    /// Opens a local vault directory (using configured defaults, active vault, or saved startup
    /// preference when `raw_path` is omitted or blank).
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
        let has_default = default_path
            .is_some_and(|path| path.to_str().is_none_or(|text| !text.trim().is_empty()));
        if self.inner.host_mode == ServerHostMode::Standalone {
            let (current_path, preferred_path) =
                if raw_path.is_some_and(|raw| !raw.trim().is_empty()) || has_default {
                    (None, None)
                } else {
                    let current = self.bridge.get_runtime_status()?.vault_path;
                    let preferred = if current
                        .as_deref()
                        .is_some_and(|path| !path.trim().is_empty())
                    {
                        None
                    } else {
                        self.bridge.preferred_startup_vault_path()?
                    };
                    (current, preferred)
                };
            let target_path = resolve_target_vault_path(
                raw_path,
                default_path,
                current_path.as_deref(),
                preferred_path.as_deref(),
            )?;
            return Ok(self.bridge.open_vault(&target_path, seed_if_empty)?);
        }
        self.with_embedded_vault_switch_guard(|api| {
            let current_path = api.get_runtime_status().vault_path;
            let preferred_path = if current_path
                .as_deref()
                .is_some_and(|path| !path.trim().is_empty())
            {
                None
            } else {
                api.preferred_startup_vault_path()
            };
            let target_path = resolve_target_vault_path(
                raw_path,
                default_path,
                current_path.as_deref(),
                preferred_path.as_deref(),
            )?;
            Ok(api.open_vault(&target_path, seed_if_empty)?)
        })
        .map(VaultSnapshotDto::from)
    }

    /// Removes a vault entry from the saved vault list when permitted by host mode policy.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when remote switching is locked, the vault ID is missing, or
    /// persistence fails.
    pub fn remove_vault_from_list(
        &self,
        vault_id: &str,
    ) -> Result<VaultRegistrySnapshotDto, ServerError> {
        if self.inner.host_mode == ServerHostMode::Standalone {
            return Ok(self.bridge.remove_vault_from_list(vault_id)?);
        }
        self.with_embedded_vault_switch_guard(|api| Ok(api.remove_vault_from_list(vault_id)?))
            .map(VaultRegistrySnapshotDto::from)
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
        if let Ok(mut guard) = self.inner.listener_slot.lock() {
            guard.generation = guard.generation.wrapping_add(1);
            guard.address = address;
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
            shutdown_sender: self.shutdown_sender.clone(),
        }
    }

    /// Returns the cached canonical frontend directory handle when configured and accessible.
    #[must_use]
    pub(crate) fn canonical_frontend_dir(&self) -> Option<Arc<PathBuf>> {
        self.canonical_frontend_dir.as_ref().map(Arc::clone)
    }

    /// Clears the recorded listen address only when `generation` still matches the active listener.
    pub(crate) fn clear_listen_address_for_generation(&self, generation: u64) {
        if let Ok(mut guard) = self.inner.listener_slot.lock() {
            if guard.generation == generation {
                guard.address = None;
            }
        }
    }

    /// Rejects HTTP plugin trust and host-permission policy mutations while running in embedded mode.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError::PluginPolicyLockedByApp`] when `ServerHostMode::Embedded` is active.
    pub(crate) fn ensure_plugin_policy_mutation_allowed(
        &self,
        route: &'static str,
    ) -> Result<(), ServerError> {
        if self.inner.host_mode != ServerHostMode::Embedded {
            return Ok(());
        }
        self.log_event_lazy_async(
            LogLevel::Warn,
            LogSubsystem::Plugin,
            "server.plugin_policy.locked_by_app",
            None,
            move |fields| {
                fields.insert("route".to_owned(), route.to_owned());
                fields.insert("status".to_owned(), "409".to_owned());
            },
        );
        Err(ServerError::PluginPolicyLockedByApp)
    }

    /// Rejects HTTP batch settings mutations targeting `global:server.allow_remote_vault_switch`
    /// or `global:core.excluded_paths` in embedded mode.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError::VaultSwitchLockedByApp`], [`ServerError::VaultExclusionsLockedByApp`],
    /// or [`ServerError::Core`] on invalid scope.
    pub(crate) fn ensure_settings_batch_mutation_allowed(
        &self,
        scope_dto: &SettingsScopeDto,
        entries: &[SettingsBatchEntryDto],
    ) -> Result<(), ServerError> {
        if self.inner.host_mode != ServerHostMode::Embedded {
            return Ok(());
        }
        let scope = SettingsScope::try_from(scope_dto.clone())?;
        for entry in entries {
            if security::is_remote_vault_switch_option(&scope, &entry.key) {
                return Err(ServerError::VaultSwitchLockedByApp);
            }
            if security::is_vault_exclusions_option(&scope, &entry.key) {
                return Err(ServerError::VaultExclusionsLockedByApp);
            }
        }
        Ok(())
    }

    /// Rejects HTTP settings mutations targeting `global:server.allow_remote_vault_switch` or
    /// `global:core.excluded_paths` in embedded mode.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError::VaultSwitchLockedByApp`], [`ServerError::VaultExclusionsLockedByApp`],
    /// or [`ServerError::Core`] on invalid scope.
    pub(crate) fn ensure_settings_option_mutation_allowed(
        &self,
        scope_dto: &SettingsScopeDto,
        key: &str,
    ) -> Result<(), ServerError> {
        if self.inner.host_mode != ServerHostMode::Embedded {
            return Ok(());
        }
        let scope = SettingsScope::try_from(scope_dto.clone())?;
        if security::is_remote_vault_switch_option(&scope, key) {
            return Err(ServerError::VaultSwitchLockedByApp);
        }
        if security::is_vault_exclusions_option(&scope, key) {
            return Err(ServerError::VaultExclusionsLockedByApp);
        }
        Ok(())
    }

    /// Rejects HTTP scope resets targeting `global:server` or `global:core` in embedded mode.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError::VaultSwitchLockedByApp`], [`ServerError::VaultExclusionsLockedByApp`],
    /// or [`ServerError::Core`] on invalid scope.
    pub(crate) fn ensure_settings_scope_reset_allowed(
        &self,
        scope_dto: &SettingsScopeDto,
    ) -> Result<(), ServerError> {
        if self.inner.host_mode != ServerHostMode::Embedded {
            return Ok(());
        }
        let scope = SettingsScope::try_from(scope_dto.clone())?;
        if security::is_remote_vault_switch_scope(&scope) {
            return Err(ServerError::VaultSwitchLockedByApp);
        }
        if security::is_vault_exclusions_scope(&scope) {
            return Err(ServerError::VaultExclusionsLockedByApp);
        }
        Ok(())
    }

    /// Offloads a lazy core diagnostic log record off Tokio async worker threads after checking
    /// [`CoreBridge::should_log_core`] lock-free with a bounded in-flight task cap.
    pub(crate) fn log_event_lazy_async<F>(
        &self,
        level: LogLevel,
        subsystem: LogSubsystem,
        event: &'static str,
        message: Option<String>,
        build_fields: F,
    ) where
        F: FnOnce(&mut BTreeMap<String, String>) + Send + 'static,
    {
        events::spawn_bridge_log_event_lazy(
            &self.bridge,
            &self.inner.inflight_async_logs,
            level,
            subsystem,
            event,
            message,
            build_fields,
        );
    }

    /// Returns the shared semaphore bounding concurrent HTTP raw media file streams.
    #[must_use]
    pub(crate) fn media_stream_semaphore(&self) -> Arc<Semaphore> {
        Arc::clone(&self.inner.media_stream_semaphore)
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
            bridge: Some(self.bridge.clone()),
            broadcast_receiver,
            current_sequence,
            inflight_async_logs: Arc::clone(&self.inner.inflight_async_logs),
            latest_sequence: Arc::clone(&self.inner.latest_event_sequence),
            latest_vault_epoch: Arc::clone(&self.inner.latest_vault_epoch),
            replay,
            shutdown_receiver,
            vault_epoch,
        })
    }

    /// Registers a newly bound TCP listener address and returns its monotonic generation ID.
    #[must_use]
    pub(crate) fn register_listener(&self, address: SocketAddr) -> u64 {
        if let Ok(mut guard) = self.inner.listener_slot.lock() {
            guard.generation = guard.generation.wrapping_add(1);
            guard.address = Some(address);
            guard.generation
        } else {
            0
        }
    }

    /// Subscribes a watch receiver that flips to `true` when this server instance shuts down.
    #[must_use]
    pub(crate) fn subscribe_shutdown(&self) -> watch::Receiver<bool> {
        self.shutdown_sender.subscribe()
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
            self.log_event_lazy_async(
                LogLevel::Warn,
                LogSubsystem::Transport,
                "server.sse.limit_exceeded",
                None,
                |fields| {
                    fields.insert(
                        "max_connections".to_owned(),
                        MAX_SSE_CONNECTIONS.to_string(),
                    );
                },
            );
            return Err(ServerError::SseConnectionLimitExceeded);
        }
        Ok(SseConnectionGuard::new(Arc::clone(counter)))
    }

    /// Returns a lightweight clone bound to a per-listener shutdown watch channel so stopping a
    /// superseded listener never cancels a restarted server sharing this state.
    #[must_use]
    pub(crate) fn with_listener_shutdown(&self, shutdown_sender: watch::Sender<bool>) -> Self {
        Self {
            auth_token: self.auth_token.clone(),
            bridge: self.bridge.clone(),
            canonical_frontend_dir: self.canonical_frontend_dir.clone(),
            default_vault_path: self.default_vault_path.clone(),
            frontend_dir: self.frontend_dir.clone(),
            inner: Arc::clone(&self.inner),
            shutdown_sender,
        }
    }

    /// Enforces the host-mode active-vault switching policy (allowed standalone; opt-in embedded).
    fn ensure_remote_vault_switch_allowed(&self, core: &CoreApi) -> Result<(), ServerError> {
        if self.inner.host_mode == ServerHostMode::Standalone {
            return Ok(());
        }
        let allowed = core
            .settings_document()
            .get_global_bool("server", "allow_remote_vault_switch")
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

/// Tracks the active bound HTTP listener address and monotonic generation counter.
struct ListenerSlot {
    address: Option<SocketAddr>,
    generation: u64,
}

/// Internal heap-allocated server state shared across concurrent HTTP handlers and SSE streams.
struct ServerStateInner {
    active_sse_connections: Arc<AtomicUsize>,
    core: Arc<Mutex<CoreApi>>,
    core_subscription_id: Option<EventSubscriptionId>,
    event_broadcast: broadcast::Sender<Arc<BroadcastCoreEvent>>,
    host_mode: ServerHostMode,
    inflight_async_logs: Arc<AtomicUsize>,
    latest_event_sequence: Arc<AtomicU64>,
    latest_vault_epoch: Arc<AtomicU64>,
    listener_slot: Mutex<ListenerSlot>,
    media_stream_semaphore: Arc<Semaphore>,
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
    let boxed: Box<dyn FnOnce() -> Result<Box<dyn Any + Send>, ServerError> + Send + 'static> =
        Box::new(move || operation().map(|value| Box::new(value) as Box<dyn Any + Send>));
    let value = spawn_blocking_boxed(boxed).await?;
    value
        .downcast::<T>()
        .map(|unboxed| *unboxed)
        .map_err(|_| ServerError::StateUnavailable)
}

/// Executes a type-erased blocking closure through one shared Tokio blocking task vtable.
async fn spawn_blocking_boxed(
    operation: Box<dyn FnOnce() -> Result<Box<dyn Any + Send>, ServerError> + Send + 'static>,
) -> Result<Box<dyn Any + Send>, ServerError> {
    tokio::task::spawn_blocking(operation)
        .await
        .map_err(|_| ServerError::StateUnavailable)?
}

/// Resolves an explicit vault path or falls back to configured default, active, or preferred
/// startup vault path while trimming surrounding whitespace.
fn resolve_target_vault_path(
    explicit_path: Option<&str>,
    default_vault_path: Option<&Path>,
    current_vault_path: Option<&str>,
    preferred_startup_path: Option<&str>,
) -> Result<String, ServerError> {
    if let Some(raw) = explicit_path {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return Ok(trimmed.to_owned());
        }
    }
    if let Some(default_path) = default_vault_path {
        let Some(default_text) = default_path.to_str() else {
            return Err(ServerError::Core(CoreError::InvalidVaultPathSegment));
        };
        let trimmed = default_text.trim();
        if !trimmed.is_empty() {
            return Ok(trimmed.to_owned());
        }
    }
    if let Some(active) = current_vault_path {
        let trimmed = active.trim();
        if !trimmed.is_empty() {
            return Ok(trimmed.to_owned());
        }
    }
    if let Some(preferred) = preferred_startup_path {
        let trimmed = preferred.trim();
        if !trimmed.is_empty() {
            return Ok(trimmed.to_owned());
        }
    }
    Err(ServerError::Core(CoreError::EmptyVaultPath))
}

#[cfg(test)]
mod tests {
    use std::env;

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

    #[test]
    fn open_vault_fails_closed_when_no_explicit_default_or_active_path_is_configured() {
        let state = ServerState::new(RuntimeMode::LocalVault);
        for blank_path in [None, Some(""), Some("   ")] {
            let outcome = state.open_vault(blank_path, false);
            assert!(
                matches!(
                    outcome,
                    Err(ServerError::Core(stratomicon_core::CoreError::EmptyVaultPath))
                ),
                "expected EmptyVaultPath for open_vault({blank_path:?}) without default/active vault, got {outcome:?}"
            );
        }
    }

    #[test]
    fn from_shared_bridge_populates_lock_free_gates_atomically_under_core_contention() {
        use std::sync::atomic::AtomicBool;
        use std::thread;
        use std::time::{Duration, Instant};

        let shared_core = Arc::new(Mutex::new(CoreApi::new(RuntimeMode::LocalVault)));
        let keep_running = Arc::new(AtomicBool::new(true));
        let mut contenders = Vec::new();
        for _ in 0..2 {
            let worker_core = Arc::clone(&shared_core);
            let worker_flag = Arc::clone(&keep_running);
            contenders.push(thread::spawn(move || {
                while worker_flag.load(Ordering::Acquire) {
                    if let Ok(_guard) = worker_core.lock() {
                        for _ in 0..256 {
                            std::hint::spin_loop();
                        }
                    }
                    thread::yield_now();
                }
            }));
        }

        let deadline = Instant::now() + Duration::from_secs(2);
        let mut observed_unpopulated = false;
        let mut attempts: usize = 0;
        while attempts < 500 && Instant::now() < deadline {
            let state = ServerState::from_shared_core(Arc::clone(&shared_core));
            let held_guard = shared_core.lock().expect("lock core after construction");
            if !state.is_mcp_enabled().expect("core lock not poisoned") {
                observed_unpopulated = true;
                drop(held_guard);
                drop(state);
                break;
            }
            drop(held_guard);
            drop(state);
            attempts += 1;
        }

        keep_running.store(false, Ordering::Release);
        for contender in contenders {
            contender.join().expect("contender thread must exit");
        }

        assert!(
            !observed_unpopulated,
            "from_shared_bridge must populate mcp_enabled_gate atomically under single lock without try_lock race"
        );

        // Verify disabled server.mcp_enabled also observes false deterministically while locked.
        let mut disabled_api = CoreApi::new(RuntimeMode::LocalVault);
        let _ = disabled_api
            .settings_set(
                &SettingsScope::global("server").expect("server scope"),
                "mcp_enabled",
                stratomicon_core::SettingsValue::Bool(false),
                stratomicon_core::SettingsWriteOptions::new(
                    stratomicon_core::SettingsBucket::Device,
                ),
            )
            .expect("disable mcp");
        let disabled_core = Arc::new(Mutex::new(disabled_api));
        let disabled_state = ServerState::from_shared_core(Arc::clone(&disabled_core));
        let held_disabled = disabled_core.lock().expect("lock disabled core");
        assert!(
            !disabled_state
                .is_mcp_enabled()
                .expect("disabled core not poisoned"),
            "disabled server.mcp_enabled must remain false while core lock is held"
        );
        drop(held_disabled);
    }

    #[cfg(unix)]
    #[test]
    fn open_vault_rejects_non_utf8_default_vault_path_instead_of_creating_mangled_directory() {
        use std::ffi::OsString;
        use std::os::unix::ffi::OsStringExt;

        let base = env::temp_dir().join(format!(
            "stratomicon-nonutf8-vault-repro-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&base);
        let mut raw_vault = base.as_os_str().to_os_string();
        raw_vault.push("/vault-");
        raw_vault.push(OsString::from_vec(vec![0xFF]));
        let real_vault = PathBuf::from(&raw_vault);
        fs::create_dir_all(&real_vault).expect("create real non-utf8 vault directory");
        fs::write(real_vault.join("note.txt"), "real data").expect("seed real file");

        let mangled_vault = base.join("vault-\u{FFFD}");
        let state =
            ServerState::new(RuntimeMode::LocalVault).with_default_vault_path(Some(real_vault));

        for implicit_argument in [None, Some("   ")] {
            let outcome = state.open_vault(implicit_argument, false);
            assert!(
                outcome.is_err(),
                "non-UTF-8 default vault path must fail closed for open_vault({implicit_argument:?}): {outcome:?}"
            );
        }
        let mangled_created = mangled_vault.exists();

        // Explicit valid UTF-8 path must still override an unused non-UTF-8 default path.
        let explicit_vault = base.join("explicit-utf8");
        let explicit_outcome =
            state.open_vault(Some(explicit_vault.to_str().expect("utf8 path")), false);
        let _ = fs::remove_dir_all(&base);

        assert!(
            !mangled_created,
            "open_vault must not create a corrupted U+FFFD directory on disk"
        );
        assert!(
            explicit_outcome.is_ok(),
            "explicit valid UTF-8 raw_path must still open: {explicit_outcome:?}"
        );
    }

    #[test]
    fn open_vault_trims_whitespace_and_falls_back_to_preferred_startup_vault_path() {
        let base = env::temp_dir().join(format!(
            "stratomicon-open-vault-fallback-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&base);
        let vault_dir = base.join("saved-vault");
        fs::create_dir_all(&vault_dir).expect("create vault dir");
        let vault_path_str = vault_dir.to_str().expect("utf8 vault path").to_owned();

        let state = ServerState::new(RuntimeMode::LocalVault);
        let _ = state
            .configure_settings_path(&base.join(stratomicon_core::LOCAL_SETTINGS_FILE_NAME))
            .expect("configure settings");

        // Opening with padded whitespace trims cleanly and registers the vault as startup preference.
        let padded = format!("  {vault_path_str}  ");
        let opened = state
            .open_vault(Some(&padded), false)
            .expect("padded raw_path must trim and open");
        assert!(opened.vault_path.ends_with("saved-vault"));

        // Closing clears current_vault_path while preserving preferred_startup_vault_path.
        let closed = state.close_vault().expect("close vault");
        assert_eq!(closed.vault_state, "closed");
        assert!(closed.vault_path.is_none());

        // Blank/omitted raw_path falls back to preferred_startup_vault_path just like commands/vault.rs.
        let reopened = state
            .open_vault(Some("   "), false)
            .expect("blank raw_path must fall back to preferred startup vault");
        assert!(reopened.vault_path.ends_with("saved-vault"));

        // open_existing_vault also trims padded paths and rejects whitespace-only inputs.
        assert!(matches!(
            state.open_existing_vault("   "),
            Err(ServerError::Core(CoreError::EmptyVaultPath))
        ));
        let reopened_existing = state
            .open_existing_vault(&padded)
            .expect("open_existing_vault must trim whitespace");
        assert!(reopened_existing.vault_path.ends_with("saved-vault"));

        let _ = fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn run_blocking_returns_typed_values_and_propagates_server_errors() {
        let computed = run_blocking(|| Ok::<usize, ServerError>(42))
            .await
            .expect("blocking ok result");
        assert_eq!(computed, 42);

        let err = run_blocking(|| {
            Err::<usize, ServerError>(ServerError::BadRequest {
                code: "test_bad_request",
                message: "invalid input",
            })
        })
        .await
        .expect_err("blocking error must propagate");
        assert!(matches!(
            err,
            ServerError::BadRequest {
                code: "test_bad_request",
                ..
            }
        ));
    }
}
