// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Tauri IPC state management, serializable responses, and sanitized boundary errors.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};

use serde_json::Value as JsonValue;
use stratomicon_core::{
    ConfigScope, ConfigValue, CoreApi, CoreError, CorePluginLoadReport, CorePluginWhitelist,
    EntityFilter, EventCallback, EventSubscriptionId, LogLevel, LogSubsystem, MutationSource,
    PluginError, PluginPermission, ResolvedSyncRules, RuntimeMode, DEFAULT_SERVER_BIND_ADDRESS,
};

use crate::dto::{
    config_section_to_json, config_value_to_json, json_to_config_value, ActiveSchemaDto,
    ConfigScopeDto, ConfigSnapshotDto, CreateEntityRequestDto, DeletedFolderDto, EntityDetailDto,
    EntityFilterDto, EntitySummaryDto, FileHandlerPreferenceDto, IndexStatsDto,
    LogRecordResponseDto, LogSnapshotDto, MovedVaultFileDto, NomFileDto, OpenedVaultFileDto,
    PluginDescriptorDto, RawNomSaveResultDto, RawNomValidationDto, RawTextFileDetailDto,
    RenamedFolderDto, RuntimeStatusDto, SystemFsCapabilitiesDto, VaultBinaryFileDto,
    VaultFileEntryDto, VaultMutationResultDto, VaultRegistrySnapshotDto, VaultSnapshotDto,
};
use crate::server_manager::{build_server_status, EmbeddedServerManager, EmbeddedServerStatusDto};
use crate::system_fs::{self, SystemFsRuntime};

pub use crate::error::IpcError;

/// Thread-safe application state delegating all core operations to [`CoreApi`].
pub struct AppState {
    core: Arc<Mutex<CoreApi>>,
    server: Mutex<EmbeddedServerManager>,
    system_fs: Arc<SystemFsRuntime>,
}

impl AppState {
    /// Creates a new managed application state backed by `stratomicon-core`'s [`CoreApi`].
    #[must_use]
    pub fn new(mode: RuntimeMode) -> Self {
        Self {
            core: Arc::new(Mutex::new(CoreApi::new(mode))),
            server: Mutex::new(EmbeddedServerManager::new()),
            system_fs: Arc::new(SystemFsRuntime::new()),
        }
    }

    /// Clears buffered diagnostic logs and deletes local log files for the active stream.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when state locking or reinitialization fails.
    pub fn clear_logs(&self) -> Result<LogSnapshotDto, IpcError> {
        let mut core = self.lock_core()?;
        let snapshot = core.with_mutation_source(MutationSource::Ui, CoreApi::clear_logs)?;
        Ok(LogSnapshotDto::from(snapshot))
    }

    /// Cleanly unloads the active vault and all vault-scoped subsystems.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError::StateUnavailable`] when the internal state lock is poisoned.
    pub fn close_vault(&self) -> Result<RuntimeStatusResponse, IpcError> {
        let mut core = self.lock_core()?;
        let inactive_candidates: Vec<String> = core
            .list_plugins()
            .into_iter()
            .map(|descriptor| descriptor.id)
            .collect();
        let status = core.with_mutation_source(MutationSource::Ui, |api| {
            let _ = api.close_vault();
            api.get_runtime_status()
        });
        drop(core);
        for plugin_id in inactive_candidates {
            self.system_fs.unwatch_all_for_plugin(&plugin_id);
        }
        Ok(RuntimeStatusResponse::from(status))
    }

    /// Attaches an explicit on-disk `config.nom` path, loading existing options or writing defaults.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when locking, path validation, parsing, or disk persistence fails.
    pub fn configure_config_path(&self, path: &Path) -> Result<ConfigSnapshotDto, IpcError> {
        let mut core = self.lock_core()?;
        let snapshot = core.configure_config_path(path)?;
        Ok(ConfigSnapshotDto::from(snapshot))
    }

    /// Loads bundled Core plugins from `directory` into the managed core plugin registry.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when locking fails or manifest loading fails.
    pub fn configure_core_plugins_dir(&self, directory: &Path) -> Result<usize, IpcError> {
        self.configure_core_plugins_dir_excluding(directory, &[])
    }

    /// Loads bundled Core plugins from `directory`, skipping any plugin ID in `excluded_ids`.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when locking fails or manifest loading fails.
    pub fn configure_core_plugins_dir_excluding(
        &self,
        directory: &Path,
        excluded_ids: &[&str],
    ) -> Result<usize, IpcError> {
        let mut core = self.lock_core()?;
        Ok(core.configure_core_plugins_dir_excluding(directory, excluded_ids)?)
    }

    /// Loads bundled Core plugins from `directory` verifying every candidate against `whitelist`.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when locking or manifest/archive validation fails.
    pub fn configure_core_plugins_dir_verified(
        &self,
        directory: &Path,
        whitelist: &CorePluginWhitelist,
        excluded_ids: &[&str],
    ) -> Result<CorePluginLoadReport, IpcError> {
        let mut core = self.lock_core()?;
        Ok(core.configure_core_plugins_dir_verified(directory, whitelist, excluded_ids)?)
    }

    /// Copies a `.nom` or non-`.nom` vault file to a new relative path inside the active vault.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when no vault is open, paths are unsafe, targets collide, or I/O fails.
    pub fn copy_vault_file(
        &self,
        source_relative_path: &str,
        target_relative_path: &str,
    ) -> Result<VaultFileEntryDto, IpcError> {
        let mut core = self.lock_core()?;
        let copied = core.with_mutation_source(MutationSource::Ui, |api| {
            api.copy_vault_file(source_relative_path, target_relative_path)
        })?;
        Ok(VaultFileEntryDto::from(copied))
    }

    /// Creates a new `.nom` entity in the open vault and returns its resolved detail view.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when no vault is open, the request fails Layer 1 or matched Layer 2
    /// `Error` validation, or persistence fails.
    pub fn create_entity(
        &self,
        request_dto: CreateEntityRequestDto,
    ) -> Result<EntityDetailDto, IpcError> {
        let request = request_dto.try_into_core()?;
        let mut core = self.lock_core()?;
        let detail =
            core.with_mutation_source(MutationSource::Ui, |api| api.create_entity(&request))?;
        Ok(EntityDetailDto::from(detail))
    }

    /// Creates a new folder inside the open vault and returns the refreshed folder list.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when no vault is open, the folder path is unsafe, or creation fails.
    pub fn create_folder(&self, relative_path: &str) -> Result<Vec<String>, IpcError> {
        let mut core = self.lock_core()?;
        Ok(core.with_mutation_source(MutationSource::Ui, |api| api.create_folder(relative_path))?)
    }

    /// Creates a new local vault directory under `parent_path`, opens it, and registers it.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when validation, creation, or indexing fails.
    pub fn create_vault(
        &self,
        parent_path: &str,
        vault_name: &str,
        seed_if_empty: bool,
    ) -> Result<VaultMutationResultDto, IpcError> {
        let mut core = self.lock_core()?;
        let result = core.with_mutation_source(MutationSource::Ui, |api| {
            api.create_vault(parent_path, vault_name, seed_if_empty)
        })?;
        Ok(VaultMutationResultDto::from(result))
    }

    /// Deletes a `.nom` entity from disk and returns refreshed index statistics.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when no vault is open, the entity is missing, or deletion fails.
    pub fn delete_entity(&self, entity_id: &str) -> Result<IndexStatsDto, IpcError> {
        let mut core = self.lock_core()?;
        let stats =
            core.with_mutation_source(MutationSource::Ui, |api| api.delete_entity(entity_id))?;
        Ok(IndexStatsDto::from(stats))
    }

    /// Deletes a folder inside the active vault (`recursive = false` requires empty).
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when no vault is open, the folder is invalid/non-empty, or deletion fails.
    pub fn delete_folder(
        &self,
        relative_path: &str,
        recursive: bool,
    ) -> Result<DeletedFolderDto, IpcError> {
        let mut core = self.lock_core()?;
        let deleted = core.with_mutation_source(MutationSource::Ui, |api| {
            api.delete_folder(relative_path, recursive)
        })?;
        Ok(DeletedFolderDto::from(deleted))
    }

    /// Permanently deletes a `.nom` or non-`.nom` vault file inside the active vault.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when no vault is open, the file is missing or unsafe, or deletion fails.
    pub fn delete_vault_file(&self, relative_path: &str) -> Result<IndexStatsDto, IpcError> {
        let mut core = self.lock_core()?;
        let stats = core.with_mutation_source(MutationSource::Ui, |api| {
            api.delete_vault_file(relative_path)
        })?;
        Ok(IndexStatsDto::from(stats))
    }

    /// Returns the read-only active `STRAT-RULESET 0.5.0` schema across all active plugin rulesets.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError::StateUnavailable`] if the internal state lock is poisoned.
    pub fn get_active_schema(&self) -> Result<ActiveSchemaDto, IpcError> {
        let core = self.lock_core()?;
        Ok(ActiveSchemaDto::from(core.ruleset_registry()))
    }

    /// Returns the complete active `config.nom` snapshot across module and plugin scopes.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError::StateUnavailable`] if the internal state lock is poisoned.
    pub fn get_config(&self) -> Result<ConfigSnapshotDto, IpcError> {
        let core = self.lock_core()?;
        Ok(ConfigSnapshotDto::from(core.get_config()))
    }

    /// Loads one `.nom` entity together with live backlinks, outgoing links, and Layer 2 validation.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when no vault is open or the entity cannot be loaded.
    pub fn get_entity(&self, entity_id: &str) -> Result<EntityDetailDto, IpcError> {
        let core = self.lock_core()?;
        let detail = core.get_entity(entity_id)?;
        Ok(EntityDetailDto::from(detail))
    }

    /// Returns the complete diagnostic log snapshot for host UI consumers.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError::StateUnavailable`] if the internal state lock is poisoned.
    pub fn get_logs(&self) -> Result<LogSnapshotDto, IpcError> {
        let core = self.lock_core()?;
        Ok(LogSnapshotDto::from(core.get_log_snapshot()))
    }

    /// Returns a snapshot of core runtime metadata, health, and active vault configuration.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError::StateUnavailable`] if the internal state lock is poisoned.
    pub fn get_runtime_status(&self) -> Result<RuntimeStatusResponse, IpcError> {
        let core = self.lock_core()?;
        Ok(RuntimeStatusResponse::from(core.get_runtime_status()))
    }

    /// Returns the current embedded desktop server status (or mobile unavailability on Android).
    ///
    /// # Errors
    ///
    /// Returns [`IpcError::StateUnavailable`] if internal locks are poisoned.
    pub fn get_server_status(&self) -> Result<EmbeddedServerStatusDto, IpcError> {
        let config_doc = {
            let core = self.lock_core()?;
            core.get_config().document
        };
        let listen_address = self.lock_server()?.listen_address();
        Ok(build_server_status(
            &config_doc,
            listen_address,
            EmbeddedServerManager::is_desktop_supported(),
        ))
    }

    /// Resolves effective declarative sync rules for a relative vault file path.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when the path is invalid or state locking fails.
    pub fn get_sync_rules_for(&self, relative_path: &str) -> Result<ResolvedSyncRules, IpcError> {
        let core = self.lock_core()?;
        Ok(core.get_sync_rules_for(relative_path)?)
    }

