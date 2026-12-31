// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Thin public [`CoreApi`] facade delegating all domain operations to internal services
//! (`VaultSession`, `DocumentService`, `QueryService`, `PluginService`, `SettingsService`,
//! `WorkspaceService`, `LogService`) and routing all vault content writes through
//! [`crate::mutation::MutationCoordinator`].

mod cache;
mod change_groups;
mod entities;
mod events;
mod file_handlers;
mod file_tags;
mod files;
mod history;
mod logging;
mod plugin_secrets;
mod plugin_wasm;
mod plugins;
mod ruleset;
mod settings;
mod sync;
mod thumbnails;
mod vault;
pub(crate) mod webdav_sync;
mod workspace_state;

use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use std::time::Instant;

use stratomicon_library::NomUtcTimestamp;
use stratomicon_plugin::{PluginPermission, SkippedPluginCandidate, WasmEngine};

use crate::cache::CacheRuntime;
use crate::clock::{SyncClock, SystemClock};
use crate::error::CoreError;
use crate::events::{CoreEvent, EventBus, MutationSource};
use crate::index_health::IndexHealthSnapshot;
use crate::logging::{LogLevel, LogSource, LogSubsystem};
use crate::mutation::{MutationCoordinator, MutationOrigin};
use crate::runtime::{
    CoreSession, CoreVaultPhase, RuntimeHealth, RuntimeMode, EXTERNAL_PLUGINS_SUBDIRECTORY,
    INTERNAL_METADATA_DIRECTORY,
};
use crate::services::{
    ChangeGroupService, CoreReadHandle, EventLogSink, LogService, PluginSecretService,
    PluginService, VaultLifecycleDeps, VaultSession, WorkspaceAccessContext, WorkspaceService,
};
use crate::settings::SettingsService;
use crate::storage::layout::StorageLayout;
use crate::sync::credentials::{
    DefaultSyncCredentialProvider, HostSecretStore, OsKeyringCredentialProvider,
    SyncCredentialProvider,
};
use crate::thumbnails::ThumbnailRuntime;

