// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Thread-safe server state wrapping `stratomicon-core`'s [`CoreApi`] and MCP session tracking.

use std::collections::{BTreeMap, HashSet};
use std::env;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::Value as JsonValue;
use stratomicon_core::{
    ConfigScope, ConfigValue, CoreApi, CoreError, CoreEventEnvelope, CoreVaultPhase, EntityFilter,
    EventSubscriptionId, LogLevel, LogSubsystem, MutationSource, ResolvedSyncRules, RuntimeMode,
    DEFAULT_SERVER_BIND_ADDRESS,
};
use tokio::sync::broadcast;

use crate::dto::{
    config_section_to_json, config_value_to_json, json_to_config_value, ActiveSchemaDto,
    ConfigScopeDto, ConfigSnapshotDto, CreateEntityRequestDto, DeletedFolderDto, EntityDetailDto,
    EntityFilterDto, EntitySummaryDto, FileHandlerPreferenceDto, IndexStatsDto,
    LogRecordResponseDto, LogSnapshotDto, MovedVaultFileDto, NomFileDto, OpenedVaultFileDto,
    PluginDescriptorDto, RawNomSaveResultDto, RawNomValidationDto, RawTextFileDetailDto,
    RenamedFolderDto, RuntimeStatusDto, ServerStatusDto, VaultBinaryFileDto, VaultFileEntryDto,
    VaultMutationResultDto, VaultRegistrySnapshotDto, VaultSnapshotDto,
};
use crate::error::ServerError;
use crate::events::EventStreamSetup;
use crate::security::constant_time_eq;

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

/// Shared server state delegating all vault and plugin operations exclusively to [`CoreApi`].
#[derive(Clone)]
pub struct ServerState {
    inner: Arc<ServerStateInner>,
    source: MutationSource,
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

