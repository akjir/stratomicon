// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Thin public [`CoreApi`] facade delegating all domain operations to internal services
//! (`VaultSession`, `DocumentService`, `QueryService`, `PluginService`, `ConfigService`,
//! `WorkspaceService`, `LogService`) and routing all vault content writes through
//! [`crate::mutation::MutationCoordinator`].

mod change_groups;
mod config;
mod entities;
mod events;
mod file_handlers;
mod files;
mod history;
mod logging;
mod plugin_wasm;
mod plugins;
mod ruleset;
mod sync;
mod vault;
pub(crate) mod webdav_sync;
mod workspace_state;

use std::sync::Arc;

use stratomicon_library::NomUtcTimestamp;
use stratomicon_plugin::WasmEngine;

use crate::clock::{SyncClock, SystemClock};
use crate::error::CoreError;
use crate::events::{CoreEvent, EventBus, MutationSource};
use crate::index_health::IndexHealthSnapshot;
use crate::mutation::{MutationCoordinator, MutationOrigin};
use crate::runtime::{
    CoreSession, CoreVaultPhase, RuntimeHealth, RuntimeMode, EXTERNAL_PLUGINS_SUBDIRECTORY,
    INTERNAL_METADATA_DIRECTORY,
};
use crate::services::{
    ChangeGroupService, ConfigService, CoreReadHandle, LogService, PluginService,
    VaultLifecycleDeps, VaultSession, WorkspaceAccessContext, WorkspaceService,
};
use crate::sync::credentials::{DefaultSyncCredentialProvider, SyncCredentialProvider};

/// Single public entry point for all external consumers of `stratomicon-core`.
///
/// Transport crates such as `stratomicon-app` (Tauri IPC) and `stratomicon-server` (`axum` / MCP)
/// call exclusively through this facade rather than accessing internal parsers, indexes, plugin
/// registries, or disk services directly.
pub struct CoreApi {
    active_source: MutationSource,
    change_groups: ChangeGroupService,
    clock: Arc<dyn SyncClock>,
    config: ConfigService,
    events: EventBus,
    logging: LogService,
    plugins: PluginService,
    read_handle: CoreReadHandle,
    sync_credentials: Arc<dyn SyncCredentialProvider>,
    sync_in_progress: bool,
    sync_last_error: Option<String>,
    vault_session: VaultSession,
    workspace: WorkspaceService,
}

impl CoreApi {
    /// Creates a new isolated core API instance in the specified runtime mode with no open vault.
    #[must_use]
    pub fn new(mode: RuntimeMode) -> Self {
        Self::with_clock(mode, Arc::new(SystemClock))
    }

    /// Creates a new isolated core API instance backed by an explicit injectable [`SyncClock`].
    #[must_use]
    pub fn with_clock(mode: RuntimeMode, clock: Arc<dyn SyncClock>) -> Self {
        let read_handle = CoreReadHandle::new();
        Self {
            active_source: MutationSource::Core,
            change_groups: ChangeGroupService::new(),
            clock,
            config: ConfigService::new(),
            events: EventBus::new(),
            logging: LogService::new(),
            plugins: PluginService::new(read_handle.clone()),
            vault_session: VaultSession::new(mode, read_handle.clone()),
            read_handle,
            sync_credentials: Arc::new(DefaultSyncCredentialProvider::new()),
            sync_in_progress: false,
            sync_last_error: None,
            workspace: WorkspaceService::new(),
        }
    }

    /// Creates a new isolated core API instance backed by explicit injectable [`SyncClock`] and [`WasmEngine`].
    #[must_use]
    pub fn with_clock_and_wasm_engine(
        mode: RuntimeMode,
        clock: Arc<dyn SyncClock>,
        wasm_engine: Arc<dyn WasmEngine>,
    ) -> Self {
        let read_handle = CoreReadHandle::new();
        Self {
            active_source: MutationSource::Core,
            change_groups: ChangeGroupService::new(),
            clock,
            config: ConfigService::new(),
            events: EventBus::new(),
            logging: LogService::new(),
            plugins: PluginService::with_wasm_engine(read_handle.clone(), wasm_engine),
            vault_session: VaultSession::new(mode, read_handle.clone()),
            read_handle,
            sync_credentials: Arc::new(DefaultSyncCredentialProvider::new()),
            sync_in_progress: false,
            sync_last_error: None,
            workspace: WorkspaceService::new(),
        }
    }

    /// Returns the current UTC timestamp observed by this core instance's [`SyncClock`].
    #[must_use]
    pub fn now_utc(&self) -> NomUtcTimestamp {
        self.clock.now_utc()
    }

    /// Returns a cloneable thread-safe [`CoreReadHandle`] for parallel vault reads off the writer lock.
    #[must_use]
    pub fn read_handle(&self) -> CoreReadHandle {
        self.read_handle.clone()
    }