    /// Executes a declared WASM plugin command under trust policy and sandbox limits.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when the plugin, command, policy, or sandbox rejects execution.
    pub fn invoke_plugin_command(
        &self,
        plugin_id: &str,
        command: &str,
        payload: &JsonValue,
    ) -> Result<JsonValue, IpcError> {
        let mut core = self.lock_core()?;
        Ok(core.with_mutation_source(MutationSource::Ui, |api| {
            api.invoke_plugin_command(plugin_id, command, payload)
        })?)
    }

    /// Lists or searches indexed `.nom` entities matching `filter_dto`.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when no vault is open or filtering fails.
    pub fn list_entities(
        &self,
        filter_dto: EntityFilterDto,
    ) -> Result<Vec<EntitySummaryDto>, IpcError> {
        let filter = EntityFilter::from(filter_dto);
        let core = self.lock_core()?;
        let summaries = core.list_entities(&filter)?;
        Ok(summaries.into_iter().map(EntitySummaryDto::from).collect())
    }

    /// Lists local file handling preferences for all known non-`.nom` extensions.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError::StateUnavailable`] if the internal state lock is poisoned.
    pub fn list_file_handlers(&self) -> Result<Vec<FileHandlerPreferenceDto>, IpcError> {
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
    /// Returns [`IpcError`] when no vault is open or folder listing fails.
    pub fn list_folders(&self) -> Result<Vec<String>, IpcError> {
        let core = self.lock_core()?;
        Ok(core.list_folders()?)
    }

    /// Lists all loaded plugins with origin, risk classification, and approval status.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError::StateUnavailable`] if the internal state lock is poisoned.
    pub fn list_plugins(&self) -> Result<Vec<PluginDescriptorDto>, IpcError> {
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
    /// Returns [`IpcError`] when no vault is open or file discovery fails.
    pub fn list_vault_files(&self) -> Result<Vec<VaultFileEntryDto>, IpcError> {
        let core = self.lock_core()?;
        Ok(core
            .list_vault_files()?
            .into_iter()
            .map(VaultFileEntryDto::from)
            .collect())
    }

    /// Lists all registered vaults and the current active selection.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError::StateUnavailable`] if the internal state lock is poisoned.
    pub fn list_vaults(&self) -> Result<VaultRegistrySnapshotDto, IpcError> {
        let core = self.lock_core()?;
        Ok(VaultRegistrySnapshotDto::from(core.list_vaults()))
    }

    /// Reads one typed configuration option directly without cloning the full configuration snapshot.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when state locking fails or `scope`/`key` fails validation.
    pub fn get_config_option(
        &self,
        scope: &ConfigScope,
        key: &str,
    ) -> Result<Option<ConfigValue>, IpcError> {
        let core = self.lock_core()?;
        Ok(core.get_config_option(scope, key)?)
    }

    /// Records a structured host, transport, or UI diagnostic event under a canonical subsystem.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when level/subsystem parsing or state locking fails.
    pub fn log_event(
        &self,
        level_raw: &str,
        subsystem_raw: &str,
        event: &str,
        fields: &BTreeMap<String, String>,
        message: Option<&str>,
    ) -> Result<LogRecordResponseDto, IpcError> {
        let level = LogLevel::from_str_name(level_raw).ok_or(CoreError::InvalidLogLevel)?;
        let subsystem =
            LogSubsystem::from_str_name(subsystem_raw).ok_or(CoreError::InvalidLogSubsystem)?;
        let mut core = self.lock_core()?;
        let recorded = core.log_event(level, subsystem, event, fields, message);
        Ok(LogRecordResponseDto { recorded })
    }

    /// Starts the embedded desktop server automatically if `server.auto_start` is true in `config.nom`.
    ///
    /// Always returns `Ok(None)` on Android mobile.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] if starting the configured desktop server fails.
    pub fn maybe_auto_start_server(&self) -> Result<Option<EmbeddedServerStatusDto>, IpcError> {
        if !EmbeddedServerManager::is_desktop_supported() {
            return Ok(None);
        }
        let server_scope = ConfigScope::Module("server".to_owned());
        let should_auto_start = matches!(
            self.get_config_option(&server_scope, "auto_start")?,
            Some(ConfigValue::Bool(true))
        );
        if should_auto_start {
            Ok(Some(self.start_server()?))
        } else {
            Ok(None)
        }
    }

    /// Moves or renames a `.nom` file on disk while preserving its stable Base62 entity ID.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when no vault is open, the path is unsafe, or moving fails.
    pub fn move_entity(
        &self,
        entity_id: &str,
        new_relative_path: &str,
    ) -> Result<EntityDetailDto, IpcError> {
        let mut core = self.lock_core()?;
        let detail = core.with_mutation_source(MutationSource::Ui, |api| {
            api.move_entity(entity_id, new_relative_path)
        })?;
        Ok(EntityDetailDto::from(detail))
    }

    /// Moves a folder inside the active vault to `new_relative_path`, updating nested `.nom` index paths.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when no vault is open, paths are unsafe, moving into self, or moving fails.
    pub fn move_folder(
        &self,
        old_relative_path: &str,
        new_relative_path: &str,
    ) -> Result<RenamedFolderDto, IpcError> {
        let mut core = self.lock_core()?;
        let moved = core.with_mutation_source(MutationSource::Ui, |api| {
            api.move_folder(old_relative_path, new_relative_path)
        })?;
        Ok(RenamedFolderDto::from(moved))
    }

    /// Moves a registered vault directory into `new_parent_path` preserving its stable vault ID.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when the vault is missing, destination is invalid, or moving fails.
    pub fn move_vault(
        &self,
        vault_id: &str,
        new_parent_path: &str,
    ) -> Result<VaultMutationResultDto, IpcError> {
        let mut core = self.lock_core()?;
        let result = core.with_mutation_source(MutationSource::Ui, |api| {
            api.move_vault(vault_id, new_parent_path)
        })?;
        Ok(VaultMutationResultDto::from(result))
    }

    /// Moves or renames any file (`.nom` or non-`.nom`) inside the active vault.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when no vault is open, paths are unsafe, targets collide, or I/O fails.
    pub fn move_vault_file(
        &self,
        old_relative_path: &str,
        new_relative_path: &str,
    ) -> Result<MovedVaultFileDto, IpcError> {
        let mut core = self.lock_core()?;
        let moved = core.with_mutation_source(MutationSource::Ui, |api| {
            api.move_vault_file(old_relative_path, new_relative_path)
        })?;
        Ok(MovedVaultFileDto::from(moved))
    }

    /// Opens an existing local directory as a vault without creating missing folders or seeding.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when the directory is missing, invalid, or indexing fails.
    pub fn open_existing_vault(&self, raw_path: &str) -> Result<VaultSnapshotDto, IpcError> {
        let mut core = self.lock_core()?;
        let snapshot =
            core.with_mutation_source(MutationSource::Ui, |api| api.open_existing_vault(raw_path))?;
        Ok(VaultSnapshotDto::from(snapshot))
    }

    /// Opens a local vault directory, optionally seeding starter `.nom` files when empty.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when the path is invalid or vault indexing fails.
    pub fn open_vault(
        &self,
        raw_path: &str,
        seed_if_empty: bool,
    ) -> Result<VaultSnapshotDto, IpcError> {
        let mut core = self.lock_core()?;
        let snapshot = core.with_mutation_source(MutationSource::Ui, |api| {
            api.open_vault(raw_path, seed_if_empty)
        })?;
        Ok(VaultSnapshotDto::from(snapshot))
    }

    /// Classifies and opens any vault file (`.nom`, plugin-handled, raw UTF-8 text, or binary fallback).
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when no vault is open, the path is unsafe or missing, or reading fails.
    pub fn open_vault_file(
        &self,
        relative_path: &str,
        mime_type: Option<&str>,
    ) -> Result<OpenedVaultFileDto, IpcError> {
        let core = self.lock_core()?;
        let opened = core.open_vault_file(relative_path, mime_type)?;
        Ok(OpenedVaultFileDto::from(opened))
    }

    /// Clears diagnostic logs on behalf of a verified Core plugin holding `log:manage`.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when the plugin is missing, non-Core, lacks `log:manage`, or I/O fails.
    pub fn plugin_clear_logs(&self, plugin_id: &str) -> Result<LogSnapshotDto, IpcError> {
        let mut core = self.lock_core()?;
        let snapshot =
            core.with_mutation_source(MutationSource::Ui, |api| api.plugin_clear_logs(plugin_id))?;
        Ok(LogSnapshotDto::from(snapshot))
    }

    /// Copies any vault file on behalf of an active plugin holding `file:write`.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when the plugin lacks `file:write` or copying fails.
    pub fn plugin_copy_vault_file(
        &self,
        plugin_id: &str,
        source_relative_path: &str,
        target_relative_path: &str,
    ) -> Result<VaultFileEntryDto, IpcError> {
        let mut core = self.lock_core()?;
        let copied = core.with_mutation_source(MutationSource::Ui, |api| {
            api.plugin_copy_vault_file(plugin_id, source_relative_path, target_relative_path)
        })?;
        Ok(VaultFileEntryDto::from(copied))
    }

    /// Deletes a vault folder on behalf of an active plugin holding `file:write`.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when the plugin lacks `file:write` or deletion fails.
    pub fn plugin_delete_folder(
        &self,
        plugin_id: &str,
        relative_path: &str,
        recursive: bool,
    ) -> Result<DeletedFolderDto, IpcError> {
        let mut core = self.lock_core()?;
        let deleted = core.with_mutation_source(MutationSource::Ui, |api| {
            api.plugin_delete_folder(plugin_id, relative_path, recursive)
        })?;
        Ok(DeletedFolderDto::from(deleted))
    }

    /// Permanently deletes any vault file on behalf of an active plugin holding `file:write`.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when the plugin lacks `file:write` or deletion fails.
    pub fn plugin_delete_vault_file(
        &self,
        plugin_id: &str,
        relative_path: &str,
    ) -> Result<IndexStatsDto, IpcError> {
        let mut core = self.lock_core()?;
        let stats = core.with_mutation_source(MutationSource::Ui, |api| {
            api.plugin_delete_vault_file(plugin_id, relative_path)
        })?;
        Ok(IndexStatsDto::from(stats))
    }

    /// Reads a config option or section on behalf of `plugin_id` (`config:read`).
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when the plugin lacks permission or scope/key validation fails.
    pub fn plugin_get_config(
        &self,
        plugin_id: &str,
        scope_dto: ConfigScopeDto,
        key: Option<&str>,
    ) -> Result<JsonValue, IpcError> {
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
    /// Returns [`IpcError`] when the plugin is missing, non-Core, or lacks `log:read`.
    pub fn plugin_get_logs(&self, plugin_id: &str) -> Result<LogSnapshotDto, IpcError> {
        let core = self.lock_core()?;
        Ok(LogSnapshotDto::from(core.plugin_get_logs(plugin_id)?))
    }

    /// Resolves effective declarative sync rules on behalf of `plugin_id` (`sync:rules`).
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when the plugin lacks `sync:rules` or `relative_path` is invalid.
    pub fn plugin_get_sync_rules_for(
        &self,
        plugin_id: &str,
        relative_path: &str,
    ) -> Result<ResolvedSyncRules, IpcError> {
        let core = self.lock_core()?;
        Ok(core.plugin_get_sync_rules_for(plugin_id, relative_path)?)
    }

    /// Emits a structured diagnostic log entry attributed strictly to registered `plugin_id`.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when the level is invalid, `plugin_id` is unregistered, or locking fails.
    pub fn plugin_log_event(
        &self,
        plugin_id: &str,
        level_raw: &str,
        event: &str,
        fields: &BTreeMap<String, String>,
        message: Option<&str>,
    ) -> Result<LogRecordResponseDto, IpcError> {
        let level = LogLevel::from_str_name(level_raw).ok_or(CoreError::InvalidLogLevel)?;
        let mut core = self.lock_core()?;
        let recorded = core.plugin_log_event(plugin_id, level, event, fields, message)?;
        Ok(LogRecordResponseDto { recorded })
    }

    /// Moves a folder inside the active vault on behalf of an active plugin holding `file:write`.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when the plugin lacks `file:write` or moving fails.
    pub fn plugin_move_folder(
        &self,
        plugin_id: &str,
        old_relative_path: &str,
        new_relative_path: &str,
    ) -> Result<RenamedFolderDto, IpcError> {
        let mut core = self.lock_core()?;
        let moved = core.with_mutation_source(MutationSource::Ui, |api| {
            api.plugin_move_folder(plugin_id, old_relative_path, new_relative_path)
        })?;
        Ok(RenamedFolderDto::from(moved))
    }

    /// Moves or renames any vault file on behalf of an active plugin holding `file:write`.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when the plugin lacks `file:write` or the move operation fails.
    pub fn plugin_move_vault_file(
        &self,
        plugin_id: &str,
        old_relative_path: &str,
        new_relative_path: &str,
    ) -> Result<MovedVaultFileDto, IpcError> {
        let mut core = self.lock_core()?;
        let moved = core.with_mutation_source(MutationSource::Ui, |api| {
            api.plugin_move_vault_file(plugin_id, old_relative_path, new_relative_path)
        })?;
        Ok(MovedVaultFileDto::from(moved))
    }

    /// Reads a bounded vault file as base64 on behalf of `plugin_id` (`file:read`).
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when the plugin lacks `file:read` or reading fails.
    pub fn plugin_read_vault_file_base64(
        &self,
        plugin_id: &str,
        relative_path: &str,
    ) -> Result<VaultBinaryFileDto, IpcError> {
        let core = self.lock_core()?;
        Ok(VaultBinaryFileDto::from(
            core.plugin_read_vault_file_base64(plugin_id, relative_path)?,
        ))
    }

    /// Removes one config option inside `plugin_id`'s writable config scope (`config:write`).
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when permission, scope isolation, or persistence fails.
    pub fn plugin_remove_config_option(
        &self,
        plugin_id: &str,
        scope_dto: Option<ConfigScopeDto>,
        key: &str,
    ) -> Result<JsonValue, IpcError> {
        let scope = match scope_dto {
            Some(explicit) => ConfigScope::try_from(explicit)?,
            None => ConfigScope::plugin(plugin_id)?,
        };
        let mut core = self.lock_core()?;
        let section = core.with_mutation_source(MutationSource::Ui, |api| {
            api.plugin_remove_config_option(plugin_id, &scope, key)
        })?;
        Ok(config_section_to_json(&section))
    }

    /// Renames a folder inside the active vault on behalf of an active plugin holding `file:write`.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when the plugin lacks `file:write` or renaming fails.
    pub fn plugin_rename_folder(
        &self,
        plugin_id: &str,
        old_relative_path: &str,
        new_name: &str,
    ) -> Result<RenamedFolderDto, IpcError> {
        let mut core = self.lock_core()?;
        let renamed = core.with_mutation_source(MutationSource::Ui, |api| {
            api.plugin_rename_folder(plugin_id, old_relative_path, new_name)
        })?;
        Ok(RenamedFolderDto::from(renamed))
    }

    /// Writes a non-`.nom` UTF-8 plain-text file on behalf of `plugin_id` (`file:write`).
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when the plugin lacks `file:write` or saving fails.
    pub fn plugin_save_raw_text_file(
        &self,
        plugin_id: &str,
        relative_path: &str,
        content: &str,
    ) -> Result<RawTextFileDetailDto, IpcError> {
        let mut core = self.lock_core()?;
        let saved = core.with_mutation_source(MutationSource::Ui, |api| {
            api.plugin_save_raw_text_file(plugin_id, relative_path, content)
        })?;
        Ok(RawTextFileDetailDto::from(saved))
    }

    /// Sets one config option inside `plugin_id`'s own plugin scope (`config:write`).
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when permission, scope isolation, value bounds, or persistence fails.
    pub fn plugin_set_config_option(
        &self,
        plugin_id: &str,
        scope_dto: Option<ConfigScopeDto>,
        key: &str,
        value: &JsonValue,
    ) -> Result<JsonValue, IpcError> {
        let scope = match scope_dto {
            Some(explicit) => ConfigScope::try_from(explicit)?,
            None => ConfigScope::plugin(plugin_id)?,
        };
        let typed_value = json_to_config_value(value)?;
        let mut core = self.lock_core()?;
        let section = core.with_mutation_source(MutationSource::Ui, |api| {
            api.plugin_set_config_option(plugin_id, &scope, key, typed_value)
        })?;
        Ok(config_section_to_json(&section))
    }

    /// Cancels an active desktop System-FS job on behalf of an active plugin holding `system_fs:read`.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when host permission approval is missing or the job ID is invalid.
    pub fn plugin_system_fs_cancel_job(
        &self,
        plugin_id: &str,
        job_id: &str,
    ) -> Result<bool, IpcError> {
        self.require_plugin_host_permission(plugin_id, PluginPermission::SystemFsRead)?;
        self.system_fs.cancel_job(job_id)
    }

    /// Returns desktop System-FS capability flags for `plugin_id` without throwing on unapproved permissions.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError::StateUnavailable`] if the internal core state lock is poisoned.
    pub fn plugin_system_fs_capabilities(
        &self,
        plugin_id: &str,
    ) -> Result<SystemFsCapabilitiesDto, IpcError> {
        let core = self.lock_core()?;
        let approved: std::collections::BTreeSet<PluginPermission> = core
            .approved_host_permissions_for_active(plugin_id)
            .unwrap_or_default()
            .into_iter()
            .collect();
        Ok(system_fs::get_capabilities(&approved))
    }

    /// Stops a desktop OS directory watcher owned by `plugin_id` (`system_fs:read`).
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when host permission approval is missing or `watch_id` is invalid.
    pub fn plugin_system_fs_unwatch_directory(
        &self,
        plugin_id: &str,
        watch_id: &str,
    ) -> Result<bool, IpcError> {
        self.require_plugin_host_permission(plugin_id, PluginPermission::SystemFsRead)?;
        self.system_fs.unwatch_directory(plugin_id, watch_id)
    }

    /// Starts a non-recursive desktop OS directory watcher owned by `plugin_id` (`system_fs:read`).
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when host permission approval is missing or watching fails.
    pub fn plugin_system_fs_watch_directory(
        &self,
        plugin_id: &str,
        raw_path: &str,
    ) -> Result<String, IpcError> {
        self.require_plugin_host_permission(plugin_id, PluginPermission::SystemFsRead)?;
        self.system_fs
            .watch_directory(plugin_id, raw_path, Arc::clone(&self.core))
    }

    /// Verifies that `plugin_id` is active and holds an explicit hash-pinned approval for `permission`.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when the plugin is inactive, undeclared, or unapproved.
    pub fn require_plugin_host_permission(
        &self,
        plugin_id: &str,
        permission: PluginPermission,
    ) -> Result<(), IpcError> {
        let core = self.lock_core()?;
        core.require_plugin_host_permission(plugin_id, permission)?;
        Ok(())
    }

    /// Returns a cloned handle to the off-lock desktop System-FS job and watcher runtime.
    #[must_use]
    pub fn system_fs_runtime(&self) -> Arc<SystemFsRuntime> {
        Arc::clone(&self.system_fs)
    }

    /// Returns the persisted active vault path when registered and still present on disk.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError::StateUnavailable`] if the internal state lock is poisoned.
    pub fn preferred_startup_vault_path(&self) -> Result<Option<String>, IpcError> {
        let core = self.lock_core()?;
        Ok(core.preferred_startup_vault_path())
    }

    /// Reads a validated plugin asset strictly contained within the plugin's root directory.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when the asset is missing, invalid, or exceeds size limits.
    pub fn read_plugin_asset(
        &self,
        plugin_id: &str,
        asset_path: &str,
    ) -> Result<(Vec<u8>, &'static str), IpcError> {
        let core = self.lock_core()?;
        Ok(core.read_plugin_asset(plugin_id, asset_path)?)
    }

    /// Reads a bounded vault file encoded as base64 for plugin previews.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when no vault is open, the file is missing, or size exceeds bounds.
    pub fn read_vault_file_base64(
        &self,
        relative_path: &str,
    ) -> Result<VaultBinaryFileDto, IpcError> {
        let core = self.lock_core()?;
        let file = core.read_vault_file_base64(relative_path)?;
        Ok(VaultBinaryFileDto::from(file))
    }

    /// Reads raw bytes and MIME content type of a bounded vault file for protocol delivery.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when no vault is open, the file is missing, or size exceeds bounds.
    pub fn read_vault_file_bytes(
        &self,
        relative_path: &str,
    ) -> Result<(Vec<u8>, &'static str), IpcError> {
        let core = self.lock_core()?;
        Ok(core.read_vault_file_bytes(relative_path)?)
    }

    /// Removes a vault entry from the saved vault list without deleting files on disk.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when the vault ID is missing or persistence fails.
    pub fn remove_vault_from_list(
        &self,
        vault_id: &str,
    ) -> Result<VaultRegistrySnapshotDto, IpcError> {
        let mut core = self.lock_core()?;
        let registry = core.with_mutation_source(MutationSource::Ui, |api| {
            api.remove_vault_from_list(vault_id)
        })?;
        Ok(VaultRegistrySnapshotDto::from(registry))
    }

    /// Renames a folder in place inside the active vault while updating nested `.nom` index paths.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when no vault is open, paths or folder name are invalid, a target
    /// folder or file already exists, or renaming fails.
    pub fn rename_folder(
        &self,
        old_relative_path: &str,
        new_name: &str,
    ) -> Result<RenamedFolderDto, IpcError> {
        let mut core = self.lock_core()?;
        let renamed = core.with_mutation_source(MutationSource::Ui, |api| {
            api.rename_folder(old_relative_path, new_name)
        })?;
        Ok(RenamedFolderDto::from(renamed))
    }

    /// Renames a registered vault folder on disk while preserving its stable vault ID.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when the vault is missing, name is invalid, or renaming fails.
    pub fn rename_vault(
        &self,
        vault_id: &str,
        new_name: &str,
    ) -> Result<VaultMutationResultDto, IpcError> {
        let mut core = self.lock_core()?;
        let result = core.with_mutation_source(MutationSource::Ui, |api| {
            api.rename_vault(vault_id, new_name)
        })?;
        Ok(VaultMutationResultDto::from(result))
    }

    /// Resolves and verifies the on-disk directory path of a registered vault for explorer reveal.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when the vault ID or directory does not exist.
    pub fn resolve_vault_directory_path(&self, vault_id: &str) -> Result<PathBuf, IpcError> {
        let core = self.lock_core()?;
        Ok(core.resolve_vault_directory_path(vault_id)?)
    }

    /// Resolves and verifies the canonical filesystem path of an existing vault file.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when no vault is open, the path is unsafe, or the file does not exist.
    pub fn resolve_vault_file_path(&self, relative_path: &str) -> Result<PathBuf, IpcError> {
        let core = self.lock_core()?;
        Ok(core.resolve_vault_file_path(relative_path)?)
    }

    /// Deletes and rebuilds the disposable `SQLite` index from canonical `.nom` files.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when no vault is open or rebuilding fails.
    pub fn rebuild_index(&self) -> Result<IndexStatsDto, IpcError> {
        let mut core = self.lock_core()?;
        let stats = core.with_mutation_source(MutationSource::Ui, CoreApi::rebuild_index)?;
        Ok(IndexStatsDto::from(stats))
    }

    /// Removes one configuration option from `scope_dto` and atomically persists `config.nom`.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when validation or persistence fails.
    pub fn remove_config_option(
        &self,
        scope_dto: ConfigScopeDto,
        key: &str,
    ) -> Result<ConfigSnapshotDto, IpcError> {
        let scope = ConfigScope::try_from(scope_dto)?;
        let mut core = self.lock_core()?;
        let snapshot = core.with_mutation_source(MutationSource::Ui, |api| {
            api.remove_config_option(&scope, key)
        })?;
        Ok(ConfigSnapshotDto::from(snapshot))
    }

    /// Saves a structured `.nom` entity AST to disk and updates the `SQLite` index.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when Layer 1, matched Layer 2 `Error`, reconciliation, or persistence fails.
    pub fn save_entity(&self, file_dto: NomFileDto) -> Result<EntityDetailDto, IpcError> {
        let file = file_dto.try_into_core()?;
        let mut core = self.lock_core()?;
        let detail = core.with_mutation_source(MutationSource::Ui, |api| api.save_entity(&file))?;
        Ok(EntityDetailDto::from(detail))
    }

    /// Parses and atomically persists raw `config.nom` text.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when syntax, bounds, or persistence fails.
    pub fn save_raw_config_nom(&self, raw_source: &str) -> Result<ConfigSnapshotDto, IpcError> {
        let mut core = self.lock_core()?;
        let snapshot = core.with_mutation_source(MutationSource::Ui, |api| {
            api.save_raw_config_nom(raw_source)
        })?;
        Ok(ConfigSnapshotDto::from(snapshot))
    }

    /// Parses and saves raw `.nom` text directly, preserving entity identity.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] on syntax errors, mismatched IDs, or disk persistence failures.
    pub fn save_raw_nom(
        &self,
        entity_id: &str,
        raw_source: &str,
    ) -> Result<EntityDetailDto, IpcError> {
        let mut core = self.lock_core()?;
        let detail = core.with_mutation_source(MutationSource::Ui, |api| {
            api.save_raw_nom(entity_id, raw_source)
        })?;
        Ok(EntityDetailDto::from(detail))
    }

    /// Saves raw `.nom` text to an existing vault `.nom` file even when syntax or validation fails.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when no vault is open, the path is invalid or missing, or disk persistence fails.
    pub fn save_raw_nom_file(
        &self,
        relative_path: &str,
        raw_source: &str,
    ) -> Result<RawNomSaveResultDto, IpcError> {
        let mut core = self.lock_core()?;
        let result = core.with_mutation_source(MutationSource::Ui, |api| {
            api.save_raw_nom_file(relative_path, raw_source)
        })?;
        Ok(RawNomSaveResultDto::from(result))
    }

    /// Saves an unmodified plain-text non-`.nom` vault file atomically.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when no vault is open, path targets `.nom`, or disk persistence fails.
    pub fn save_raw_text_file(
        &self,
        relative_path: &str,
        content: &str,
    ) -> Result<RawTextFileDetailDto, IpcError> {
        let mut core = self.lock_core()?;
        let saved = core.with_mutation_source(MutationSource::Ui, |api| {
            api.save_raw_text_file(relative_path, content)
        })?;
        Ok(RawTextFileDetailDto::from(saved))
    }

    /// Enables or disables external plugin activation globally and returns the refreshed plugin list.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when state locking or `config.nom` persistence fails.
    pub fn set_allow_external_plugins(
        &self,
        allowed: bool,
    ) -> Result<Vec<PluginDescriptorDto>, IpcError> {
        let mut core = self.lock_core()?;
        let descriptors = core.with_mutation_source(MutationSource::Ui, |api| {
            api.set_allow_external_plugins(allowed)
        })?;
        drop(core);
        for descriptor in &descriptors {
            if !descriptor.active
                || !descriptor
                    .approved_host_permissions
                    .contains(&PluginPermission::SystemFsRead)
            {
                self.system_fs.unwatch_all_for_plugin(&descriptor.id);
            }
        }
        Ok(descriptors
            .into_iter()
            .map(PluginDescriptorDto::from)
            .collect())
    }

    /// Sets one typed configuration option inside `scope_dto` and atomically persists `config.nom`.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when scope, key, value bounds, or disk persistence fail.
    pub fn set_config_option(
        &self,
        scope_dto: ConfigScopeDto,
        key: &str,
        value: &JsonValue,
    ) -> Result<ConfigSnapshotDto, IpcError> {
        let scope = ConfigScope::try_from(scope_dto)?;
        let typed_value = json_to_config_value(value)?;
        let mut core = self.lock_core()?;
        let snapshot = core.with_mutation_source(MutationSource::Ui, |api| {
            api.set_config_option(scope, key, typed_value)
        })?;
        Ok(ConfigSnapshotDto::from(snapshot))
    }

    /// Persists a local file handling override (`"external"`, `"none"`, `"plugin:<id>"`, or `"auto"`).
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when validation, persistence, or state locking fails.
    pub fn set_file_handler(
        &self,
        extension: &str,
        handler: &str,
    ) -> Result<Vec<FileHandlerPreferenceDto>, IpcError> {
        let mut core = self.lock_core()?;
        let entries = core.with_mutation_source(MutationSource::Ui, |api| {
            api.set_file_handler(extension, handler)
        })?;
        Ok(entries
            .into_iter()
            .map(FileHandlerPreferenceDto::from)
            .collect())
    }

    /// Toggles global WASM execution across all plugins and returns the refreshed plugin list.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when state locking or `config.nom` persistence fails.
    pub fn set_global_wasm_enabled(
        &self,
        enabled: bool,
    ) -> Result<Vec<PluginDescriptorDto>, IpcError> {
        let mut core = self.lock_core()?;
        let descriptors = core.with_mutation_source(MutationSource::Ui, |api| {
            api.set_global_wasm_enabled(enabled)
        })?;
        Ok(descriptors
            .into_iter()
            .map(PluginDescriptorDto::from)
            .collect())
    }

    /// Enables or disables a registered plugin and persists the choice to `config.nom`.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when the plugin is missing, required, or persistence fails.
    pub fn set_plugin_enabled(
        &self,
        plugin_id: &str,
        enabled: bool,
    ) -> Result<PluginDescriptorDto, IpcError> {
        let mut core = self.lock_core()?;
        let descriptor = core.with_mutation_source(MutationSource::Ui, |api| {
            api.set_plugin_enabled(plugin_id, enabled)
        })?;
        drop(core);
        if !descriptor.active {
            self.system_fs.unwatch_all_for_plugin(&descriptor.id);
        }
        Ok(PluginDescriptorDto::from(descriptor))
    }

    /// Grants or revokes hash-pinned desktop host permissions (`system_fs:*`, `os:launch`) for a plugin.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when the plugin is missing, a permission token is invalid or undeclared,
    /// or state locking/persistence fails.
    pub fn set_plugin_host_permissions(
        &self,
        plugin_id: &str,
        permission_names: &[String],
    ) -> Result<PluginDescriptorDto, IpcError> {
        let mut parsed = Vec::with_capacity(permission_names.len());
        for raw in permission_names {
            let Some(permission) = PluginPermission::from_str_name(raw.trim()) else {
                return Err(IpcError::Core(CoreError::Plugin(
                    PluginError::PermissionDenied {
                        permission: "unknown",
                    },
                )));
            };
            parsed.push(permission);
        }
        let mut core = self.lock_core()?;
        let descriptor = core.with_mutation_source(MutationSource::Ui, |api| {
            api.set_plugin_host_permissions(plugin_id, &parsed)
        })?;
        drop(core);
        if !descriptor
            .approved_host_permissions
            .contains(&PluginPermission::SystemFsRead)
        {
            self.system_fs.unwatch_all_for_plugin(&descriptor.id);
        }
        Ok(PluginDescriptorDto::from(descriptor))
    }

    /// Grants or revokes explicit WASM execution approval for an external plugin.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when the plugin identifier does not exist or state locking fails.
    pub fn set_plugin_wasm_approval(
        &self,
        plugin_id: &str,
        approved: bool,
    ) -> Result<PluginDescriptorDto, IpcError> {
        let mut core = self.lock_core()?;
        let descriptor = core.with_mutation_source(MutationSource::Ui, |api| {
            api.set_plugin_wasm_approval(plugin_id, approved)
        })?;
        Ok(PluginDescriptorDto::from(descriptor))
    }

    /// Validates and updates the configured vault path without opening files on disk.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError::Core`] for invalid paths or [`IpcError::StateUnavailable`]
    /// if the internal state lock is poisoned.
    pub fn set_vault_path(&self, raw_path: &str) -> Result<RuntimeStatusResponse, IpcError> {
        let mut core = self.lock_core()?;
        let status =
            core.with_mutation_source(MutationSource::Ui, |api| api.set_vault_path(raw_path))?;
        Ok(RuntimeStatusResponse::from(status))
    }

    /// Registers a non-blocking observer callback on the managed [`CoreApi`] event bus.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when state locking fails or the subscriber cap is reached.
    pub fn subscribe_core_events(
        &self,
        callback: EventCallback,
    ) -> Result<EventSubscriptionId, IpcError> {
        let mut core = self.lock_core()?;
        Ok(core.subscribe_events(callback)?)
    }

    /// Starts the embedded HTTP/MCP server on desktop targets using `server.bind_address` from `config.nom`.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError::ServerUnavailableOnMobile`] on Android,
    /// [`IpcError::InvalidServerBindAddress`] for invalid addresses, or
    /// [`IpcError::ServerStartFailed`] when socket binding fails.
    pub fn start_server(&self) -> Result<EmbeddedServerStatusDto, IpcError> {
        let config_doc = {
            let core = self.lock_core()?;
            core.get_config().document
        };
        let bind_address = config_doc
            .get_str(&ConfigScope::Module("server".to_owned()), "bind_address")
            .unwrap_or(DEFAULT_SERVER_BIND_ADDRESS)
            .to_owned();
        let listen_addr = self
            .lock_server()?
            .start(Arc::clone(&self.core), &bind_address)?;
        Ok(build_server_status(
            &config_doc,
            Some(listen_addr),
            EmbeddedServerManager::is_desktop_supported(),
        ))
    }

    /// Stops the embedded HTTP/MCP server cleanly on desktop targets.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError::ServerUnavailableOnMobile`] on Android or [`IpcError::StateUnavailable`] on lock failure.
    pub fn stop_server(&self) -> Result<EmbeddedServerStatusDto, IpcError> {
        self.lock_server()?.stop()?;
        self.get_server_status()
    }

    /// Validates raw `.nom` text against grammar, bounds, and vault document-ID uniqueness without disk writes.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when no vault is open, `relative_path` is invalid, or state locking fails.
    pub fn validate_raw_nom(
        &self,
        relative_path: Option<&str>,
        raw_source: &str,
    ) -> Result<RawNomValidationDto, IpcError> {
        let core = self.lock_core()?;
        let diagnostic = core.validate_raw_nom(relative_path, raw_source)?;
        Ok(RawNomValidationDto::from(diagnostic))
    }

    /// Locks the managed core API instance, mapping mutex poisoning cleanly to [`IpcError::StateUnavailable`].
    fn lock_core(&self) -> Result<MutexGuard<'_, CoreApi>, IpcError> {
        self.core.lock().map_err(|_| IpcError::StateUnavailable)
    }

    /// Locks the embedded desktop server controller, mapping mutex poisoning to [`IpcError::StateUnavailable`].
    fn lock_server(&self) -> Result<MutexGuard<'_, EmbeddedServerManager>, IpcError> {
        self.server.lock().map_err(|_| IpcError::StateUnavailable)
    }
}

/// Serializable runtime status snapshot returned across the IPC boundary.
pub type RuntimeStatusResponse = RuntimeStatusDto;

#[cfg(test)]
mod tests {
    use std::error::Error;
    use std::fs;
    use std::path::PathBuf;
    use std::sync::Arc;
    use std::thread;
    use std::time::{SystemTime, UNIX_EPOCH};

