// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Tauri IPC state management, serializable responses, and sanitized boundary errors.

use std::collections::BTreeMap;
use std::error::Error;
use std::fmt::{Display, Formatter, Result as FmtResult};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};

use serde::ser::Serializer;
use serde::Serialize;
use serde_json::Value as JsonValue;
use stratomicon_core::{
    ConfigScope, CoreApi, CoreError, CorePluginLoadReport, CorePluginWhitelist,
    CreateDocumentRequest, DocumentFilter, EventCallback, EventSubscriptionId, LogLevel,
    LogSubsystem, MutationSource, NomDocument, ResolvedSyncRules, RuntimeMode,
    DEFAULT_SERVER_BIND_ADDRESS,
};

use crate::dto::{
    config_section_to_json, config_value_to_json, json_to_config_value, ConfigScopeDto,
    ConfigSnapshotDto, CreateDocumentRequestDto, DocumentDetailDto, DocumentFilterDto,
    DocumentSummaryDto, FileHandlerPreferenceDto, IndexStatsDto, LogRecordResponseDto,
    LogSnapshotDto, MovedVaultFileDto, NomDocumentDto, OpenedVaultFileDto, PluginDescriptorDto,
    RawNomSaveResultDto, RawNomValidationDto, RawTextFileDetailDto, RenamedFolderDto,
    RuntimeStatusDto, VaultBinaryFileDto, VaultFileEntryDto, VaultMutationResultDto,
    VaultRegistrySnapshotDto, VaultSnapshotDto,
};
use crate::server_manager::{build_server_status, EmbeddedServerManager, EmbeddedServerStatusDto};

/// Thread-safe application state delegating all core operations to [`CoreApi`].
pub struct AppState {
    core: Arc<Mutex<CoreApi>>,
    server: Mutex<EmbeddedServerManager>,
}