    /// Replaces the UTC clock used for subsequent `NOM Sync 1.0.0` mutation timestamps.
    pub fn set_clock(&mut self, clock: Arc<dyn SyncClock>) {
        self.clock = clock;
    }

    /// Replaces the runtime credential provider used for `WebDAV` synchronization secrets.
    pub fn set_sync_credential_provider(&mut self, provider: Arc<dyn SyncCredentialProvider>) {
        self.sync_credentials = provider;
    }

    /// Emits a domain event tagged with the active vault epoch and mutation source.
    fn emit_event(&mut self, event: CoreEvent) {
        self.events
            .emit_and_notify(self.vault_session.vault_epoch(), self.active_source, event);
    }

    /// Constructs a [`MutationCoordinator`] over the active open vault tagged with `origin`.
    fn mutation_coordinator(
        &mut self,
        origin: MutationOrigin,
    ) -> Result<MutationCoordinator<'_>, CoreError> {
        let vault_epoch = self.vault_session.vault_epoch();
        let history_policy = self.config.history_retention_policy();
        let now_utc = self.clock.now_utc();
        let open_vault = self.vault_session.open_vault_mut()?;
        Ok(MutationCoordinator::new(
            open_vault,
            self.plugins.ruleset_registry(),
            &mut self.events,
            self.logging.store_mut(),
            vault_epoch,
            origin,
        )
        .with_history_policy(history_policy)
        .with_now_utc(now_utc))
    }

    /// Runs a [`VaultSession`] lifecycle transition with disjoint mutable subsystem references.
    fn with_vault_lifecycle<T>(
        &mut self,
        operation: impl FnOnce(&mut VaultSession, &mut VaultLifecycleDeps<'_>) -> T,
    ) -> T {
        let epoch_before = self.vault_session.vault_epoch();
        let mut deps = VaultLifecycleDeps {
            active_source: self.active_source,
            change_groups: &mut self.change_groups,
            config: &mut self.config,
            events: &mut self.events,
            logging: &mut self.logging,
            plugins: &mut self.plugins,
            workspace: &mut self.workspace,
        };
        let result = operation(&mut self.vault_session, &mut deps);
        if self.vault_session.vault_epoch() != epoch_before {
            self.sync_in_progress = false;
            self.sync_last_error = None;
        }
        result
    }

    /// Builds a read-only [`WorkspaceAccessContext`] snapshot for [`WorkspaceService`].
    fn workspace_access_context(&self) -> WorkspaceAccessContext {
        WorkspaceAccessContext {
            is_vault_open: self.vault_session.is_open(),
            restore_enabled: self.config.is_workspace_state_enabled(),
            vault_epoch: self.vault_session.vault_epoch(),
        }
    }
}

/// Snapshot of core runtime identity, health, execution mode, and single-vault state machine status.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RuntimeStatus {
    /// Canonical application name reported by `stratomicon-core`.
    pub application_name: &'static str,
    /// Core crate semantic version.
    pub core_version: &'static str,
    /// Sequence number of the latest committed domain event (`0` if none emitted yet).
    pub event_seq: u64,
    /// Normalized `<vault_path>/.stratomicon/plugins` directory path when a vault is open.
    pub external_plugins_path: Option<String>,
    /// Current health state of the core runtime.
    pub health: RuntimeHealth,
    /// Current `SQLite` index consistency report when a vault is open.
    pub index_health: Option<IndexHealthSnapshot>,
    /// Active runtime execution mode.
    pub mode: RuntimeMode,
    /// Monotonic vault lifecycle epoch counter incremented on vault open and close transitions.
    pub vault_epoch: u64,
    /// Normalized configured or open vault path, when present.
    pub vault_path: Option<String>,
    /// Explicit lifecycle phase of the single-vault state machine.
    pub vault_state: CoreVaultPhase,
}

impl RuntimeStatus {
    /// Constructs a runtime status snapshot from an internal [`CoreSession`], event sequence, and optional index health.
    #[must_use]
    pub(crate) fn from_session(
        session: &CoreSession,
        event_seq: u64,
        index_health: Option<IndexHealthSnapshot>,
    ) -> Self {
        let descriptor = session.descriptor();
        let vault_path = session.vault_path().map(|path| path.as_str().to_owned());
        let external_plugins_path = if session.vault_phase() == CoreVaultPhase::Open {
            vault_path.as_deref().map(|path| {
                format!("{path}/{INTERNAL_METADATA_DIRECTORY}/{EXTERNAL_PLUGINS_SUBDIRECTORY}")
            })
        } else {
            None
        };
        Self {
            application_name: descriptor.application_name(),
            core_version: descriptor.core_version(),
            event_seq,
            external_plugins_path,
            health: CoreSession::health(),
            index_health,
            mode: descriptor.mode(),
            vault_epoch: session.vault_epoch(),
            vault_path,
            vault_state: session.vault_phase(),
        }
    }
}