    use serde_json::Value;

    use super::*;

    fn unique_temp_vault(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock after epoch")
            .as_nanos();
        std::env::temp_dir().join(format!("stratomicon-ipc-{label}-{nanos}"))
    }

    #[test]
    fn runtime_status_response_maps_core_metadata_and_json_contract() {
        let state = AppState::new(RuntimeMode::LocalVault);
        let status = state
            .get_runtime_status()
            .expect("initial status request must succeed");

        assert_eq!(status.application_name, "Stratomicon");
        assert_eq!(status.core_version, env!("CARGO_PKG_VERSION"));
        assert_eq!(status.health, "ready");
        assert_eq!(status.mode, "local_vault");
        assert!(status.external_plugins_path.is_none());
        assert!(status.vault_path.is_none());

        let json = serde_json::to_value(&status).expect("status must serialize to JSON");
        assert_eq!(json["applicationName"], Value::String("Stratomicon".into()));
        assert_eq!(
            json["coreVersion"],
            Value::String(env!("CARGO_PKG_VERSION").into())
        );
        assert_eq!(json["externalPluginsPath"], Value::Null);
        assert_eq!(json["health"], Value::String("ready".into()));
        assert_eq!(json["mode"], Value::String("local_vault".into()));
        assert_eq!(json["vaultPath"], Value::Null);
    }