        Self {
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
            source: MutationSource::Api,
        }
    }

    /// Returns a lightweight clone attributing core mutations to [`MutationSource::Mcp`].
    #[must_use]
    pub(crate) fn as_mcp(&self) -> Self {
        Self {
            inner: Arc::clone(&self.inner),
            source: MutationSource::Mcp,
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

    /// Clears buffered diagnostic logs and deletes local log files for the active stream.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when locking or disk reinitialization fails.
    pub fn clear_logs(&self) -> Result<LogSnapshotDto, ServerError> {
        let mut core = self.lock_core()?;
        let snapshot = core.with_mutation_source(self.source, CoreApi::clear_logs)?;
        Ok(LogSnapshotDto::from(snapshot))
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
        let status = core.with_mutation_source(self.source, |api| {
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
        let mut core = self.lock_core()?;
        let snapshot = core.configure_config_path(path)?;
        Ok(ConfigSnapshotDto::from(snapshot))
    }

    /// Loads bundled Core plugins from `directory` into the managed core plugin registry.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when locking or manifest loading fails.
    pub fn configure_core_plugins_dir(&self, directory: &Path) -> Result<usize, ServerError> {
        self.configure_core_plugins_dir_excluding(directory, &[])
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
        let mut core = self.lock_core()?;
        Ok(core.configure_core_plugins_dir_excluding(directory, excluded_ids)?)
    }

    /// Copies a `.nom` or non-`.nom` vault file to a new relative path inside the open vault.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when no vault is open, paths are unsafe, targets collide, or I/O fails.
    pub fn copy_vault_file(
        &self,
        source_relative_path: &str,
        target_relative_path: &str,
    ) -> Result<VaultFileEntryDto, ServerError> {
        let mut core = self.lock_core()?;
        let copied = core.with_mutation_source(self.source, |api| {
            api.copy_vault_file(source_relative_path, target_relative_path)
        })?;
        Ok(VaultFileEntryDto::from(copied))
    }

    /// Creates a new `.nom` entity in the open vault and returns its resolved detail view.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when no vault is open, the request fails Layer 1 or matched Layer 2
    /// `Error` validation, or persistence fails.
    pub fn create_entity(
        &self,
        request_dto: CreateEntityRequestDto,
    ) -> Result<EntityDetailDto, ServerError> {
        let request = request_dto.try_into_core()?;
        let mut core = self.lock_core()?;
        let detail = core.with_mutation_source(self.source, |api| api.create_entity(&request))?;
        Ok(EntityDetailDto::from(detail))
    }

    /// Creates a new folder inside the open vault and returns the refreshed folder list.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when no vault is open, the folder path is unsafe, or creation fails.
    pub fn create_folder(&self, relative_path: &str) -> Result<Vec<String>, ServerError> {
        let mut core = self.lock_core()?;
        Ok(core.with_mutation_source(self.source, |api| api.create_folder(relative_path))?)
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
    /// Returns [`ServerError`] when validation, directory creation, or indexing fails.
    pub fn create_vault(
        &self,
        parent_path: &str,
        vault_name: &str,
        seed_if_empty: bool,
    ) -> Result<VaultMutationResultDto, ServerError> {
        let mut core = self.lock_core()?;
        self.ensure_remote_vault_switch_allowed(&core)?;
        let result = core.with_mutation_source(self.source, |api| {
            api.create_vault(parent_path, vault_name, seed_if_empty)
        })?;
        Ok(VaultMutationResultDto::from(result))
    }

    /// Deletes a `.nom` entity from disk and returns refreshed index statistics.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when no vault is open, the entity is missing, or deletion fails.
    pub fn delete_entity(&self, entity_id: &str) -> Result<IndexStatsDto, ServerError> {
        let mut core = self.lock_core()?;
        let stats = core.with_mutation_source(self.source, |api| api.delete_entity(entity_id))?;
        Ok(IndexStatsDto::from(stats))
    }

    /// Deletes a folder inside the open vault (`recursive = false` requires empty).
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when no vault is open, the folder is invalid/non-empty, or deletion fails.
    pub fn delete_folder(
        &self,
        relative_path: &str,
        recursive: bool,
    ) -> Result<DeletedFolderDto, ServerError> {
        let mut core = self.lock_core()?;
        let deleted = core.with_mutation_source(self.source, |api| {
            api.delete_folder(relative_path, recursive)
        })?;
        Ok(DeletedFolderDto::from(deleted))
    }

    /// Permanently deletes a `.nom` or non-`.nom` vault file inside the open vault.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when no vault is open, the file is missing or unsafe, or deletion fails.
    pub fn delete_vault_file(&self, relative_path: &str) -> Result<IndexStatsDto, ServerError> {
        let mut core = self.lock_core()?;
        let stats =
            core.with_mutation_source(self.source, |api| api.delete_vault_file(relative_path))?;
        Ok(IndexStatsDto::from(stats))
    }

    /// Returns the optional static frontend directory configured for browser debugging.
    #[must_use]
    pub fn frontend_dir(&self) -> Option<&Path> {
        self.inner.frontend_dir.as_deref()
    }

    /// Returns the read-only active `STRAT-RULESET 0.5.0` schema across all active plugin rulesets.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError::StateUnavailable`] if the core lock is poisoned.
    pub fn get_active_schema(&self) -> Result<ActiveSchemaDto, ServerError> {
        let core = self.lock_core()?;
        Ok(ActiveSchemaDto::from(core.ruleset_registry()))
    }

    /// Returns the complete active `config.nom` snapshot across module and plugin scopes.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError::StateUnavailable`] if the core lock is poisoned.
    pub fn get_config(&self) -> Result<ConfigSnapshotDto, ServerError> {
        let core = self.lock_core()?;
        Ok(ConfigSnapshotDto::from(core.get_config()))
    }

    /// Loads one `.nom` entity together with live backlinks, outgoing links, and Layer 2 validation.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when no vault is open or the entity cannot be loaded.
    pub fn get_entity(&self, entity_id: &str) -> Result<EntityDetailDto, ServerError> {
        let core = self.lock_core()?;
        let detail = core.get_entity(entity_id)?;
        Ok(EntityDetailDto::from(detail))
    }

    /// Returns the complete diagnostic log snapshot for host UI consumers.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError::StateUnavailable`] if the internal state lock is poisoned.
    pub fn get_logs(&self) -> Result<LogSnapshotDto, ServerError> {
        let core = self.lock_core()?;
        Ok(LogSnapshotDto::from(core.get_log_snapshot()))
    }

    /// Returns a snapshot of core runtime metadata, health, and active vault configuration.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError::StateUnavailable`] if the internal state lock is poisoned.
    pub fn get_runtime_status(&self) -> Result<RuntimeStatusDto, ServerError> {
        let core = self.lock_core()?;
        Ok(RuntimeStatusDto::from(core.get_runtime_status()))
    }

    /// Returns HTTP/MCP server status reflecting `config.nom`, host mode, and active bind address.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError::StateUnavailable`] if internal locks are poisoned.
    pub fn get_server_status(&self) -> Result<ServerStatusDto, ServerError> {
        let core = self.lock_core()?;
        let config = core.get_config();
        let server_scope = ConfigScope::Module("server".to_owned());
        let allow_remote_vault_switch = config
            .document
            .get_bool(&server_scope, "allow_remote_vault_switch")
            .unwrap_or(false);
        let auto_start = config
            .document
            .get_bool(&server_scope, "auto_start")
            .unwrap_or(false);
        let bind_address = config
            .document
            .get_str(&server_scope, "bind_address")
            .unwrap_or(DEFAULT_SERVER_BIND_ADDRESS)
            .to_owned();
        let mcp_enabled = config
            .document
            .get_bool(&server_scope, "mcp_enabled")
            .unwrap_or(true);
        let listen = self
            .inner
            .listen_address
            .lock()
            .map_err(|_| ServerError::StateUnavailable)?
            .map(|address| address.to_string());
        let mcp_url = if mcp_enabled {
            listen
                .as_deref()
                .map(|address| format!("http://{address}/mcp"))
        } else {
            None
        };
        let is_running = listen.is_some();
        Ok(ServerStatusDto {
            allow_remote_vault_switch,
            auto_start,
            bind_address,
            listen_address: listen,
            mcp_enabled,
            mcp_url,
            mode: self.inner.host_mode.as_str(),
            state: if is_running { "running" } else { "stopped" },
        })
    }

    /// Resolves effective declarative sync rules for a relative vault file path.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when the path is invalid or state locking fails.
    pub fn get_sync_rules_for(
        &self,
        relative_path: &str,
    ) -> Result<ResolvedSyncRules, ServerError> {
        let core = self.lock_core()?;
        Ok(core.get_sync_rules_for(relative_path)?)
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

    /// Executes a declared WASM plugin command under trust policy and sandbox limits.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when the plugin, command, policy, or sandbox rejects execution.
    pub fn invoke_plugin_command(
        &self,
        plugin_id: &str,
        command: &str,
        payload: &JsonValue,
    ) -> Result<JsonValue, ServerError> {
        let mut core = self.lock_core()?;
        Ok(core.with_mutation_source(self.source, |api| {
            api.invoke_plugin_command(plugin_id, command, payload)
        })?)
    }

    /// Reads one typed configuration option directly without cloning the full configuration snapshot.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when locking fails or `scope`/`key` fails validation.
    pub fn get_config_option(
        &self,
        scope: &ConfigScope,
        key: &str,
    ) -> Result<Option<ConfigValue>, ServerError> {
        let core = self.lock_core()?;
        Ok(core.get_config_option(scope, key)?)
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

    /// Lists or searches indexed `.nom` entities matching `filter_dto`.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when no vault is open or filtering fails.
    pub fn list_entities(
        &self,
        filter_dto: EntityFilterDto,
    ) -> Result<Vec<EntitySummaryDto>, ServerError> {
        let filter = EntityFilter::from(filter_dto);
        let core = self.lock_core()?;
        let summaries = core.list_entities(&filter)?;
        Ok(summaries.into_iter().map(EntitySummaryDto::from).collect())
    }

    /// Lists local file handling preferences for all known non-`.nom` extensions.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError::StateUnavailable`] if the internal state lock is poisoned.
    pub fn list_file_handlers(&self) -> Result<Vec<FileHandlerPreferenceDto>, ServerError> {
        let core = self.lock_core()?;
        Ok(core
            .list_file_handlers()
            .into_iter()
            .map(FileHandlerPreferenceDto::from)
            .collect())
    }

    /// Lists all non-hidden relative folder paths currently present in the open vault.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when no vault is open or folder listing fails.
    pub fn list_folders(&self) -> Result<Vec<String>, ServerError> {
        let core = self.lock_core()?;
        Ok(core.list_folders()?)
    }

    /// Lists all loaded plugins with origin, risk classification, and approval status.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError::StateUnavailable`] if the internal state lock is poisoned.
    pub fn list_plugins(&self) -> Result<Vec<PluginDescriptorDto>, ServerError> {
        let core = self.lock_core()?;
        Ok(core
            .list_plugins()
            .into_iter()
            .map(PluginDescriptorDto::from)
            .collect())
    }

    /// Lists all non-hidden regular files (`.nom` and non-`.nom`) in the open vault.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when no vault is open or file discovery fails.
    pub fn list_vault_files(&self) -> Result<Vec<VaultFileEntryDto>, ServerError> {
        let core = self.lock_core()?;
        Ok(core
            .list_vault_files()?
            .into_iter()
            .map(VaultFileEntryDto::from)
            .collect())
    }

    /// Lists all registered vaults and the current active vault selection.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError::StateUnavailable`] if the internal state lock is poisoned.
    pub fn list_vaults(&self) -> Result<VaultRegistrySnapshotDto, ServerError> {
        let core = self.lock_core()?;
        Ok(VaultRegistrySnapshotDto::from(core.list_vaults()))
    }

    /// Records a structured host or UI diagnostic log event under a canonical core subsystem.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when level/subsystem parsing or state locking fails.
    pub fn log_event(
        &self,
        level_raw: &str,
        subsystem_raw: &str,
        event: &str,
        fields: &BTreeMap<String, String>,
        message: Option<&str>,
    ) -> Result<LogRecordResponseDto, ServerError> {
        let level = LogLevel::from_str_name(level_raw).ok_or(CoreError::InvalidLogLevel)?;
        let subsystem =
            LogSubsystem::from_str_name(subsystem_raw).ok_or(CoreError::InvalidLogSubsystem)?;
        let mut core = self.lock_core()?;
        let recorded = core.log_event(level, subsystem, event, fields, message);
        Ok(LogRecordResponseDto { recorded })
    }

    /// Moves or renames a `.nom` file on disk while preserving its stable Base62 entity ID.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when no vault is open, the path is unsafe, or moving fails.
    pub fn move_entity(
        &self,
        entity_id: &str,
        new_relative_path: &str,
    ) -> Result<EntityDetailDto, ServerError> {
        let mut core = self.lock_core()?;
        let detail = core.with_mutation_source(self.source, |api| {
            api.move_entity(entity_id, new_relative_path)
        })?;
        Ok(EntityDetailDto::from(detail))
    }

    /// Moves a folder inside the open vault to `new_relative_path`, updating nested `.nom` index paths.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when no vault is open, paths are unsafe, moving into self, or moving fails.
    pub fn move_folder(
        &self,
        old_relative_path: &str,
        new_relative_path: &str,
    ) -> Result<RenamedFolderDto, ServerError> {
        let mut core = self.lock_core()?;
        let moved = core.with_mutation_source(self.source, |api| {
            api.move_folder(old_relative_path, new_relative_path)
        })?;
        Ok(RenamedFolderDto::from(moved))
    }

    /// Moves a registered vault directory into `new_parent_path` preserving its stable vault ID.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when the vault is missing, destination is invalid, or moving fails.
    pub fn move_vault(
        &self,
        vault_id: &str,
        new_parent_path: &str,
    ) -> Result<VaultMutationResultDto, ServerError> {
        let mut core = self.lock_core()?;
        self.ensure_remote_vault_switch_allowed(&core)?;
        let result = core
            .with_mutation_source(self.source, |api| api.move_vault(vault_id, new_parent_path))?;
        Ok(VaultMutationResultDto::from(result))
    }

    /// Moves or renames any file (`.nom` or non-`.nom`) inside the active vault.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when no vault is open, paths are unsafe, targets collide, or I/O fails.
    pub fn move_vault_file(
        &self,
        old_relative_path: &str,
        new_relative_path: &str,
    ) -> Result<MovedVaultFileDto, ServerError> {
        let mut core = self.lock_core()?;
        let moved = core.with_mutation_source(self.source, |api| {
            api.move_vault_file(old_relative_path, new_relative_path)
        })?;
        Ok(MovedVaultFileDto::from(moved))
    }

    /// Opens an existing local directory as a vault without creating missing directories or seeding.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when remote switching is locked, the directory is missing, or indexing fails.
    pub fn open_existing_vault(&self, raw_path: &str) -> Result<VaultSnapshotDto, ServerError> {
        let mut core = self.lock_core()?;
        self.ensure_remote_vault_switch_allowed(&core)?;
        let snapshot =
            core.with_mutation_source(self.source, |api| api.open_existing_vault(raw_path))?;
        Ok(VaultSnapshotDto::from(snapshot))
    }

    /// Opens a local vault directory, falling back to the configured default vault path when omitted.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when remote switching is locked, the path is invalid, or indexing fails.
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
        let snapshot = core.with_mutation_source(self.source, |api| {
            api.open_vault(&target_path, seed_if_empty)
        })?;
        Ok(VaultSnapshotDto::from(snapshot))
    }

    /// Classifies and opens any vault file across the four-stage dispatch chain.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when no vault is open, the path is unsafe or missing, or reading fails.
    pub fn open_vault_file(
        &self,
        relative_path: &str,
        mime_type: Option<&str>,
    ) -> Result<OpenedVaultFileDto, ServerError> {
        let core = self.lock_core()?;
        let opened = core.open_vault_file(relative_path, mime_type)?;
        Ok(OpenedVaultFileDto::from(opened))
    }

    /// Clears diagnostic logs on behalf of a verified Core plugin holding `log:manage`.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when the plugin is missing, non-Core, lacks `log:manage`, or I/O fails.
    pub fn plugin_clear_logs(&self, plugin_id: &str) -> Result<LogSnapshotDto, ServerError> {
        let mut core = self.lock_core()?;
        let snapshot =
            core.with_mutation_source(self.source, |api| api.plugin_clear_logs(plugin_id))?;
        Ok(LogSnapshotDto::from(snapshot))
    }

    /// Copies any vault file on behalf of an active plugin holding `file:write`.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when the plugin lacks `file:write` or copying fails.
    pub fn plugin_copy_vault_file(
        &self,
        plugin_id: &str,
        source_relative_path: &str,
        target_relative_path: &str,
    ) -> Result<VaultFileEntryDto, ServerError> {
        let mut core = self.lock_core()?;
        let copied = core.with_mutation_source(self.source, |api| {
            api.plugin_copy_vault_file(plugin_id, source_relative_path, target_relative_path)
        })?;
        Ok(VaultFileEntryDto::from(copied))
    }

    /// Deletes a vault folder on behalf of an active plugin holding `file:write`.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when the plugin lacks `file:write` or deletion fails.
    pub fn plugin_delete_folder(
        &self,
        plugin_id: &str,
        relative_path: &str,
        recursive: bool,
    ) -> Result<DeletedFolderDto, ServerError> {
        let mut core = self.lock_core()?;
        let deleted = core.with_mutation_source(self.source, |api| {
            api.plugin_delete_folder(plugin_id, relative_path, recursive)
        })?;
        Ok(DeletedFolderDto::from(deleted))
    }

    /// Permanently deletes any vault file on behalf of an active plugin holding `file:write`.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when the plugin lacks `file:write` or deletion fails.
    pub fn plugin_delete_vault_file(
        &self,
        plugin_id: &str,
        relative_path: &str,
    ) -> Result<IndexStatsDto, ServerError> {
        let mut core = self.lock_core()?;
        let stats = core.with_mutation_source(self.source, |api| {
            api.plugin_delete_vault_file(plugin_id, relative_path)
        })?;
        Ok(IndexStatsDto::from(stats))
    }

    /// Reads a config option or complete section on behalf of `plugin_id` (`config:read`).
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when permission, scope, or key validation fails.
    pub fn plugin_get_config(
        &self,
        plugin_id: &str,
        scope_dto: ConfigScopeDto,
        key: Option<&str>,
    ) -> Result<JsonValue, ServerError> {
        let scope = ConfigScope::try_from(scope_dto)?;
        let core = self.lock_core()?;
        if let Some(option_key) = key {
            let value = core.plugin_get_config_option(plugin_id, &scope, option_key)?;
            Ok(value.map_or(JsonValue::Null, |entry| config_value_to_json(&entry)))
        } else {
            let section = core.plugin_get_config_section(plugin_id, &scope)?;
            Ok(config_section_to_json(&section))
        }
    }

    /// Reads diagnostic logs on behalf of a verified Core plugin holding `log:read`.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when the plugin is missing, non-Core, or lacks `log:read`.
    pub fn plugin_get_logs(&self, plugin_id: &str) -> Result<LogSnapshotDto, ServerError> {
        let core = self.lock_core()?;
        Ok(LogSnapshotDto::from(core.plugin_get_logs(plugin_id)?))
    }

    /// Resolves effective declarative sync rules on behalf of `plugin_id` (`sync:rules`).
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when the plugin lacks `sync:rules` or `relative_path` is invalid.
    pub fn plugin_get_sync_rules_for(
        &self,
        plugin_id: &str,
        relative_path: &str,
    ) -> Result<ResolvedSyncRules, ServerError> {
        let core = self.lock_core()?;
        Ok(core.plugin_get_sync_rules_for(plugin_id, relative_path)?)
    }

    /// Emits a structured diagnostic log entry attributed strictly to registered `plugin_id`.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when the level is invalid, `plugin_id` is unregistered, or locking fails.
    pub fn plugin_log_event(
        &self,
        plugin_id: &str,
        level_raw: &str,
        event: &str,
        fields: &BTreeMap<String, String>,
        message: Option<&str>,
    ) -> Result<LogRecordResponseDto, ServerError> {
        let level = LogLevel::from_str_name(level_raw).ok_or(CoreError::InvalidLogLevel)?;
        let mut core = self.lock_core()?;
        let recorded = core.plugin_log_event(plugin_id, level, event, fields, message)?;
        Ok(LogRecordResponseDto { recorded })
    }

    /// Moves a folder inside the open vault on behalf of an active plugin holding `file:write`.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when the plugin lacks `file:write` or moving fails.
    pub fn plugin_move_folder(
        &self,
        plugin_id: &str,
        old_relative_path: &str,
        new_relative_path: &str,
    ) -> Result<RenamedFolderDto, ServerError> {
        let mut core = self.lock_core()?;
        let moved = core.with_mutation_source(self.source, |api| {
            api.plugin_move_folder(plugin_id, old_relative_path, new_relative_path)
        })?;
        Ok(RenamedFolderDto::from(moved))
    }

    /// Moves or renames any vault file on behalf of an active plugin holding `file:write`.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when the plugin lacks `file:write` or the move operation fails.
    pub fn plugin_move_vault_file(
        &self,
        plugin_id: &str,
        old_relative_path: &str,
        new_relative_path: &str,
    ) -> Result<MovedVaultFileDto, ServerError> {
        let mut core = self.lock_core()?;
        let moved = core.with_mutation_source(self.source, |api| {
            api.plugin_move_vault_file(plugin_id, old_relative_path, new_relative_path)
        })?;
        Ok(MovedVaultFileDto::from(moved))
    }

    /// Reads a bounded vault file as base64 on behalf of `plugin_id` (`file:read`).
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when the plugin lacks `file:read` or reading fails.
    pub fn plugin_read_vault_file_base64(
        &self,
        plugin_id: &str,
        relative_path: &str,
    ) -> Result<VaultBinaryFileDto, ServerError> {
        let core = self.lock_core()?;
        Ok(VaultBinaryFileDto::from(
            core.plugin_read_vault_file_base64(plugin_id, relative_path)?,
        ))
    }

    /// Removes one config option inside `plugin_id`'s writable config scope (`config:write`).
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when permission, scope isolation, or persistence fails.
    pub fn plugin_remove_config_option(
        &self,
        plugin_id: &str,
        scope_dto: Option<ConfigScopeDto>,
        key: &str,
    ) -> Result<JsonValue, ServerError> {
        let scope = match scope_dto {
            Some(explicit) => ConfigScope::try_from(explicit)?,
            None => ConfigScope::plugin(plugin_id)?,
        };
        let mut core = self.lock_core()?;
        let section = core.with_mutation_source(self.source, |api| {
            api.plugin_remove_config_option(plugin_id, &scope, key)
        })?;
        Ok(config_section_to_json(&section))
    }

    /// Renames a folder inside the open vault on behalf of an active plugin holding `file:write`.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when the plugin lacks `file:write` or renaming fails.
    pub fn plugin_rename_folder(
        &self,
        plugin_id: &str,
        old_relative_path: &str,
        new_name: &str,
    ) -> Result<RenamedFolderDto, ServerError> {
        let mut core = self.lock_core()?;
        let renamed = core.with_mutation_source(self.source, |api| {
            api.plugin_rename_folder(plugin_id, old_relative_path, new_name)
        })?;
        Ok(RenamedFolderDto::from(renamed))
    }

    /// Writes a non-`.nom` UTF-8 plain-text file on behalf of `plugin_id` (`file:write`).
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when the plugin lacks `file:write` or saving fails.
    pub fn plugin_save_raw_text_file(
        &self,
        plugin_id: &str,
        relative_path: &str,
        content: &str,
    ) -> Result<RawTextFileDetailDto, ServerError> {
        let mut core = self.lock_core()?;
        let saved = core.with_mutation_source(self.source, |api| {
            api.plugin_save_raw_text_file(plugin_id, relative_path, content)
        })?;
        Ok(RawTextFileDetailDto::from(saved))
    }

    /// Sets one config option inside `plugin_id`'s own plugin scope (`config:write`).
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when permission, scope isolation, value bounds, or persistence fails.
    pub fn plugin_set_config_option(
        &self,
        plugin_id: &str,
        scope_dto: Option<ConfigScopeDto>,
        key: &str,
        value: &JsonValue,
    ) -> Result<JsonValue, ServerError> {
        let scope = match scope_dto {
            Some(explicit) => ConfigScope::try_from(explicit)?,
            None => ConfigScope::plugin(plugin_id)?,
        };
        let typed_value = json_to_config_value(value)?;
        let mut core = self.lock_core()?;
        let section = core.with_mutation_source(self.source, |api| {
            api.plugin_set_config_option(plugin_id, &scope, key, typed_value)
        })?;
        Ok(config_section_to_json(&section))
    }

    /// Subscribes to live core event broadcasts before snapshotting optional replay state for SSE.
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

    /// Reads a validated read-only plugin UI asset strictly contained inside the plugin package.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when the asset is missing, invalid, or exceeds size limits.
    pub fn read_plugin_asset(
        &self,
        plugin_id: &str,
        asset_path: &str,
    ) -> Result<(Vec<u8>, &'static str), ServerError> {
        let core = self.lock_core()?;
        Ok(core.read_plugin_asset(plugin_id, asset_path)?)
    }

    /// Reads a bounded vault file encoded as base64 for plugin previews.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when no vault is open, the file is missing, or size exceeds bounds.
    pub fn read_vault_file_base64(
        &self,
        relative_path: &str,
    ) -> Result<VaultBinaryFileDto, ServerError> {
        let core = self.lock_core()?;
        let file = core.read_vault_file_base64(relative_path)?;
        Ok(VaultBinaryFileDto::from(file))
    }

    /// Reads raw bytes and MIME content type of a bounded vault file for HTTP delivery.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when no vault is open, the file is missing, or size exceeds bounds.
    pub fn read_vault_file_bytes(
        &self,
        relative_path: &str,
    ) -> Result<(Vec<u8>, &'static str), ServerError> {
        let core = self.lock_core()?;
        Ok(core.read_vault_file_bytes(relative_path)?)
    }

    /// Deletes and rebuilds the disposable `SQLite` index from canonical `.nom` files.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when no vault is open or rebuilding fails.
    pub fn rebuild_index(&self) -> Result<IndexStatsDto, ServerError> {
        let mut core = self.lock_core()?;
        let stats = core.with_mutation_source(self.source, CoreApi::rebuild_index)?;
        Ok(IndexStatsDto::from(stats))
    }

    /// Removes one configuration option from `scope_dto` and atomically persists `config.nom`.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when validation or disk persistence fails.
    pub fn remove_config_option(
        &self,
        scope_dto: ConfigScopeDto,
        key: &str,
    ) -> Result<ConfigSnapshotDto, ServerError> {
        let scope = ConfigScope::try_from(scope_dto)?;
        let mut core = self.lock_core()?;
        let snapshot =
            core.with_mutation_source(self.source, |api| api.remove_config_option(&scope, key))?;
        Ok(ConfigSnapshotDto::from(snapshot))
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

    /// Removes a vault entry from the saved vault list without deleting files on disk.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when the vault ID is unknown or persistence fails.
    pub fn remove_vault_from_list(
        &self,
        vault_id: &str,
    ) -> Result<VaultRegistrySnapshotDto, ServerError> {
        let mut core = self.lock_core()?;
        let registry =
            core.with_mutation_source(self.source, |api| api.remove_vault_from_list(vault_id))?;
        Ok(VaultRegistrySnapshotDto::from(registry))
    }

    /// Renames a folder in place inside the open vault while updating nested `.nom` index paths.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when no vault is open, paths or folder name are invalid, a target
    /// folder or file already exists, or renaming fails.
    pub fn rename_folder(
        &self,
        old_relative_path: &str,
        new_name: &str,
    ) -> Result<RenamedFolderDto, ServerError> {
        let mut core = self.lock_core()?;
        let renamed = core.with_mutation_source(self.source, |api| {
            api.rename_folder(old_relative_path, new_name)
        })?;
        Ok(RenamedFolderDto::from(renamed))
    }

    /// Renames a registered vault directory on disk while preserving its stable vault ID.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when the vault is missing, name is invalid, or renaming fails.
    pub fn rename_vault(
        &self,
        vault_id: &str,
        new_name: &str,
    ) -> Result<VaultMutationResultDto, ServerError> {
        let mut core = self.lock_core()?;
        self.ensure_remote_vault_switch_allowed(&core)?;
        let result =
            core.with_mutation_source(self.source, |api| api.rename_vault(vault_id, new_name))?;
        Ok(VaultMutationResultDto::from(result))
    }

    /// Returns true when bearer authentication is enabled for HTTP and MCP endpoints.
    #[must_use]
    pub fn requires_auth(&self) -> bool {
        self.inner.auth_token.is_some()
    }

    /// Resolves and verifies the on-disk directory path of a registered vault.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when the vault ID or directory does not exist.
    pub fn resolve_vault_directory_path(&self, vault_id: &str) -> Result<PathBuf, ServerError> {
        let core = self.lock_core()?;
        Ok(core.resolve_vault_directory_path(vault_id)?)
    }

    /// Resolves and verifies the canonical filesystem path of an existing vault file.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when no vault is open, the path is unsafe, or the file does not exist.
    pub fn resolve_vault_file_path(&self, relative_path: &str) -> Result<PathBuf, ServerError> {
        let core = self.lock_core()?;
        Ok(core.resolve_vault_file_path(relative_path)?)
    }

    /// Saves a structured `.nom` entity AST to disk and updates the `SQLite` index.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when Layer 1, matched Layer 2 `Error`, reconciliation, or disk persistence fails.
    pub fn save_entity(&self, file_dto: NomFileDto) -> Result<EntityDetailDto, ServerError> {
        let file = file_dto.try_into_core()?;
        let mut core = self.lock_core()?;
        let detail = core.with_mutation_source(self.source, |api| api.save_entity(&file))?;
        Ok(EntityDetailDto::from(detail))
    }

    /// Parses and atomically persists raw `config.nom` text.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when syntax, bounds, or persistence fails.
    pub fn save_raw_config_nom(&self, raw_source: &str) -> Result<ConfigSnapshotDto, ServerError> {
        let mut core = self.lock_core()?;
        let snapshot =
            core.with_mutation_source(self.source, |api| api.save_raw_config_nom(raw_source))?;
        Ok(ConfigSnapshotDto::from(snapshot))
    }

    /// Parses and saves raw `.nom` text directly while preserving entity identity.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] on Layer 1 syntax errors, mismatched IDs, or disk persistence failures.
    pub fn save_raw_nom(
        &self,
        entity_id: &str,
        raw_source: &str,
    ) -> Result<EntityDetailDto, ServerError> {
        let mut core = self.lock_core()?;
        let detail =
            core.with_mutation_source(self.source, |api| api.save_raw_nom(entity_id, raw_source))?;
        Ok(EntityDetailDto::from(detail))
    }

    /// Saves raw `.nom` text to an existing vault `.nom` file even when syntax or validation fails.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when no vault is open, the path is invalid or missing, or disk persistence fails.
    pub fn save_raw_nom_file(
        &self,
        relative_path: &str,
        raw_source: &str,
    ) -> Result<RawNomSaveResultDto, ServerError> {
        let mut core = self.lock_core()?;
        let result = core.with_mutation_source(self.source, |api| {
            api.save_raw_nom_file(relative_path, raw_source)
        })?;
        Ok(RawNomSaveResultDto::from(result))
    }

    /// Saves an unmodified plain-text non-`.nom` vault file atomically.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when no vault is open, path targets `.nom`, or disk persistence fails.
    pub fn save_raw_text_file(
        &self,
        relative_path: &str,
        content: &str,
    ) -> Result<RawTextFileDetailDto, ServerError> {
        let mut core = self.lock_core()?;
        let saved = core.with_mutation_source(self.source, |api| {
            api.save_raw_text_file(relative_path, content)
        })?;
        Ok(RawTextFileDetailDto::from(saved))
    }

    /// Enables or disables external plugin activation globally and returns the refreshed plugin list.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when state locking or `config.nom` persistence fails.
    pub fn set_allow_external_plugins(
        &self,
        allowed: bool,
    ) -> Result<Vec<PluginDescriptorDto>, ServerError> {
        let mut core = self.lock_core()?;
        let descriptors =
            core.with_mutation_source(self.source, |api| api.set_allow_external_plugins(allowed))?;
        Ok(descriptors
            .into_iter()
            .map(PluginDescriptorDto::from)
            .collect())
    }

    /// Sets one typed configuration option inside `scope_dto` and atomically persists `config.nom`.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when scope, key, value bounds, or disk persistence fail.
    pub fn set_config_option(
        &self,
        scope_dto: ConfigScopeDto,
        key: &str,
        value: &JsonValue,
    ) -> Result<ConfigSnapshotDto, ServerError> {
        let scope = ConfigScope::try_from(scope_dto)?;
        let typed_value = json_to_config_value(value)?;
        let mut core = self.lock_core()?;
        let snapshot = core.with_mutation_source(self.source, |api| {
            api.set_config_option(scope, key, typed_value)
        })?;
        Ok(ConfigSnapshotDto::from(snapshot))
    }

    /// Persists a local file handling override (`"external"`, `"none"`, `"plugin:<id>"`, or `"auto"`).
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when validation, persistence, or state locking fails.
    pub fn set_file_handler(
        &self,
        extension: &str,
        handler: &str,
    ) -> Result<Vec<FileHandlerPreferenceDto>, ServerError> {
        let mut core = self.lock_core()?;
        let entries =
            core.with_mutation_source(self.source, |api| api.set_file_handler(extension, handler))?;
        Ok(entries
            .into_iter()
            .map(FileHandlerPreferenceDto::from)
            .collect())
    }

    /// Toggles global WASM execution across all plugins and returns the refreshed plugin list.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when state locking or `config.nom` persistence fails.
    pub fn set_global_wasm_enabled(
        &self,
        enabled: bool,
    ) -> Result<Vec<PluginDescriptorDto>, ServerError> {
        let mut core = self.lock_core()?;
        let descriptors =
            core.with_mutation_source(self.source, |api| api.set_global_wasm_enabled(enabled))?;
        Ok(descriptors
            .into_iter()
            .map(PluginDescriptorDto::from)
            .collect())
    }

    /// Records the active bound TCP listener address for `/api/server/status` reporting.
    pub fn set_listen_address(&self, address: Option<SocketAddr>) {
        if let Ok(mut guard) = self.inner.listen_address.lock() {
            *guard = address;
        }
    }

    /// Enables or disables a registered plugin and persists the choice to `config.nom`.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when the plugin is missing, required, or persistence fails.
    pub fn set_plugin_enabled(
        &self,
        plugin_id: &str,
        enabled: bool,
    ) -> Result<PluginDescriptorDto, ServerError> {
        let mut core = self.lock_core()?;
        let descriptor = core.with_mutation_source(self.source, |api| {
            api.set_plugin_enabled(plugin_id, enabled)
        })?;
        Ok(PluginDescriptorDto::from(descriptor))
    }

    /// Grants or revokes hash-pinned desktop host permissions (`system_fs:*`, `os:launch`) for a plugin.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when the plugin is missing, a permission token is invalid or undeclared,
    /// or state locking/persistence fails.
    pub fn set_plugin_host_permissions(
        &self,
        plugin_id: &str,
        permission_names: &[String],
    ) -> Result<PluginDescriptorDto, ServerError> {
        let mut parsed = Vec::with_capacity(permission_names.len());
        for raw in permission_names {
            let Some(permission) = stratomicon_core::PluginPermission::from_str_name(raw.trim())
            else {
                return Err(ServerError::Core(CoreError::Plugin(
                    stratomicon_core::PluginError::PermissionDenied {
                        permission: "unknown",
                    },
                )));
            };
            parsed.push(permission);
        }
        let mut core = self.lock_core()?;
        let descriptor = core.with_mutation_source(self.source, |api| {
            api.set_plugin_host_permissions(plugin_id, &parsed)
        })?;
        Ok(PluginDescriptorDto::from(descriptor))
    }

    /// Grants or revokes explicit WASM execution approval for an external plugin.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when the plugin identifier does not exist or state locking fails.
    pub fn set_plugin_wasm_approval(
        &self,
        plugin_id: &str,
        approved: bool,
    ) -> Result<PluginDescriptorDto, ServerError> {
        let mut core = self.lock_core()?;
        let descriptor = core.with_mutation_source(self.source, |api| {
            api.set_plugin_wasm_approval(plugin_id, approved)
        })?;
        Ok(PluginDescriptorDto::from(descriptor))
    }

    /// Validates and updates the configured vault path without opening files on disk.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when remote switching is locked, path is invalid, or lock is poisoned.
    pub fn set_vault_path(&self, raw_path: &str) -> Result<RuntimeStatusDto, ServerError> {
        let mut core = self.lock_core()?;
        self.ensure_remote_vault_switch_allowed(&core)?;
        let status = core.with_mutation_source(self.source, |api| api.set_vault_path(raw_path))?;
        Ok(RuntimeStatusDto::from(status))
    }

    /// Validates raw `.nom` text against grammar, bounds, and vault document-ID uniqueness without disk writes.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when no vault is open, `relative_path` is invalid, or state locking fails.
    pub fn validate_raw_nom(
        &self,
        relative_path: Option<&str>,
        raw_source: &str,
    ) -> Result<RawNomValidationDto, ServerError> {
        let core = self.lock_core()?;
        let diagnostic = core.validate_raw_nom(relative_path, raw_source)?;
        Ok(RawNomValidationDto::from(diagnostic))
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
        constant_time_eq(expected.as_bytes(), provided.as_bytes())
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
        self.inner
            .core
            .lock()
            .map_err(|_| ServerError::StateUnavailable)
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