/// Single public entry point for all external consumers of `stratomicon-core`.
///
/// Transport crates such as `stratomicon-app` (Tauri IPC) and `stratomicon-server` (`axum` / MCP)
/// call exclusively through this facade rather than accessing internal parsers, indexes, plugin
/// registries, or disk services directly.
pub struct CoreApi {
    active_source: MutationSource,
    active_sync_run_id: Option<u64>,
    active_sync_started_at: Option<Instant>,
    active_sync_trigger: Option<String>,
    cache: Arc<CacheRuntime>,
    change_groups: ChangeGroupService,
    clock: Arc<dyn SyncClock>,
    events: EventBus,
    host_secret_store: Option<Arc<dyn HostSecretStore>>,
    logging: LogService,
    plugin_secrets: PluginSecretService,
    plugins: PluginService,
    read_handle: CoreReadHandle,
    settings: SettingsService,
    sync_credentials: Arc<dyn SyncCredentialProvider>,
    sync_in_progress: bool,
    sync_last_error: Option<String>,
    sync_run_seq: u64,
    thumbnails: Arc<ThumbnailRuntime>,
    vault_session: VaultSession,
    webdav_config_generation: u64,
    webdav_config_in_progress: Arc<AtomicBool>,
    workspace: WorkspaceService,
    storage_layout: StorageLayout,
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
        let now_utc = clock.now_utc();
        let storage_layout = StorageLayout::new_ephemeral();
        let logging = LogService::with_runtime_mode(mode);
        let deferred_logs = logging.deferred_queue();
        let plugins = PluginService::new(read_handle.clone()).with_log_queue(deferred_logs.clone());
        let cache = Arc::new(CacheRuntime::with_log_queue(deferred_logs.clone()));
        cache.set_roots(
            storage_layout.roots().local_cache().to_path_buf(),
            storage_layout.roots().local_temp().to_path_buf(),
        );
        let thumbnails = Arc::new(ThumbnailRuntime::with_log_queue(deferred_logs));
        thumbnails.set_cache_root(storage_layout.roots().local_thumbnails().to_path_buf());
        Self {
            active_source: MutationSource::Core,
            active_sync_run_id: None,
            active_sync_started_at: None,
            active_sync_trigger: None,
            cache,
            change_groups: ChangeGroupService::new(),
            clock,
            events: EventBus::new(),
            host_secret_store: None,
            logging,
            plugin_secrets: PluginSecretService::new(),
            plugins,
            vault_session: VaultSession::new(mode, read_handle.clone()),
            read_handle,
            settings: SettingsService::new(now_utc),
            sync_credentials: Arc::new(DefaultSyncCredentialProvider::new()),
            sync_in_progress: false,
            sync_last_error: None,
            sync_run_seq: 0,
            thumbnails,
            webdav_config_generation: 0,
            webdav_config_in_progress: Arc::new(AtomicBool::new(false)),
            workspace: WorkspaceService::new(),
            storage_layout,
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
        let now_utc = clock.now_utc();
        let storage_layout = StorageLayout::new_ephemeral();
        let logging = LogService::with_runtime_mode(mode);
        let deferred_logs = logging.deferred_queue();
        let plugins = PluginService::with_wasm_engine(read_handle.clone(), wasm_engine)
            .with_log_queue(deferred_logs.clone());
        let cache = Arc::new(CacheRuntime::with_log_queue(deferred_logs.clone()));
        cache.set_roots(
            storage_layout.roots().local_cache().to_path_buf(),
            storage_layout.roots().local_temp().to_path_buf(),
        );
        let thumbnails = Arc::new(ThumbnailRuntime::with_log_queue(deferred_logs));
        thumbnails.set_cache_root(storage_layout.roots().local_thumbnails().to_path_buf());
        Self {
            active_source: MutationSource::Core,
            active_sync_run_id: None,
            active_sync_started_at: None,
            active_sync_trigger: None,
            cache,
            change_groups: ChangeGroupService::new(),
            clock,
            events: EventBus::new(),
            host_secret_store: None,
            logging,
            plugin_secrets: PluginSecretService::new(),
            plugins,
            vault_session: VaultSession::new(mode, read_handle.clone()),
            read_handle,
            settings: SettingsService::new(now_utc),
            sync_credentials: Arc::new(DefaultSyncCredentialProvider::new()),
            sync_in_progress: false,
            sync_last_error: None,
            sync_run_seq: 0,
            thumbnails,
            webdav_config_generation: 0,
            webdav_config_in_progress: Arc::new(AtomicBool::new(false)),
            workspace: WorkspaceService::new(),
            storage_layout,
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

    /// Installs a platform [`HostSecretStore`] (OS keyring) for host credentials and binds both
    /// `WebDAV` synchronization credentials and per-plugin secrets to it.
    pub fn set_host_secret_store(&mut self, store: Arc<dyn HostSecretStore>) {
        self.sync_credentials = Arc::new(OsKeyringCredentialProvider::new(Arc::clone(&store)));
        self.plugin_secrets
            .set_host_secret_store(Arc::clone(&store));
        self.host_secret_store = Some(store);
    }

    /// Replaces the runtime credential provider used for `WebDAV` synchronization secrets.
    pub fn set_sync_credential_provider(&mut self, provider: Arc<dyn SyncCredentialProvider>) {
        self.sync_credentials = provider;
    }

    /// Wipes any in-memory credential cache held by `WebDAV` and plugin secret providers on exit.
    pub fn wipe_credential_cache(&self) {
        self.sync_credentials.wipe_in_memory_cache();
        self.plugin_secrets.wipe_in_memory_cache();
    }

    /// Wipes all in-memory credential caches including mutable plugin secret fallback storage.
    pub fn wipe_all_credential_caches(&mut self) {
        self.wipe_credential_cache();
    }

    /// Records a sanitized `WARN plugin.permission.denied` entry and emits `CoreEvent::LogsUpdated`.
    pub(crate) fn log_plugin_permission_denied(
        &mut self,
        plugin_id: &str,
        permission: PluginPermission,
        operation: &str,
        error: &CoreError,
    ) {
        let vault_epoch = self.vault_session.vault_epoch();
        let mut sink = EventLogSink::new(
            &mut self.events,
            self.logging.store_mut(),
            vault_epoch,
            self.active_source,
        );
        sink.record_log_lazy(
            LogLevel::Warn,
            &LogSource::CoreSubsystem(LogSubsystem::Plugin),
            "plugin.permission.denied",
            Some(error.public_message()),
            |fields| {
                fields.insert("error_code".to_owned(), error.code().to_owned());
                fields.insert("operation".to_owned(), operation.to_owned());
                fields.insert("permission".to_owned(), permission.as_str().to_owned());
                fields.insert("plugin_id".to_owned(), plugin_id.to_owned());
            },
        );
    }

    /// Records a sanitized `WARN plugin.permission.denied` entry from read-only (`&self`) paths.
    pub(crate) fn log_plugin_permission_denied_readonly(
        &self,
        plugin_id: &str,
        permission: PluginPermission,
        operation: &str,
        error: &CoreError,
    ) {
        let _ = self.logging.record_readonly_lazy(
            LogLevel::Warn,
            LogSubsystem::Plugin,
            "plugin.permission.denied",
            Some(error.public_message()),
            |fields| {
                fields.insert("error_code".to_owned(), error.code().to_owned());
                fields.insert("operation".to_owned(), operation.to_owned());
                fields.insert("permission".to_owned(), permission.as_str().to_owned());
                fields.insert("plugin_id".to_owned(), plugin_id.to_owned());
            },
        );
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
        let history_policy = self.settings.history_retention_policy();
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
        let previous_vault_key = self.active_vault_credential_key().ok();
        let mut deps = VaultLifecycleDeps {
            active_source: self.active_source,
            change_groups: &mut self.change_groups,
            clock: self.clock.as_ref(),
            events: &mut self.events,
            logging: &mut self.logging,
            plugins: &mut self.plugins,
            settings: &mut self.settings,
            storage_layout: &self.storage_layout,
            workspace: &mut self.workspace,
        };
        let result = operation(&mut self.vault_session, &mut deps);
        if self.vault_session.vault_epoch() != epoch_before {
            if let Some(vault_key) = previous_vault_key {
                self.plugin_secrets.wipe_vault_cache(&vault_key);
            }
            self.active_sync_run_id = None;
            self.active_sync_started_at = None;
            self.active_sync_trigger = None;
            self.sync_in_progress = false;
            self.sync_last_error = None;
            self.webdav_config_generation = self.webdav_config_generation.wrapping_add(1);
        }
        result
    }

    /// Builds a read-only [`WorkspaceAccessContext`] snapshot for [`WorkspaceService`].
    fn workspace_access_context(&self) -> WorkspaceAccessContext {
        WorkspaceAccessContext {
            is_vault_open: self.vault_session.is_open(),
            restore_enabled: self.settings.is_workspace_state_enabled(),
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
    /// Non-superseded external plugin package load failures from the latest vault scan.
    pub external_plugin_errors: Vec<SkippedPluginCandidate>,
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
    /// Constructs a runtime status snapshot from an internal [`CoreSession`], event sequence,
    /// optional index health, and latest vault external plugin load failures.
    #[must_use]
    pub(crate) fn from_session(
        session: &CoreSession,
        event_seq: u64,
        index_health: Option<IndexHealthSnapshot>,
        external_plugin_errors: Vec<SkippedPluginCandidate>,
    ) -> Self {
        let descriptor = session.descriptor();
        let vault_path = session.vault_path().map(|path| path.as_str().to_owned());
        let is_open = session.vault_phase() == CoreVaultPhase::Open;
        let external_plugins_path = if is_open {
            vault_path.as_deref().map(|path| {
                let trimmed = path.trim_end_matches('/');
                format!("{trimmed}/{INTERNAL_METADATA_DIRECTORY}/{EXTERNAL_PLUGINS_SUBDIRECTORY}")
            })
        } else {
            None
        };
        let external_plugin_errors = if is_open {
            external_plugin_errors
        } else {
            Vec::new()
        };
        Self {
            application_name: descriptor.application_name(),
            core_version: descriptor.core_version(),
            event_seq,
            external_plugin_errors,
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

#[cfg(test)]
mod tests {
    use crate::runtime::VaultPath;

    use super::*;

    #[test]
    fn runtime_status_normalizes_external_plugins_path_for_windows_drive_root() {
        let mut session = CoreSession::new(RuntimeMode::LocalVault);
        let drive_root = VaultPath::parse("C:\\").expect("valid Windows drive root vault path");
        assert_eq!(drive_root.as_str(), "C:/");
        session.mark_vault_open(drive_root);

        let status = RuntimeStatus::from_session(&session, 0, None, Vec::new());
        assert_eq!(status.vault_path.as_deref(), Some("C:/"));
        assert_eq!(
            status.external_plugins_path.as_deref(),
            Some("C:/.stratomicon/plugins"),
            "Windows drive root must not produce a double-slash external_plugins_path"
        );

        let slash_drive_root = VaultPath::parse("D:/").expect("valid Windows slash drive root");
        session.mark_vault_open(slash_drive_root);
        let slash_status = RuntimeStatus::from_session(&session, 1, None, Vec::new());
        assert_eq!(
            slash_status.external_plugins_path.as_deref(),
            Some("D:/.stratomicon/plugins")
        );

        let posix_path = VaultPath::parse("/home/alice/vault").expect("valid POSIX vault path");
        session.mark_vault_open(posix_path);
        let posix_status = RuntimeStatus::from_session(&session, 2, None, Vec::new());
        assert_eq!(
            posix_status.external_plugins_path.as_deref(),
            Some("/home/alice/vault/.stratomicon/plugins")
        );

        let unc_path =
            VaultPath::parse("\\\\fileserver\\share\\vault").expect("valid UNC vault path");
        session.mark_vault_open(unc_path);
        let unc_status = RuntimeStatus::from_session(&session, 3, None, Vec::new());
        assert_eq!(
            unc_status.external_plugins_path.as_deref(),
            Some("//fileserver/share/vault/.stratomicon/plugins")
        );

        session.mark_vault_closed();
        let closed_status = RuntimeStatus::from_session(&session, 4, None, Vec::new());
        assert_eq!(closed_status.external_plugins_path, None);
        assert_eq!(closed_status.external_plugin_errors, Vec::new());
    }
}