    #[test]
    fn set_vault_path_updates_state_and_returns_normalized_status() {
        let state = AppState::new(RuntimeMode::LocalVault);
        let updated = state
            .set_vault_path("  /home/stefan/stratomicon-vault/ ")
            .expect("valid vault path must succeed");

        assert_eq!(
            updated.vault_path.as_deref(),
            Some("/home/stefan/stratomicon-vault")
        );

        let persisted = state
            .get_runtime_status()
            .expect("subsequent status request must succeed");
        assert_eq!(persisted, updated);
    }

    #[test]
    fn ipc_error_preserves_source_and_serializes_sanitized_payload() {
        let state = AppState::new(RuntimeMode::LocalVault);
        let secret_attempt = "/private/../../secret-token-value";
        let error = state
            .set_vault_path(secret_attempt)
            .expect_err("traversal path must be rejected");

        assert_eq!(error.code(), "invalid_vault_path_segment");
        assert!(error.source().is_some(), "Core variant must chain source");

        let serialized = serde_json::to_value(&error).expect("IpcError must serialize");
        assert_eq!(
            serialized["code"],
            Value::String("invalid_vault_path_segment".into())
        );
        let message = serialized["message"]
            .as_str()
            .expect("serialized message must be a string");
        assert!(
            !message.contains("secret-token-value"),
            "serialized message must never leak raw user input"
        );

        let unavailable = IpcError::StateUnavailable;
        assert!(unavailable.source().is_none());
        let unavailable_json =
            serde_json::to_value(&unavailable).expect("StateUnavailable must serialize");
        assert_eq!(
            unavailable_json["code"],
            Value::String("state_unavailable".into())
        );

        let syntax_error = IpcError::Core(CoreError::NomBase(stratomicon_core::NomBaseError::new(
            stratomicon_core::NomBaseErrorCode::UnexpectedToken,
            7,
            1,
        )));
        let syntax_json = serde_json::to_value(&syntax_error).expect("NomBase must serialize");
        assert_eq!(
            syntax_json["code"],
            Value::String("nom_unexpected_token".into())
        );
        let syntax_message = syntax_json["message"]
            .as_str()
            .expect("syntax error message must be a string");
        assert!(
            syntax_message.contains("line 7"),
            "serialized syntax error must include sanitized line number: {syntax_message}"
        );
    }

