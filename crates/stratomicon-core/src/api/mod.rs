// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Unified public API facade isolating all `stratomicon-core` internals from transport crates.

mod config;
mod entities;
mod events;
mod file_handlers;
pub(crate) mod files;
mod logging;
mod plugin_helpers;
pub(crate) mod plugin_wasm;
pub(crate) mod plugins;
mod ruleset;
pub(crate) mod vault;
mod workspace_state;

use std::sync::Arc;

use stratomicon_plugin::{PluginRegistry, PluginTrustPolicy};
use stratomicon_ruleset::CompiledRegistry;

use crate::config::ConfigStore;
use crate::error::CoreError;
use crate::events::{CoreEvent, EventBus, MutationSource};
use crate::logging::LogStore;
use crate::runtime::{
    CoreSession, CoreVaultPhase, RuntimeHealth, RuntimeMode, EXTERNAL_PLUGINS_SUBDIRECTORY,
    INTERNAL_METADATA_DIRECTORY,
};
use crate::storage::vault::VaultService;
use crate::workspace_state::WorkspaceStateStore;

/// Subdirectory name storing daily diagnostic log files alongside `config.nom`.
const LOGS_SUBDIRECTORY: &str = "logs";

/// Subdirectory name storing per-vault device-local state and `vault_local` overrides.
const VAULTS_LOCAL_SUBDIRECTORY: &str = "vaults";

/// Single public entry point for all external consumers of `stratomicon-core`.
///
/// Transport crates such as `stratomicon-app` (Tauri IPC) and `stratomicon-server` (`axum` / MCP)
/// call exclusively through this facade rather than accessing internal parsers, indexes, plugin
/// registries, or disk services directly.
pub struct CoreApi {
    active_source: MutationSource,
    config: ConfigStore,
    content_revision: u64,
    events: EventBus,
    has_explicit_log_directory: bool,
    logger: LogStore,
    plugins: PluginRegistry,
    rulesets: Arc<CompiledRegistry>,
    session: CoreSession,
    vault: Option<VaultService>,
    workspace_state: WorkspaceStateStore,
}

impl CoreApi {
    /// Creates a new isolated core API instance in the specified runtime mode with no open vault.
    #[must_use]
    pub fn new(mode: RuntimeMode) -> Self {
        Self {
            active_source: MutationSource::Core,
            config: ConfigStore::new(),
            content_revision: 0,
            events: EventBus::new(),
            has_explicit_log_directory: false,
            logger: LogStore::new(),
            plugins: PluginRegistry::new(PluginTrustPolicy::new()),
            rulesets: Arc::new(CompiledRegistry::empty()),
            session: CoreSession::new(mode),
            vault: None,
            workspace_state: WorkspaceStateStore::new(),
        }
    }

    /// Emits a domain event tagged with the active vault epoch and mutation source without cloning.
    fn emit_event(&mut self, event: CoreEvent) {
        if matches!(
            event,
            CoreEvent::EntityCreated { .. }
                | CoreEvent::EntityUpdated { .. }
                | CoreEvent::EntityMoved { .. }
                | CoreEvent::EntityDeleted { .. }
                | CoreEvent::FolderCreated { .. }
                | CoreEvent::FolderRenamed { .. }
                | CoreEvent::FolderDeleted { .. }
                | CoreEvent::VaultFileChanged { .. }
                | CoreEvent::VaultFileMoved { .. }
                | CoreEvent::PluginsChanged
        ) {
            self.content_revision = self.content_revision.wrapping_add(1);
        }
        self.events
            .emit_and_notify(self.session.vault_epoch(), self.active_source, event);
    }

    /// Borrows the open vault service or returns [`CoreError::VaultNotOpen`].
    fn vault(&self) -> Result<&VaultService, CoreError> {
        self.vault.as_ref().ok_or(CoreError::VaultNotOpen)
    }

    /// Mutably borrows the open vault service or returns [`CoreError::VaultNotOpen`].
    fn vault_mut(&mut self) -> Result<&mut VaultService, CoreError> {
        self.vault.as_mut().ok_or(CoreError::VaultNotOpen)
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
    /// Constructs a runtime status snapshot from an internal [`CoreSession`] and event sequence.
    #[must_use]
    pub(crate) fn from_session(session: &CoreSession, event_seq: u64) -> Self {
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
            mode: descriptor.mode(),
            vault_epoch: session.vault_epoch(),
            vault_path,
            vault_state: session.vault_phase(),
        }
    }
}