impl AppState {
    /// Creates a new managed application state backed by `stratomicon-core`'s [`CoreApi`].
    #[must_use]
    pub fn new(mode: RuntimeMode) -> Self {
        Self {
            core: Arc::new(Mutex::new(CoreApi::new(mode))),
            server: Mutex::new(EmbeddedServerManager::new()),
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
        let status = core.with_mutation_source(MutationSource::Ui, |api| {
            let _ = api.close_vault();
            api.get_runtime_status()
        });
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

    /// Creates a new `.nom` document in the open vault and returns its resolved detail view.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when no vault is open, the request is invalid, or persistence fails.
    pub fn create_document(
        &self,
        request_dto: CreateDocumentRequestDto,
    ) -> Result<DocumentDetailDto, IpcError> {
        let request = CreateDocumentRequest::try_from(request_dto)?;
        let mut core = self.lock_core()?;
        let detail =
            core.with_mutation_source(MutationSource::Ui, |api| api.create_document(&request))?;
        Ok(DocumentDetailDto::from(detail))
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

    /// Deletes a `.nom` document from disk and returns refreshed index statistics.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when no vault is open, the document is missing, or deletion fails.
    pub fn delete_document(&self, document_id: &str) -> Result<IndexStatsDto, IpcError> {
        let mut core = self.lock_core()?;
        let stats =
            core.with_mutation_source(MutationSource::Ui, |api| api.delete_document(document_id))?;
        Ok(IndexStatsDto::from(stats))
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

    /// Loads one document together with live backlinks, outgoing links, and evaluated query blocks.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when no vault is open or the document cannot be loaded.
    pub fn get_document(&self, document_id: &str) -> Result<DocumentDetailDto, IpcError> {
        let core = self.lock_core()?;
        let detail = core.get_document(document_id)?;
        Ok(DocumentDetailDto::from(detail))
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

    /// Lists or searches indexed documents matching `filter_dto`.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when no vault is open or filtering fails.
    pub fn list_documents(
        &self,
        filter_dto: DocumentFilterDto,
    ) -> Result<Vec<DocumentSummaryDto>, IpcError> {
        let filter = DocumentFilter::try_from(filter_dto)?;
        let core = self.lock_core()?;
        let summaries = core.list_documents(&filter)?;
        Ok(summaries
            .into_iter()
            .map(DocumentSummaryDto::from)
            .collect())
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
        let level =
            LogLevel::from_str_name(level_raw).ok_or(CoreError::ConfigInvalidValue { line: 1 })?;
        let subsystem = LogSubsystem::from_str_name(subsystem_raw)
            .ok_or(CoreError::ConfigInvalidValue { line: 1 })?;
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
        let should_auto_start = {
            let core = self.lock_core()?;
            core.get_config()
                .document
                .get_bool(&ConfigScope::Module("server".to_owned()), "auto_start")
                .unwrap_or(false)
        };
        if should_auto_start {
            Ok(Some(self.start_server()?))
        } else {
            Ok(None)
        }
    }

    /// Moves or renames a `.nom` file on disk while preserving its stable document ID.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when no vault is open, the path is unsafe, or moving fails.
    pub fn move_document(
        &self,
        document_id: &str,
        new_relative_path: &str,
    ) -> Result<DocumentDetailDto, IpcError> {
        let mut core = self.lock_core()?;
        let detail = core.with_mutation_source(MutationSource::Ui, |api| {
            api.move_document(document_id, new_relative_path)
        })?;
        Ok(DocumentDetailDto::from(detail))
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
        let level =
            LogLevel::from_str_name(level_raw).ok_or(CoreError::ConfigInvalidValue { line: 1 })?;
        let mut core = self.lock_core()?;
        let recorded = core.plugin_log_event(plugin_id, level, event, fields, message)?;
        Ok(LogRecordResponseDto { recorded })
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

    /// Removes one config option inside `plugin_id`'s own plugin scope (`config:write`).
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when permission, scope isolation, or persistence fails.
    pub fn plugin_remove_config_option(
        &self,
        plugin_id: &str,
        key: &str,
    ) -> Result<JsonValue, IpcError> {
        let scope = ConfigScope::plugin(plugin_id)?;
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

    /// Saves a structured `.nom` document to disk and updates the `SQLite` index.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when validation, serialization, or disk persistence fails.
    pub fn save_document(
        &self,
        document_dto: NomDocumentDto,
    ) -> Result<DocumentDetailDto, IpcError> {
        let document = NomDocument::try_from(document_dto)?;
        let mut core = self.lock_core()?;
        let detail =
            core.with_mutation_source(MutationSource::Ui, |api| api.save_document(&document))?;
        Ok(DocumentDetailDto::from(detail))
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

    /// Parses and saves raw `.nom` text directly, preserving document identity.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] on syntax errors, mismatched IDs, or disk persistence failures.
    pub fn save_raw_nom(
        &self,
        document_id: &str,
        raw_source: &str,
    ) -> Result<DocumentDetailDto, IpcError> {
        let mut core = self.lock_core()?;
        let detail = core.with_mutation_source(MutationSource::Ui, |api| {
            api.save_raw_nom(document_id, raw_source)
        })?;
        Ok(DocumentDetailDto::from(detail))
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

/// Typed boundary error returned by Tauri IPC commands with sanitized JSON serialization.
#[derive(Debug)]
pub enum IpcError {
    /// Core domain validation, parsing, or storage failure.
    Core(CoreError),
    /// Launching the operating system default application failed.
    ExternalOpenFailed,
    /// Opening files in external system applications is unsupported on this platform.
    ExternalOpenUnsupported,
    /// Native OS file chooser dialog is unavailable on this system.
    FilePickerUnavailable,
    /// Native OS folder selection dialog is unavailable on this system.
    FolderPickerUnavailable,
    /// Configured `server.bind_address` is not a valid IP:port socket address.
    InvalidServerBindAddress,
    /// Starting the embedded desktop server failed (for example port already in use).
    ServerStartFailed,
    /// Embedded HTTP/MCP server is disabled on mobile devices (Android).
    ServerUnavailableOnMobile,
    /// Managed application state could not be locked.
    StateUnavailable,
}

impl IpcError {
    /// Returns a stable machine-readable error code safe to expose to the frontend.
    #[must_use]
    pub const fn code(&self) -> &'static str {
        match self {
            Self::Core(error) => error.code(),
            Self::ExternalOpenFailed => "external_open_failed",
            Self::ExternalOpenUnsupported => "external_open_unsupported",
            Self::FilePickerUnavailable => "file_picker_unavailable",
            Self::FolderPickerUnavailable => "folder_picker_unavailable",
            Self::InvalidServerBindAddress => "invalid_server_bind_address",
            Self::ServerStartFailed => "server_start_failed",
            Self::ServerUnavailableOnMobile => "server_unavailable_on_mobile",
            Self::StateUnavailable => "state_unavailable",
        }
    }

    /// Returns a sanitized Sentence-case message safe to expose to the frontend.
    #[must_use]
    pub const fn public_message(&self) -> &'static str {
        match self {
            Self::Core(error) => error.public_message(),
            Self::ExternalOpenFailed => "Could not open file with the default system application.",
            Self::ExternalOpenUnsupported => {
                "Opening files externally is not supported on this platform."
            }
            Self::FilePickerUnavailable => {
                "Native file chooser is unavailable on this system."
            }
            Self::FolderPickerUnavailable => {
                "Native folder picker is unavailable on this system. Enter a directory path manually."
            }
            Self::InvalidServerBindAddress => {
                "Server bind address must be a valid IP:port socket address."
            }
            Self::ServerStartFailed => {
                "Could not start the embedded HTTP and MCP server on the configured address."
            }
            Self::ServerUnavailableOnMobile => {
                "Embedded HTTP and MCP server is not available on mobile devices."
            }
            Self::StateUnavailable => "Application state is unavailable.",
        }
    }

    /// Returns a sanitized Sentence-case message including safe parse locations such as line numbers.
    #[must_use]
    pub fn sanitized_message(&self) -> String {
        match self {
            Self::Core(error) => error.to_string(),
            Self::ExternalOpenFailed
            | Self::ExternalOpenUnsupported
            | Self::FilePickerUnavailable
            | Self::FolderPickerUnavailable
            | Self::InvalidServerBindAddress
            | Self::ServerStartFailed
            | Self::ServerUnavailableOnMobile
            | Self::StateUnavailable => self.public_message().to_owned(),
        }
    }
}

impl Display for IpcError {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        formatter.write_str(&self.sanitized_message())
    }
}

impl Error for IpcError {
    fn source(&self) -> Option<&(dyn Error + 'static)> {
        match self {
            Self::Core(error) => Some(error),
            Self::ExternalOpenFailed
            | Self::ExternalOpenUnsupported
            | Self::FilePickerUnavailable
            | Self::FolderPickerUnavailable
            | Self::InvalidServerBindAddress
            | Self::ServerStartFailed
            | Self::ServerUnavailableOnMobile
            | Self::StateUnavailable => None,
        }
    }
}

impl From<CoreError> for IpcError {
    fn from(error: CoreError) -> Self {
        Self::Core(error)
    }
}

impl Serialize for IpcError {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        let payload = IpcErrorPayload {
            code: self.code(),
            message: self.sanitized_message(),
        };
        payload.serialize(serializer)
    }
}

/// Serializable runtime status snapshot returned across the IPC boundary.
pub type RuntimeStatusResponse = RuntimeStatusDto;

/// Sanitized JSON wire payload emitted when serializing [`IpcError`].
#[derive(Serialize)]
struct IpcErrorPayload {
    code: &'static str,
    message: String,
}

#[cfg(test)]
mod tests {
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

        let syntax_error = IpcError::Core(CoreError::NomUnexpectedToken { line: 7 });
        let syntax_json =
            serde_json::to_value(&syntax_error).expect("NomUnexpectedToken must serialize");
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

    #[test]
    fn app_state_executes_full_vault_crud_move_raw_and_rebuild_flow() {
        let temp_vault = unique_temp_vault("flow");
        let state = AppState::new(RuntimeMode::LocalVault);

        assert_eq!(
            state
                .list_documents(DocumentFilterDto::default())
                .expect_err("unopened vault must fail")
                .code(),
            "vault_not_open"
        );

        let snapshot = state
            .open_vault(temp_vault.to_str().expect("utf8 path"), true)
            .expect("open_vault must seed and index");
        assert!(snapshot.stats.document_count >= 6);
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
            .create_document(CreateDocumentRequestDto {
                kind: Some("note".into()),
                relative_path: Some("notes/IPC Demo.nom".into()),
                template_id: Some("tpl-task".into()),
                title: String::new(),
            })
            .expect("create_document must succeed");
        assert_eq!(created.relative_path, "notes/IPC Demo.nom");
        assert_eq!(created.title, "IPC Demo");

        let mut edited = created.document.clone();
        edited.blocks.push(crate::dto::NomBlockDto {
            id: "blk-ipc-note".into(),
            payload: crate::dto::BlockPayloadDto::Text {
                body: "Updated IPC **body** linking [[doc-welcome]]".into(),
            },
        });
        let saved = state
            .save_document(edited)
            .expect("save_document must succeed");
        assert!(saved.raw_nom.contains("Updated IPC **body**"));
        assert!(!saved.raw_nom.contains("\n    title "));

        let moved = state
            .move_document(&saved.document.id, "archive/IPC Renamed.nom")
            .expect("move_document must succeed");
        assert_eq!(moved.relative_path, "archive/IPC Renamed.nom");
        assert_eq!(moved.title, "IPC Renamed");

        let raw_saved = state
            .save_raw_nom(&moved.document.id, &moved.raw_nom)
            .expect("save_raw_nom must succeed");
        assert_eq!(raw_saved.document.id, moved.document.id);

        let rebuilt = state.rebuild_index().expect("rebuild_index must succeed");
        assert_eq!(rebuilt.document_count, snapshot.stats.document_count + 1);

        let after_delete = state
            .delete_document(&moved.document.id)
            .expect("delete_document must succeed");
        assert_eq!(after_delete.document_count, snapshot.stats.document_count);

        let task_before_template_edit = state
            .get_document("doc-task-move-test")
            .expect("starter task note must load")
            .document;
        let mut template = state
            .get_document("tpl-task")
            .expect("starter template must load")
            .document;
        template.blocks.reverse();
        let saved_template = state
            .save_document(template)
            .expect("saving reordered template over IPC must succeed");
        assert_eq!(saved_template.document.blocks[0].id, "tpl-blk-notes");

        let task_after_template_edit = state
            .get_document("doc-task-move-test")
            .expect("starter task note must stay unchanged after template edit")
            .document;
        assert_eq!(task_after_template_edit, task_before_template_edit);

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
            .configure_config_path(&config_path)
            .expect("config.nom must initialize");
        let _ = state
            .open_vault(temp_vault.to_str().expect("utf8 path"), true)
            .expect("vault must open");

        // Configure ephemeral loopback port and verify auto_start = false stays stopped
        let _ = state
            .set_config_option(
                ConfigScopeDto {
                    kind: "module".into(),
                    name: "server".into(),
                },
                "bind_address",
                &serde_json::json!("127.0.0.1:0"),
            )
            .expect("bind_address must persist to config.nom");
        assert!(state
            .maybe_auto_start_server()
            .expect("auto_start check")
            .is_none());
        assert_eq!(state.get_server_status().expect("status").state, "stopped");

        // Enable auto_start and verify embedded server starts automatically
        let _ = state
            .set_config_option(
                ConfigScopeDto {
                    kind: "module".into(),
                    name: "server".into(),
                },
                "auto_start",
                &serde_json::json!(true),
            )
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

        // Send a real MCP tools/call over TCP to create a .nom document and confirm AppState sees it live!
        let mcp_body = serde_json::json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {
                "name": "create_document",
                "arguments": {
                    "relativePath": "notes/Created via embedded MCP.nom"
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

        // Live shared CoreApi proof: AppState immediately sees the document created via HTTP MCP!
        let docs = state
            .list_documents(DocumentFilterDto {
                search_query: Some("Created via embedded MCP".into()),
                ..DocumentFilterDto::default()
            })
            .expect("AppState list_documents must succeed");
        assert_eq!(
            docs.len(),
            1,
            "document created via embedded MCP must immediately appear in AppState"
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
            "plugin \"ext-tool\" {\n    name \"External Tool\"\n    version \"0.1.0\"\n    origin \"external\"\n    permissions \"file:read\"\n}\n",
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
            .create_document(CreateDocumentRequestDto {
                kind: Some("note".to_owned()),
                relative_path: Some("notes/ui-note.nom".to_owned()),
                template_id: None,
                title: "UI Note".to_owned(),
            })
            .expect("create doc via UI IPC");
        let closed = state.close_vault().expect("close vault via UI IPC");
        assert_eq!(closed.vault_state, "closed");
        assert!(closed.vault_epoch >= 2);

        let events = observed.lock().expect("lock").clone();
        assert!(events.iter().any(|dto| {
            dto.source == "ui"
                && matches!(
                    &dto.event,
                    crate::dto::CoreEventDto::DocumentCreated { document_id, .. }
                        if document_id == &created.document.id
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
        assert_eq!(renamed_json["movedDocumentCount"], Value::from(1));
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
        let snapshot = state
            .open_vault(vault_dir.to_str().expect("utf8 path"), true)
            .expect("open seeded vault");
        let target_doc = snapshot.documents[0].clone();
        let original = state
            .get_document(&target_doc.id)
            .expect("load seeded document");

        let broken_source =
            "document \"doc-broken\" {\n  kind \"note\"\n  block \"blk-1\" text {\n    body \"unterminated\n  }\n}\n";
        let validation = state
            .validate_raw_nom(Some(&original.relative_path), broken_source)
            .expect("validate_raw_nom must succeed");
        assert!(!validation.valid);
        let diag = validation
            .diagnostic
            .expect("broken source must report diagnostic");
        assert_eq!(diag.start_line, 4);

        let saved_invalid = state
            .save_raw_nom_file(&original.relative_path, broken_source)
            .expect("saving faulty .nom must succeed");
        let saved_json =
            serde_json::to_value(&saved_invalid).expect("serialize RawNomSaveResultDto");
        assert_eq!(saved_json["status"], Value::String("invalid".into()));
        assert_eq!(saved_json["diagnostic"]["startLine"], Value::from(4));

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
            recovered_json["detail"]["document"]["id"],
            Value::String(original.document.id)
        );

        let _ = fs::remove_dir_all(&workspace);
    }
}