    fn repo_core_plugins_dir() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("plugins")
            .join("core")
    }

    #[test]
    fn app_state_executes_full_vault_crud_move_raw_and_rebuild_flow() {
        let temp_vault = unique_temp_vault("flow");
        let state = AppState::new(RuntimeMode::LocalVault);
        state
            .configure_core_plugins_dir(&repo_core_plugins_dir())
            .expect("core plugins must load");

        let schema = state
            .get_active_schema()
            .expect("get_active_schema must succeed");
        assert!(schema
            .entity_rules
            .iter()
            .any(|rule| rule.directive == "document"));

        assert_eq!(
            state
                .list_entities(EntityFilterDto::default())
                .expect_err("unopened vault must fail")
                .code(),
            "vault_not_open"
        );

        let snapshot = state
            .open_vault(temp_vault.to_str().expect("utf8 path"), true)
            .expect("open_vault must seed and index");
        assert!(snapshot.stats.entity_count >= 6);
        assert!(snapshot.folders.contains(&"projects".to_owned()));

        let created_folders = state
            .create_folder("inbox/sub")
            .expect("create_folder must succeed over IPC");
        assert!(created_folders.contains(&"inbox/sub".to_owned()));
        assert_eq!(
            state.list_folders().expect("list_folders must succeed"),
            created_folders
        );
        assert_eq!(
            state
                .create_folder("../escape")
                .expect_err("traversal folder must fail")
                .code(),
            "invalid_relative_folder_path"
        );

        let created = state
            .create_entity(CreateEntityRequestDto {
                blocks: Vec::new(),
                directive: "document".into(),
                fields: vec![
                    crate::dto::NomFieldDto {
                        arguments: vec![crate::dto::NomArgTokenDto::Bare("0.1.0".into())],
                        name: "doc_spec".into(),
                    },
                    crate::dto::NomFieldDto {
                        arguments: vec![crate::dto::NomArgTokenDto::Bare("8tPlT4sK1b".into())],
                        name: "template".into(),
                    },
                ],
                relative_path: Some("notes/IPC Demo.nom".into()),
                title: "IPC Demo".into(),
            })
            .expect("create_entity must succeed");
        assert_eq!(created.relative_path, "notes/IPC Demo.nom");
        assert_eq!(created.title, "IPC Demo");

        let mut edited = created.file.clone();
        edited.entity.blocks.push(crate::dto::NomBlockDto {
            children: vec![crate::dto::NomBlockMemberDto::Field(
                crate::dto::NomFieldDto {
                    arguments: vec![crate::dto::NomArgTokenDto::Quoted(
                        "Updated IPC **body** linking [[4wElC0mE1a]]".into(),
                    )],
                    name: "body".into(),
                },
            )],
            directive: "text".into(),
            id: "b1IpCn".into(),
            modified: None,
        });
        let saved = state.save_entity(edited).expect("save_entity must succeed");
        assert!(saved.raw_nom.contains("Updated IPC **body**"));
        assert!(!saved.raw_nom.contains("\n    title "));

        let moved = state
            .move_entity(&saved.file.entity.id, "archive/IPC Renamed.nom")
            .expect("move_entity must succeed");
        assert_eq!(moved.relative_path, "archive/IPC Renamed.nom");
        assert_eq!(moved.title, "IPC Renamed");

        let raw_saved = state
            .save_raw_nom(&moved.file.entity.id, &moved.raw_nom)
            .expect("save_raw_nom must succeed");
        assert_eq!(raw_saved.file.entity.id, moved.file.entity.id);

        let rebuilt = state.rebuild_index().expect("rebuild_index must succeed");
        assert_eq!(rebuilt.entity_count, snapshot.stats.entity_count + 1);

        let after_delete = state
            .delete_entity(&moved.file.entity.id)
            .expect("delete_entity must succeed");
        assert_eq!(after_delete.entity_count, snapshot.stats.entity_count);

        let _ = fs::remove_dir_all(&temp_vault);
    }

    #[test]
    fn poisoned_state_returns_state_unavailable_error() {
        let state = Arc::new(AppState::new(RuntimeMode::LocalVault));
        let poison_target = Arc::clone(&state);

        let handle = thread::spawn(move || {
            let guard = poison_target
                .core
                .lock()
                .expect("fresh mutex lock must succeed");
            assert!(
                guard.get_runtime_status().vault_path.is_some(),
                "intentional failure while holding lock to poison state"
            );
        });
        assert!(handle.join().is_err(), "poisoning thread must panic");

        assert!(matches!(
            state.get_runtime_status(),
            Err(IpcError::StateUnavailable)
        ));
        assert!(matches!(
            state.set_vault_path("/home/stefan/vault"),
            Err(IpcError::StateUnavailable)
        ));
    }

    #[test]
    fn app_state_dispatches_vault_files_runs_pdf_wasm_and_persists_raw_text() {
        let temp_vault = unique_temp_vault("plugin-ipc");
        let core_plugins = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("plugins")
            .join("core");
        let state = AppState::new(RuntimeMode::LocalVault);
        state
            .configure_core_plugins_dir(&core_plugins)
            .expect("core plugins must load");
        let _ = state
            .open_vault(temp_vault.to_str().expect("utf8 path"), true)
            .expect("vault must open");

        fs::write(
            temp_vault.join("paper.pdf"),
            "%PDF-1.5\n1 0 obj << /Type /Page >> endobj\ntrailer\n%%EOF\n",
        )
        .expect("pdf write must succeed");
        fs::write(temp_vault.join("readme.txt"), "Raw text").expect("txt write must succeed");
        fs::write(temp_vault.join("opaque.bin"), b"\x00\xFF\x01").expect("bin write must succeed");

        let plugins = state.list_plugins().expect("list_plugins must succeed");
        assert!(plugins
            .iter()
            .any(|plugin| plugin.id == "pdf" && plugin.risk_label == "High (WASM)"));

        let opened_pdf = state
            .open_vault_file("paper.pdf", None)
            .expect("open_vault_file must handle pdf");
        assert!(matches!(
            opened_pdf,
            OpenedVaultFileDto::PluginHandled {
                ref plugin_id,
                wasm_enabled: true,
                ..
            } if plugin_id == "pdf"
        ));

        let metadata = state
            .invoke_plugin_command(
                "pdf",
                "inspect_pdf",
                &serde_json::json!({ "relativePath": "paper.pdf" }),
            )
            .expect("pdf WASM command must succeed over AppState");
        assert_eq!(metadata["pdfVersion"], Value::String("1.5".into()));
        assert_eq!(metadata["isValidPdf"], Value::Bool(true));

        let opened_txt = state
            .open_vault_file("readme.txt", None)
            .expect("open_vault_file must handle raw text");
        assert!(matches!(
            opened_txt,
            OpenedVaultFileDto::RawText { ref content, .. } if content == "Raw text"
        ));
        let saved_txt = state
            .save_raw_text_file("readme.txt", "Raw text edited")
            .expect("save_raw_text_file must persist");
        assert_eq!(saved_txt.content, "Raw text edited");

        let opened_bin = state
            .open_vault_file("opaque.bin", None)
            .expect("open_vault_file must classify binary");
        assert!(matches!(
            opened_bin,
            OpenedVaultFileDto::BinaryUnsupported { size_bytes: 3, .. }
        ));

        let _ = fs::remove_dir_all(&temp_vault);
    }

    #[cfg(not(target_os = "android"))]
    #[test]
    fn desktop_app_starts_stops_embedded_server_shares_live_core_and_enforces_config_nom() {
        use std::io::{Read, Write};
        use std::net::TcpStream;

        let temp_vault = unique_temp_vault("embedded-server");
        let config_path = temp_vault.join(".stratomicon").join("config.nom");
        let state = AppState::new(RuntimeMode::LocalVault);
        state
            .configure_core_plugins_dir(&repo_core_plugins_dir())
            .expect("core plugins must load");
        let _ = state
            .configure_config_path(&config_path)
            .expect("config.nom must initialize");
        let _ = state
            .open_vault(temp_vault.to_str().expect("utf8 path"), true)
            .expect("vault must open");

        let server_scope = ConfigScopeDto {
            kind: "module".into(),
            name: "server".into(),
        };
        let _ = state
            .set_config_option(
                server_scope.clone(),
                "bind_address",
                &serde_json::json!("127.0.0.1:0"),
            )
            .expect("bind_address must persist to config.nom");
        assert!(state
            .maybe_auto_start_server()
            .expect("auto_start check")
            .is_none());
        assert_eq!(state.get_server_status().expect("status").state, "stopped");

        let _ = state
            .set_config_option(server_scope, "auto_start", &serde_json::json!(true))
            .expect("auto_start must persist");
        let auto_status = state
            .maybe_auto_start_server()
            .expect("auto_start must start server")
            .expect("auto_start must return running status");
        assert_eq!(auto_status.mode, "embedded");
        assert_eq!(auto_status.state, "running");
        let listen = auto_status
            .listen_address
            .as_deref()
            .expect("listen address must be present");

        // Send a real MCP tools/call over TCP to create a .nom entity and confirm AppState sees it live.
        let mcp_body = serde_json::json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {
                "name": "create_entity",
                "arguments": {
                    "directive": "document",
                    "relativePath": "notes/Created via embedded MCP.nom",
                    "title": "Created via embedded MCP",
                    "fields": [
                        { "name": "doc_spec", "arguments": [{ "kind": "bare", "value": "0.1.0" }] }
                    ],
                    "blocks": []
                }
            }
        })
        .to_string();
        let request = format!(
            "POST /mcp HTTP/1.1\r\nHost: {listen}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{mcp_body}",
            mcp_body.len()
        );
        let mut stream = TcpStream::connect(listen).expect("TCP connect to embedded server");
        stream
            .write_all(request.as_bytes())
            .expect("HTTP request write");
        let mut raw_reply = String::new();
        stream
            .read_to_string(&mut raw_reply)
            .expect("HTTP reply read");
        assert!(
            raw_reply.starts_with("HTTP/1.1 200 OK"),
            "expected HTTP 200 from embedded MCP server: {raw_reply}"
        );

        // Live shared CoreApi proof: AppState immediately sees the entity created via HTTP MCP.
        let entities = state
            .list_entities(EntityFilterDto {
                search_query: Some("Created via embedded MCP".into()),
                ..EntityFilterDto::default()
            })
            .expect("AppState list_entities must succeed");
        assert_eq!(
            entities.len(),
            1,
            "entity created via embedded MCP must immediately appear in AppState"
        );

        verify_app_state_plugin_config_isolation(&state);

        let stopped = state.stop_server().expect("stop_server must succeed");
        assert_eq!(stopped.state, "stopped");
        assert!(stopped.listen_address.is_none());

        let _ = fs::remove_dir_all(&temp_vault);
    }

    #[cfg(not(target_os = "android"))]
    fn verify_app_state_plugin_config_isolation(state: &AppState) {
        let read_auto = state
            .plugin_get_config(
                "pdf",
                ConfigScopeDto {
                    kind: "module".into(),
                    name: "server".into(),
                },
                Some("auto_start"),
            )
            .expect("pdf plugin must read server.auto_start");
        assert_eq!(read_auto, Value::Bool(true));

        let pdf_cfg = state
            .plugin_set_config_option("pdf", None, "default_zoom", &serde_json::json!(110))
            .expect("pdf plugin must set own config option");
        assert_eq!(pdf_cfg["default_zoom"], serde_json::json!(110));

        assert_eq!(
            state
                .plugin_set_config_option(
                    "pdf",
                    Some(ConfigScopeDto {
                        kind: "module".into(),
                        name: "server".into(),
                    }),
                    "auto_start",
                    &serde_json::json!(false),
                )
                .expect_err("plugin must not modify server module scope")
                .code(),
            "config_scope_forbidden"
        );
    }

    #[test]
    fn app_state_verifies_core_plugin_whitelist_and_enforces_logging_isolation() {
        let temp_root = unique_temp_vault("logging-ipc");
        let state = setup_verified_logging_app_state(&temp_root);

        let initial_logs = state.get_logs().expect("get_logs must succeed");
        assert!(!initial_logs.enabled);
        assert!(initial_logs.lines.is_empty());

        let _ = state
            .set_config_option(
                ConfigScopeDto {
                    kind: "module".into(),
                    name: "logging".into(),
                },
                "enabled",
                &serde_json::json!(true),
            )
            .expect("enabling logging must persist");

        let mut fields = BTreeMap::new();
        fields.insert("action".into(), "ipc_test".into());
        assert!(
            state
                .log_event("info", "ui", "shell.ready", &fields, Some("IPC ready"))
                .expect("host log_event must succeed")
                .recorded
        );
        assert!(
            state
                .plugin_log_event(
                    "ext-tool",
                    "warn",
                    "tool.notice",
                    &BTreeMap::new(),
                    Some("External plugin warning"),
                )
                .expect("external plugin must emit attributed logs")
                .recorded
        );

        let core_view = state
            .plugin_get_logs("app-log")
            .expect("verified Core app-log plugin must read logs");
        assert!(core_view.enabled);
        assert!(core_view.lines.iter().any(|line| {
            line.text.contains("PLUGIN:ext-tool") && line.text.contains("tool.notice")
        }));
        assert!(core_view.plugin_sources.contains(&"ext-tool".to_owned()));

        assert_eq!(
            state
                .plugin_get_logs("ext-tool")
                .expect_err("external plugin must not read full logs")
                .code(),
            "plugin_permission_denied"
        );
        assert_eq!(
            state
                .plugin_clear_logs("ext-tool")
                .expect_err("external plugin must not clear logs")
                .code(),
            "plugin_permission_denied"
        );
        assert_eq!(
            state
                .plugin_get_logs("pdf")
                .expect_err("core plugin without log:read must not read full logs")
                .code(),
            "plugin_permission_denied"
        );

        let cleared = state
            .plugin_clear_logs("app-log")
            .expect("verified Core app-log plugin must clear logs");
        assert!(cleared.enabled);
        assert_eq!(cleared.total_entries, 0);

        let _ = fs::remove_dir_all(&temp_root);
    }

    fn setup_verified_logging_app_state(temp_root: &Path) -> AppState {
        let temp_vault = temp_root.join("vault");
        let config_path = temp_root.join("config.nom");
        let core_plugins = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("plugins")
            .join("core");
        let whitelist = crate::core_whitelist::build_core_plugin_whitelist()
            .expect("compiled core plugin whitelist must build");

        let state = AppState::new(RuntimeMode::LocalVault);
        let _ = state
            .configure_config_path(&config_path)
            .expect("config.nom must initialize");
        let report = state
            .configure_core_plugins_dir_verified(&core_plugins, &whitelist, &[])
            .expect("verified core plugin loading must succeed");
        assert!(report.rejected.is_empty());
        assert!(report.loaded_ids.iter().any(|id| id == "app-base"));
        assert!(report.loaded_ids.iter().any(|id| id == "app-log"));
        assert!(report.loaded_ids.iter().any(|id| id == "pdf"));

        let ext_dir = temp_vault
            .join(".stratomicon")
            .join("plugins")
            .join("ext-tool");
        fs::create_dir_all(&ext_dir).expect("external plugin dir");
        fs::write(
            ext_dir.join("plugin.nom"),
            "NOM 1.0.0\n\nplugin 1eXtToOl01 2026-12-06T00:00:00Z {\n    plugin_spec 0.3.0\n    id ext-tool\n    name \"External Tool\"\n    version 0.1.0\n    origin external\n    permissions file:read\n}\n",
        )
        .expect("write external plugin manifest");

        let _ = state
            .open_vault(temp_vault.to_str().expect("utf8 path"), true)
            .expect("vault must open");
        let _ = state
            .set_allow_external_plugins(true)
            .expect("allowing external plugins must succeed");
        state
    }

    #[test]
    fn app_state_manages_vault_registry_create_open_rename_move_and_remove() {
        let workspace = unique_temp_vault("vault-mgr");
        let config_path = workspace.join("config.nom");
        let parent_dir = workspace.join("vaults");
        let target_dir = workspace.join("moved");
        fs::create_dir_all(&parent_dir).expect("parent dir");
        fs::create_dir_all(&target_dir).expect("target dir");

        let state = AppState::new(RuntimeMode::LocalVault);
        let _ = state
            .configure_config_path(&config_path)
            .expect("config.nom init");

        let created = state
            .create_vault(parent_dir.to_str().expect("utf8"), "Alpha", false)
            .expect("create_vault via IPC must succeed");
        assert!(created.active_vault_changed);
        assert_eq!(created.vault.name, "Alpha");
        let alpha_id = created.vault.id.clone();

        let renamed = state
            .rename_vault(&alpha_id, "AlphaRenamed")
            .expect("rename_vault via IPC must succeed");
        assert_eq!(renamed.vault.id, alpha_id);
        assert_eq!(renamed.vault.name, "AlphaRenamed");

        let moved = state
            .move_vault(&alpha_id, target_dir.to_str().expect("utf8"))
            .expect("move_vault via IPC must succeed");
        assert_eq!(moved.vault.id, alpha_id);
        assert!(target_dir.join("AlphaRenamed").is_dir());
        assert_eq!(
            state
                .resolve_vault_directory_path(&alpha_id)
                .expect("resolve dir"),
            target_dir.join("AlphaRenamed")
        );
        assert_eq!(
            state
                .preferred_startup_vault_path()
                .expect("startup path")
                .as_deref(),
            Some(moved.vault.path.as_str())
        );

        let after_remove = state
            .remove_vault_from_list(&alpha_id)
            .expect("remove_vault_from_list must succeed");
        assert!(after_remove.vaults.is_empty());
        assert!(target_dir.join("AlphaRenamed").is_dir());

        let _ = fs::remove_dir_all(&workspace);
    }

    #[test]
    fn app_state_forwards_core_events_for_ipc_and_embedded_server_mutations() {
        let workspace = unique_temp_vault("reactive-bridge");
        let vault_dir = workspace.join("vault");
        let state = AppState::new(RuntimeMode::LocalVault);
        let observed: Arc<Mutex<Vec<crate::dto::CoreEventEnvelopeDto>>> =
            Arc::new(Mutex::new(Vec::new()));
        let observed_clone = Arc::clone(&observed);
        let _sub = state
            .subscribe_core_events(Arc::new(move |envelope| {
                if let Ok(mut guard) = observed_clone.lock() {
                    guard.push(crate::dto::CoreEventEnvelopeDto::from(envelope.clone()));
                }
            }))
            .expect("core event subscription must succeed");

        let _ = state
            .open_vault(vault_dir.to_str().expect("utf8"), true)
            .expect("open vault");
        let created = state
            .create_entity(CreateEntityRequestDto {
                blocks: Vec::new(),
                directive: "document".to_owned(),
                fields: Vec::new(),
                relative_path: Some("notes/ui-note.nom".to_owned()),
                title: "UI Note".to_owned(),
            })
            .expect("create entity via UI IPC");
        let closed = state.close_vault().expect("close vault via UI IPC");
        assert_eq!(closed.vault_state, "closed");
        assert!(closed.vault_epoch >= 2);

        let events = observed.lock().expect("lock").clone();
        assert!(events.iter().any(|dto| {
            dto.source == "ui"
                && matches!(
                    &dto.event,
                    crate::dto::CoreEventDto::EntityCreated { entity_id, .. }
                        if entity_id == &created.file.entity.id
                )
        }));
        assert!(events.iter().any(|dto| {
            dto.source == "ui" && matches!(&dto.event, crate::dto::CoreEventDto::VaultClosed { .. })
        }));

        let _ = fs::remove_dir_all(&workspace);
    }

    #[test]
    fn platform_ipc_errors_serialize_stable_codes_and_sentence_case_messages() {
        let cases = [
            (IpcError::ExternalOpenFailed, "external_open_failed"),
            (
                IpcError::ExternalOpenUnsupported,
                "external_open_unsupported",
            ),
            (IpcError::FilePickerUnavailable, "file_picker_unavailable"),
            (
                IpcError::FolderPickerUnavailable,
                "folder_picker_unavailable",
            ),
        ];

        for (error, expected_code) in cases {
            assert_eq!(error.code(), expected_code, "error code mismatch");
            assert!(
                error.source().is_none(),
                "platform error `{expected_code}` must not wrap CoreError"
            );
            let serialized = serde_json::to_value(&error).expect("IpcError must serialize");
            assert_eq!(
                serialized["code"],
                Value::String(expected_code.into()),
                "serialized code mismatch for `{expected_code}`"
            );
            let message = serialized["message"]
                .as_str()
                .expect("serialized message must be a string");
            assert!(
                !message.is_empty() && message.ends_with('.'),
                "message for `{expected_code}` must be a complete Sentence-case string: {message}"
            );
            assert_eq!(error.to_string(), message);
        }
    }

    #[test]
    fn app_state_lists_sets_and_routes_file_handlers_with_camel_case_json() {
        let workspace = unique_temp_vault("ipc-file-handlers");
        let config_path = workspace.join("config.nom");
        let vault_dir = workspace.join("vault");
        let nested_dir = vault_dir.join("notes").join("daily");
        fs::create_dir_all(&nested_dir).expect("nested dir");
        fs::write(nested_dir.join("spec.pdf"), b"%PDF-1.7\n%%EOF").expect("write pdf");
        fs::write(nested_dir.join("archive.bin"), b"\0BIN").expect("write bin");
        let core_plugins_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("plugins")
            .join("core");

        let state = AppState::new(RuntimeMode::LocalVault);
        let _ = state
            .configure_config_path(&config_path)
            .expect("config.nom init");
        let _ = state
            .configure_core_plugins_dir(&core_plugins_dir)
            .expect("core plugins");
        let _ = state
            .open_vault(vault_dir.to_str().expect("utf8"), false)
            .expect("open vault");

        let initial = state.list_file_handlers().expect("list file handlers");
        let pdf_entry = initial
            .iter()
            .find(|entry| entry.extension == ".pdf")
            .expect(".pdf entry");
        let encoded_entry = serde_json::to_value(pdf_entry).expect("serialize preference dto");
        assert_eq!(encoded_entry["extension"], Value::String(".pdf".into()));
        assert_eq!(encoded_entry["isBinary"], Value::Bool(true));
        assert_eq!(
            encoded_entry["defaultPluginId"],
            Value::String("pdf".into())
        );
        assert_eq!(
            encoded_entry["effectiveHandler"],
            Value::String("plugin:pdf".into())
        );
        assert_eq!(
            encoded_entry["availablePlugins"][0]["handlerId"],
            Value::String("plugin:pdf".into())
        );

        let binary_opened = state
            .open_vault_file("notes/daily/archive.bin", None)
            .expect("open binary");
        let binary_json = serde_json::to_value(&binary_opened).expect("serialize binary");
        assert_eq!(
            binary_json["kind"],
            Value::String("binary_unsupported".into())
        );
        assert_eq!(
            binary_json["folderPath"],
            Value::String("notes/daily".into())
        );
        assert_eq!(binary_json["extension"], Value::String(".bin".into()));
        assert_eq!(binary_json["isKnownExtension"], Value::Bool(true));

        let updated = state
            .set_file_handler(".pdf", "external")
            .expect("set .pdf external");
        let updated_pdf = updated
            .iter()
            .find(|entry| entry.extension == ".pdf")
            .expect(".pdf entry");
        assert_eq!(updated_pdf.effective_handler, "external");

        let external_opened = state
            .open_vault_file("notes/daily/spec.pdf", None)
            .expect("open pdf external");
        let external_json = serde_json::to_value(&external_opened).expect("serialize external");
        assert_eq!(external_json["kind"], Value::String("external_open".into()));
        assert_eq!(
            external_json["folderPath"],
            Value::String("notes/daily".into())
        );
        assert_eq!(external_json["extension"], Value::String(".pdf".into()));

        let invalid = state
            .set_file_handler(".nom", "external")
            .expect_err(".nom must be rejected");
        assert_eq!(invalid.code(), "unsupported_file_handler_extension");

        let _ = fs::remove_dir_all(&workspace);
    }

    fn copy_dir_recursive(source: &Path, destination: &Path) -> std::io::Result<()> {
        fs::create_dir_all(destination)?;
        for entry_result in fs::read_dir(source)? {
            let entry = entry_result?;
            let from = entry.path();
            let to = destination.join(entry.file_name());
            if from.is_dir() {
                copy_dir_recursive(&from, &to)?;
            } else if from.is_file() {
                fs::copy(&from, &to)?;
            }
        }
        Ok(())
    }

    #[test]
    fn app_state_exposes_external_plugins_path_and_rejects_mock_external_from_core_whitelist() {
        let workspace = unique_temp_vault("ipc-mock-external");
        let config_path = workspace.join("config.nom");
        let vault_dir = workspace.join("vault");
        let mock_source = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("plugins")
            .join("examples")
            .join("mock-external");
        let core_plugins_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("plugins")
            .join("core");
        let mixed_core_dir = workspace.join("mixed-core");
        copy_dir_recursive(&core_plugins_dir, &mixed_core_dir).expect("copy core plugins");
        copy_dir_recursive(&mock_source, &mixed_core_dir.join("mock-external"))
            .expect("copy mock external into mixed dir");

        let whitelist = crate::core_whitelist::build_core_plugin_whitelist()
            .expect("compiled whitelist must build");
        assert!(
            whitelist.expected_hash("mock-external").is_none(),
            "mock-external must never be present in the compiled Core plugin whitelist"
        );

        let state = AppState::new(RuntimeMode::LocalVault);
        let _ = state
            .configure_config_path(&config_path)
            .expect("config.nom init");
        let report = state
            .configure_core_plugins_dir_verified(&mixed_core_dir, &whitelist, &[])
            .expect("verified core scan must succeed while rejecting unwhitelisted entries");
        assert!(report.rejected.iter().any(|entry| {
            entry.plugin_id == "mock-external" && entry.reason_code == "core_plugin_not_whitelisted"
        }));

        let external_dir = vault_dir
            .join(".stratomicon")
            .join("plugins")
            .join("mock-external");
        copy_dir_recursive(&mock_source, &external_dir).expect("copy mock external into vault");

        let snapshot = state
            .open_vault(vault_dir.to_str().expect("utf8"), false)
            .expect("vault must open");
        let expected_path = format!("{}/.stratomicon/plugins", snapshot.vault_path);

        let open_status = state.get_runtime_status().expect("status while open");
        let open_json = serde_json::to_value(&open_status).expect("serialize status");
        assert_eq!(
            open_json["externalPluginsPath"],
            Value::String(expected_path)
        );

        let locked_plugins = state.list_plugins().expect("list plugins");
        let locked_mock = locked_plugins
            .iter()
            .find(|descriptor| descriptor.id == "mock-external")
            .expect("mock-external must appear on startup");
        assert_eq!(locked_mock.origin, "external");
        assert_eq!(locked_mock.status, "disabled_by_external_policy");
        assert!(!locked_mock.active);
        assert_eq!(
            state
                .read_plugin_asset("mock-external", "ui/mock-external.js")
                .expect_err("locked external plugin asset must fail")
                .code(),
            "plugin_disabled"
        );

        let active_plugins = state
            .set_allow_external_plugins(true)
            .expect("enabling external plugins must succeed");
        let active_mock = active_plugins
            .iter()
            .find(|descriptor| descriptor.id == "mock-external")
            .expect("mock-external must activate");
        assert_eq!(active_mock.status, "active");
        assert!(active_mock.active);
        assert!(state
            .read_plugin_asset("mock-external", "ui/mock-external.js")
            .is_ok());

        let closed_status = state.close_vault().expect("close vault");
        let closed_json = serde_json::to_value(&closed_status).expect("serialize closed status");
        assert_eq!(closed_json["externalPluginsPath"], Value::Null);

        let _ = fs::remove_dir_all(&workspace);
    }

    #[test]
    fn move_vault_file_and_plugin_move_vault_file_enforce_file_write_permission() {
        let workspace = unique_temp_vault("move-vault-file-ipc");
        let config_path = workspace.join("config.nom");
        let vault_dir = workspace.join("vault");
        fs::create_dir_all(vault_dir.join("notes")).expect("notes dir");
        fs::create_dir_all(vault_dir.join("archive")).expect("archive dir");
        fs::write(vault_dir.join("notes").join("draft.txt"), "draft body").expect("seed txt");

        let core_plugins_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("plugins")
            .join("core");
        let state = AppState::new(RuntimeMode::LocalVault);
        let _ = state
            .configure_config_path(&config_path)
            .expect("config init");
        state
            .configure_core_plugins_dir(&core_plugins_dir)
            .expect("core plugins load");
        let _ = state
            .open_vault(vault_dir.to_str().expect("utf8 path"), true)
            .expect("open vault");

        let moved_nom = state
            .plugin_move_vault_file(
                "app-base",
                "Welcome to Stratomicon.nom",
                "archive/Welcome Moved.nom",
            )
            .expect("app-base with file:write must move .nom file");
        assert!(moved_nom.is_nom);
        assert_eq!(moved_nom.new_relative_path, "archive/Welcome Moved.nom");

        let moved_txt = state
            .move_vault_file("notes/draft.txt", "archive/final.txt")
            .expect("host move_vault_file must move non-.nom file");
        assert!(!moved_txt.is_nom);
        assert_eq!(moved_txt.new_relative_path, "archive/final.txt");
        assert_eq!(
            state
                .resolve_vault_file_path("archive/final.txt")
                .expect("moved file path must resolve"),
            vault_dir.join("archive").join("final.txt")
        );

        let denied = state
            .plugin_move_vault_file("pdf", "archive/final.txt", "final.txt")
            .expect_err("pdf plugin without file:write must be denied");
        assert_eq!(denied.code(), "plugin_permission_denied");

        let _ = fs::remove_dir_all(&workspace);
    }

    #[test]
    fn rename_folder_and_plugin_rename_folder_serialize_dto_enforce_permissions_and_report_collisions(
    ) {
        let workspace = unique_temp_vault("rename-folder-ipc");
        let config_path = workspace.join("config.nom");
        let vault_dir = workspace.join("vault");
        fs::create_dir_all(vault_dir.join("notes")).expect("notes dir");
        fs::create_dir_all(vault_dir.join("archive")).expect("archive dir");
        fs::write(vault_dir.join("README"), "readme body").expect("seed README");

        let core_plugins_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("plugins")
            .join("core");
        let state = AppState::new(RuntimeMode::LocalVault);
        let _ = state
            .configure_config_path(&config_path)
            .expect("config init");
        state
            .configure_core_plugins_dir(&core_plugins_dir)
            .expect("core plugins load");
        let _ = state
            .open_vault(vault_dir.to_str().expect("utf8 path"), true)
            .expect("open vault");

        let renamed = state
            .plugin_rename_folder("app-base", "projects", "initiatives")
            .expect("app-base must rename folder");
        let renamed_json = serde_json::to_value(&renamed).expect("serialize RenamedFolderDto");
        assert_eq!(
            renamed_json["oldRelativePath"],
            Value::String("projects".into())
        );
        assert_eq!(
            renamed_json["newRelativePath"],
            Value::String("initiatives".into())
        );
        assert_eq!(renamed_json["movedEntityCount"], Value::from(1));
        assert!(renamed_json["folders"]
            .as_array()
            .expect("folders array")
            .contains(&Value::String("initiatives".into())));

        let direct = state
            .rename_folder("notes", "journal")
            .expect("host rename_folder must succeed");
        assert_eq!(direct.new_relative_path, "journal");

        assert_eq!(
            state
                .plugin_rename_folder("app-base", "journal", "archive")
                .expect_err("existing folder collision")
                .code(),
            "folder_already_exists"
        );
        assert_eq!(
            state
                .plugin_rename_folder("app-base", "journal", "README")
                .expect_err("existing file collision")
                .code(),
            "target_path_is_file"
        );
        assert_eq!(
            state
                .plugin_rename_folder("app-base", "missing", "valid")
                .expect_err("missing source folder")
                .code(),
            "folder_not_found"
        );
        assert_eq!(
            state
                .plugin_rename_folder("app-base", "journal", "bad/name")
                .expect_err("invalid folder name")
                .code(),
            "invalid_folder_name"
        );
        assert_eq!(
            state
                .plugin_rename_folder("pdf", "journal", "blocked")
                .expect_err("pdf without file:write must be denied")
                .code(),
            "plugin_permission_denied"
        );

        let _ = fs::remove_dir_all(&workspace);
    }

    #[test]
    fn app_state_saves_validates_and_reopens_invalid_nom_file_until_fixed() {
        let workspace = unique_temp_vault("invalid-nom-ipc");
        let vault_dir = workspace.join("vault");
        let state = AppState::new(RuntimeMode::LocalVault);
        state
            .configure_core_plugins_dir(&repo_core_plugins_dir())
            .expect("core plugins must load");
        let snapshot = state
            .open_vault(vault_dir.to_str().expect("utf8 path"), true)
            .expect("open seeded vault");
        let target_entity = snapshot.entities[0].clone();
        let original = state
            .get_entity(&target_entity.id)
            .expect("load seeded entity");

        let broken_source =
            "NOM 1.0.0\n\ndocument 4bRoKeN001 2026-12-06T00:00:00Z {\n    text b1 2026-12-06T00:00:00Z {\n        body \"unterminated\n    }\n}\n";
        let validation = state
            .validate_raw_nom(Some(&original.relative_path), broken_source)
            .expect("validate_raw_nom must succeed");
        assert!(!validation.valid);
        let diag = validation
            .diagnostic
            .expect("broken source must report diagnostic");
        assert_eq!(diag.start_line, 5);

        let saved_invalid = state
            .save_raw_nom_file(&original.relative_path, broken_source)
            .expect("saving faulty .nom must succeed");
        let saved_json =
            serde_json::to_value(&saved_invalid).expect("serialize RawNomSaveResultDto");
        assert_eq!(saved_json["status"], Value::String("invalid".into()));
        assert_eq!(saved_json["diagnostic"]["startLine"], Value::from(5));

        let reopened = state
            .open_vault_file(&original.relative_path, None)
            .expect("opening broken .nom must return InvalidNom");
        let reopened_json = serde_json::to_value(&reopened).expect("serialize OpenedVaultFileDto");
        assert_eq!(reopened_json["kind"], Value::String("invalid_nom".into()));
        assert_eq!(reopened_json["rawNom"], Value::String(broken_source.into()));

        let recovered = state
            .save_raw_nom_file(&original.relative_path, &original.raw_nom)
            .expect("saving repaired .nom must succeed");
        let recovered_json = serde_json::to_value(&recovered).expect("serialize recovered result");
        assert_eq!(recovered_json["status"], Value::String("valid".into()));
        assert_eq!(
            recovered_json["detail"]["file"]["entity"]["id"],
            Value::String(original.file.entity.id)
        );

        let _ = fs::remove_dir_all(&workspace);
    }

    #[cfg(not(target_os = "android"))]
    #[test]
    fn app_state_enforces_host_permission_approval_capabilities_and_watch_cleanup() {
        use stratomicon_core::CoreEvent;

        let root = unique_temp_vault("appstate-perm");
        let vault_dir = root.join("vault");
        let watched_dir = root.join("watched");
        fs::create_dir_all(&watched_dir).expect("create watched dir");
        let plugin_dir = vault_dir
            .join(".stratomicon")
            .join("plugins")
            .join("files-host");
        fs::create_dir_all(plugin_dir.join("ui")).expect("create plugin dir");
        fs::write(
            plugin_dir.join("plugin.nom"),
            "NOM 1.0.0\n\nplugin 7fIlEsHo02 2026-12-06T00:00:00Z {\n    plugin_spec 0.3.0\n    id files-host\n    name \"Files Host\"\n    version 0.1.0\n    origin external\n    permissions system_fs:read system_fs:write\n}\n",
        )
        .expect("write plugin.nom");

        let state = AppState::new(RuntimeMode::LocalVault);
        let _ = state
            .configure_config_path(&root.join("config.nom"))
            .expect("configure config.nom");
        let _ = state
            .open_vault(vault_dir.to_str().expect("utf8 vault"), false)
            .expect("open vault");
        let _ = state
            .set_allow_external_plugins(true)
            .expect("allow external");

        let unapproved_caps = state
            .plugin_system_fs_capabilities("files-host")
            .expect("capabilities must not throw");
        assert!(!unapproved_caps.can_read);
        assert!(!unapproved_caps.can_write);
        assert!(state
            .require_plugin_host_permission("files-host", PluginPermission::SystemFsRead)
            .is_err());

        let approved = state
            .set_plugin_host_permissions("files-host", &["system_fs:write".to_owned()])
            .expect("approve system_fs:write");
        assert!(approved
            .approved_host_permissions
            .contains(&"system_fs:read"));
        assert!(approved
            .approved_host_permissions
            .contains(&"system_fs:write"));

        let approved_caps = state
            .plugin_system_fs_capabilities("files-host")
            .expect("approved capabilities");
        assert!(approved_caps.can_read);
        assert!(approved_caps.can_write);
        assert!(!approved_caps.can_trash);
        assert!(!approved_caps.can_open_terminal);

        let captured = Arc::new(Mutex::new(Vec::<String>::new()));
        let captured_clone = Arc::clone(&captured);
        let _sub_id = state
            .subscribe_core_events(Arc::new(move |envelope| {
                if let CoreEvent::SystemFsChanged { watch_id, .. } = &envelope.event {
                    if let Ok(mut list) = captured_clone.lock() {
                        list.push(watch_id.clone());
                    }
                }
            }))
            .expect("subscribe core events");

        let watch_id = state
            .plugin_system_fs_watch_directory(
                "files-host",
                watched_dir.to_str().expect("utf8 watched"),
            )
            .expect("start watch");
        fs::write(watched_dir.join("ping.txt"), "hi").expect("write watched file");

        let mut received = false;
        for _ in 0..40 {
            if captured
                .lock()
                .expect("lock captured")
                .iter()
                .any(|id| id == &watch_id)
            {
                received = true;
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(25));
        }
        assert!(
            received,
            "directory watcher must emit SystemFsChanged event"
        );

        let _ = state
            .set_plugin_host_permissions("files-host", &[])
            .expect("revoke host permissions");
        let after_revoke_caps = state
            .plugin_system_fs_capabilities("files-host")
            .expect("post-revoke capabilities");
        assert!(!after_revoke_caps.can_read);

        let _ = fs::remove_dir_all(&root);
    }
}
