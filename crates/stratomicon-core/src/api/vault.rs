// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Vault lifecycle, registry management, and runtime status methods on [`CoreApi`].

use std::fs;
use std::path::{Path, PathBuf};

use stratomicon_library::is_valid_entity_id;
use stratomicon_plugin::PluginOrigin;

use crate::api::workspace_state::resolve_workspace_state_load_quota;
use crate::api::{CoreApi, RuntimeStatus, LOGS_SUBDIRECTORY, VAULTS_LOCAL_SUBDIRECTORY};
use crate::config::{delete_regular_config_file, CONFIG_FILE_NAME};
use crate::error::CoreError;
use crate::events::CoreEvent;
use crate::logging::{LogLevel, LogSource, LogSubsystem};
use crate::runtime::{
    CoreVaultPhase, VaultPath, EXTERNAL_PLUGINS_SUBDIRECTORY, INTERNAL_METADATA_DIRECTORY,
};
use crate::storage::vault::registry::{
    self, VaultEntry, VaultMutationResult, VaultRegistrySnapshot,
};
use crate::storage::vault::{ensure_vault_directories, VaultService, VaultSnapshot};
use crate::workspace_state::{
    delete_workspace_state_file, WorkspaceStateLoadOutcome, WORKSPACE_STATE_FILE_NAME,
};

/// Summary returned by [`CoreApi::trim_memory`] reporting reclaimed runtime cache resources.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct MemoryTrimReport {
    /// Number of compiled WASM modules evicted from the LRU module cache.
    pub cleared_wasm_modules: usize,
    /// True when an open vault's `SQLite` index ran `wal_checkpoint(PASSIVE)` and `shrink_memory`.
    pub trimmed_index: bool,
}

impl CoreApi {
    /// Cleanly unloads the currently active vault and all vault-scoped subsystems (`SQLite` index,
    /// external plugins, logger vault context, and session path), transitioning to [`CoreVaultPhase::Closed`].
    ///
    /// Returns `true` when an open vault was unloaded and `false` when no vault was open.
    pub fn close_vault(&mut self) -> bool {
        let Some(previous_path) = self
            .vault
            .as_ref()
            .map(|service| service.vault_path().as_str().to_owned())
        else {
            if self.session.vault_phase() == CoreVaultPhase::PathConfigured {
                self.session.clear_vault_path();
            }
            return false;
        };

        self.emit_event(CoreEvent::VaultClosing {
            vault_path: previous_path.clone(),
        });

        let had_external_plugins = self.plugins.has_origin(PluginOrigin::External);
        self.plugins.clear_origin(PluginOrigin::External);
        self.vault = None;
        self.config.detach_vault_local();
        let policy_changed = self.sync_plugins_policy_from_config();
        if had_external_plugins || policy_changed {
            self.sync_active_rulesets_from_plugins();
        }
        self.workspace_state.detach_vault();
        self.session.mark_vault_closed();
        self.logger.set_vault_context(None);

        self.record_log_lazy(
            LogLevel::Info,
            &LogSource::CoreSubsystem(LogSubsystem::Core),
            "vault.close",
            None,
            |_| {},
        );
        self.emit_event(CoreEvent::VaultClosed {
            previous_vault_path: previous_path,
        });
        if had_external_plugins || policy_changed {
            self.emit_event(CoreEvent::PluginsChanged);
        }
        true
    }

    /// Creates a new local vault directory under `parent_path`, opens it, and registers it in `config.nom`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the parent path or vault name is invalid, the target directory
    /// already exists, vault capacity is reached, or initialization fails.
    pub fn create_vault(
        &mut self,
        parent_path: &str,
        vault_name: &str,
        seed_if_empty: bool,
    ) -> Result<VaultMutationResult, CoreError> {
        let validated_parent = VaultPath::parse(parent_path)?;
        let validated_name = registry::validate_vault_name(vault_name)?;
        let target_vault_path = registry::join_parent_and_name(&validated_parent, &validated_name)?;
        let target_fs_path = PathBuf::from(target_vault_path.as_str());
        if target_fs_path.exists() {
            return Err(CoreError::TargetPathExists);
        }

        let snapshot = self.open_vault(target_vault_path.as_str(), seed_if_empty)?;
        let registry = self.list_vaults();
        let vault = registry
            .vaults
            .iter()
            .find(|entry| registry::is_same_vault_path(&entry.path, &snapshot.vault_path))
            .cloned()
            .ok_or(CoreError::VaultNotFound)?;

        Ok(VaultMutationResult {
            active_vault_changed: true,
            registry,
            snapshot: Some(snapshot),
            vault,
        })
    }

    /// Returns a snapshot of core runtime metadata, health, and active vault configuration.
    #[must_use]
    pub fn get_runtime_status(&self) -> RuntimeStatus {
        RuntimeStatus::from_session(&self.session, self.events.current_seq())
    }

    /// Lists all known registered vaults from `config.nom` together with the active selection.
    #[must_use]
    pub fn list_vaults(&self) -> VaultRegistrySnapshot {
        let open_path = self
            .vault
            .as_ref()
            .map(|service| service.vault_path().as_str());
        registry::read_registry_from_config(&self.config, open_path)
    }

    /// Moves a registered vault directory into `new_parent_path` while preserving its stable vault ID.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the vault is unknown, the destination is invalid, missing, inside
    /// the vault itself, already occupied, or moving fails.
    pub fn move_vault(
        &mut self,
        vault_id: &str,
        new_parent_path: &str,
    ) -> Result<VaultMutationResult, CoreError> {
        let (registry_snapshot, entry) = self.find_registered_vault_with_snapshot(vault_id)?;
        let validated_parent = VaultPath::parse(new_parent_path)?;
        let destination_parent = PathBuf::from(validated_parent.as_str());
        if !destination_parent.is_dir() {
            return Err(CoreError::VaultNotFound);
        }
        if registry::is_same_or_descendant_path(validated_parent.as_str(), &entry.path) {
            return Err(CoreError::VaultMoveIntoSelf);
        }
        let target_vault_path = registry::join_parent_and_name(&validated_parent, &entry.name)?;
        self.relocate_registered_vault(registry_snapshot, entry, &target_vault_path, "vault.move")
    }

    /// Opens an existing local directory as a vault without creating missing directories or seeding starter files.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::VaultNotFound`] when the directory does not exist, or [`CoreError`] on path/index failure.
    pub fn open_existing_vault(&mut self, raw_path: &str) -> Result<VaultSnapshot, CoreError> {
        let validated = VaultPath::parse(raw_path)?;
        if !Path::new(validated.as_str()).is_dir() {
            return Err(CoreError::VaultNotFound);
        }
        self.open_vault(validated.as_str(), false)
    }

    /// Opens a local vault directory, optionally seeding starter `.nom` files when empty,
    /// cleanly unloading any previously active vault before loading the target vault and its
    /// external plugins from `<vault>/.stratomicon/plugins/`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when path validation fails (leaving any currently open vault intact)
    /// or when vault initialization fails.
    pub fn open_vault(
        &mut self,
        raw_path: &str,
        seed_if_empty: bool,
    ) -> Result<VaultSnapshot, CoreError> {
        let validated = VaultPath::parse(raw_path)?;
        let _ = self.close_vault();

        let root_directory = PathBuf::from(validated.as_str());
        ensure_vault_directories(&root_directory)?;
        let internal_dir = root_directory.join(INTERNAL_METADATA_DIRECTORY);
        let external_plugins_dir = internal_dir.join(EXTERNAL_PLUGINS_SUBDIRECTORY);
        let vault_config_path = internal_dir.join(CONFIG_FILE_NAME);

        self.config.attach_default_if_unset(&vault_config_path)?;
        let registered = registry::register_active_vault(&mut self.config, validated.as_str())?;
        if !self.has_explicit_log_directory {
            let log_root = self
                .config
                .config_path()
                .and_then(Path::parent)
                .unwrap_or(internal_dir.as_path());
            self.logger
                .configure_directory(&log_root.join(LOGS_SUBDIRECTORY));
        }
        self.logger.set_vault_context(Some(validated.as_str()));
        self.sync_logger_from_config();
        self.attach_vault_local_config(&registered.id);

        self.plugins.clear_origin(PluginOrigin::External);
        let external_count = match self
            .plugins
            .load_external_plugins_dir(&external_plugins_dir)
        {
            Ok(count) => count,
            Err(error) => {
                self.rollback_failed_vault_open();
                return Err(error.into());
            }
        };
        let _ = self.sync_plugins_policy_from_config();
        self.sync_active_rulesets_from_plugins();

        let seeds = if seed_if_empty {
            self.plugins.read_active_core_vault_seeds()?
        } else {
            Vec::new()
        };
        let service = match VaultService::open(validated.as_str(), &seeds, &self.rulesets) {
            Ok(opened) => opened,
            Err(error) => {
                self.rollback_failed_vault_open();
                return Err(error);
            }
        };
        let snapshot = service.snapshot()?;
        let opened_vault_path = service.vault_path().clone();

        self.vault = Some(service);
        self.attach_vault_workspace_state(&registered.id);
        self.session.mark_vault_open(opened_vault_path);

        self.record_log_lazy(
            LogLevel::Info,
            &LogSource::CoreSubsystem(LogSubsystem::Core),
            "vault.open",
            None,
            |fields| {
                fields.insert(
                    "entities".to_owned(),
                    snapshot.stats.entity_count.to_string(),
                );
                fields.insert("files".to_owned(), snapshot.files.len().to_string());
                fields.insert("external_plugins".to_owned(), external_count.to_string());
            },
        );
        self.emit_event(CoreEvent::VaultOpened {
            stats: snapshot.stats.clone(),
            vault_id: Some(registered.id),
            vault_path: snapshot.vault_path.clone(),
        });
        self.emit_event(CoreEvent::VaultRegistryChanged);
        self.emit_event(CoreEvent::PluginsChanged);
        Ok(snapshot)
    }

    /// Returns the persisted active vault path when one is registered and still exists on disk.
    #[must_use]
    pub fn preferred_startup_vault_path(&self) -> Option<String> {
        let registry = self.list_vaults();
        let active_id = registry.active_vault_id.as_deref()?;
        registry
            .vaults
            .into_iter()
            .find(|entry| entry.id == active_id && Path::new(&entry.path).is_dir())
            .map(|entry| entry.path)
    }

    /// Removes `vault_id` from the saved vault list in `config.nom` without deleting files on disk.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::VaultNotFound`] when `vault_id` is absent or persistence fails.
    pub fn remove_vault_from_list(
        &mut self,
        vault_id: &str,
    ) -> Result<VaultRegistrySnapshot, CoreError> {
        let open_path = self
            .vault
            .as_ref()
            .map(|service| service.vault_path().as_str().to_owned());
        let snapshot =
            registry::remove_vault_entry(&mut self.config, vault_id, open_path.as_deref())?;
        if self.workspace_state.active_vault_id() == Some(vault_id) {
            self.workspace_state.detach_vault();
        }
        if self.config.vault_local_id() == Some(vault_id) {
            self.config.detach_vault_local();
        }
        self.cleanup_removed_vault_local_storage(vault_id);
        self.emit_event(CoreEvent::VaultRegistryChanged);
        Ok(snapshot)
    }

    /// Renames a registered vault folder on disk while preserving its stable vault ID.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the vault is missing, `new_name` is invalid, target exists, or rename fails.
    pub fn rename_vault(
        &mut self,
        vault_id: &str,
        new_name: &str,
    ) -> Result<VaultMutationResult, CoreError> {
        let (registry_snapshot, entry) = self.find_registered_vault_with_snapshot(vault_id)?;
        let validated_name = registry::validate_vault_name(new_name)?;
        let target_vault_path = if entry.parent_path.is_empty() {
            VaultPath::parse(&validated_name)?
        } else if entry.parent_path == "/" {
            VaultPath::parse(&format!("/{validated_name}"))?
        } else {
            let parent = VaultPath::parse(&entry.parent_path)?;
            registry::join_parent_and_name(&parent, &validated_name)?
        };
        self.relocate_registered_vault(registry_snapshot, entry, &target_vault_path, "vault.rename")
    }

    /// Resolves and verifies the on-disk directory path of a registered vault for OS explorer reveal.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::VaultNotFound`] when the vault ID or its directory is missing.
    pub fn resolve_vault_directory_path(&self, vault_id: &str) -> Result<PathBuf, CoreError> {
        let (_, entry) = self.find_registered_vault_with_snapshot(vault_id)?;
        let directory = PathBuf::from(&entry.path);
        if !directory.is_dir() {
            return Err(CoreError::VaultNotFound);
        }
        Ok(directory)
    }

    /// Validates and updates the configured vault path without opening files on disk.
    ///
    /// If a different vault is currently open, it is cleanly unloaded via [`Self::close_vault`] so
    /// subsequent vault calls cannot operate against stale files or plugins.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when `raw_path` fails validation, leaving current state unchanged.
    pub fn set_vault_path(&mut self, raw_path: &str) -> Result<RuntimeStatus, CoreError> {
        let validated = VaultPath::parse(raw_path)?;
        let matches_open_vault = self.vault.as_ref().is_some_and(|service| {
            registry::is_same_vault_path(service.vault_path().as_str(), validated.as_str())
        });
        if matches_open_vault {
            return Ok(self.get_runtime_status());
        }
        let _ = self.close_vault();
        let _ = self.session.configure_vault_path(validated.as_str())?;
        Ok(self.get_runtime_status())
    }

    /// Releases reclaimable runtime caches (compiled WASM LRU cache and `SQLite` index page cache)
    /// while keeping the open vault and plugin registry active.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the open vault's `SQLite` index fails to run memory trim pragmas.
    pub fn trim_memory(&mut self) -> Result<MemoryTrimReport, CoreError> {
        let cleared_wasm_modules = self.plugins.cached_wasm_module_count();
        self.plugins.clear_wasm_cache();
        let trimmed_index = if let Some(vault) = self.vault.as_mut() {
            vault.trim_index_memory()?;
            true
        } else {
            false
        };
        self.record_log_lazy(
            LogLevel::Debug,
            &LogSource::CoreSubsystem(LogSubsystem::Core),
            "runtime.memory.trimmed",
            None,
            |fields| {
                fields.insert(
                    "cleared_wasm_modules".to_owned(),
                    cleared_wasm_modules.to_string(),
                );
                fields.insert("trimmed_index".to_owned(), trimmed_index.to_string());
            },
        );
        Ok(MemoryTrimReport {
            cleared_wasm_modules,
            trimmed_index,
        })
    }

    /// Returns the monotonic vault lifecycle epoch counter.
    #[must_use]
    pub const fn vault_epoch(&self) -> u64 {
        self.session.vault_epoch()
    }

    /// Returns the explicit lifecycle phase of the single-vault state machine.
    #[must_use]
    pub const fn vault_phase(&self) -> CoreVaultPhase {
        self.session.vault_phase()
    }

    /// Reads the known-vault registry once and returns `(snapshot, matching_entry)`.
    fn find_registered_vault_with_snapshot(
        &self,
        vault_id: &str,
    ) -> Result<(VaultRegistrySnapshot, VaultEntry), CoreError> {
        let registry_snapshot = self.list_vaults();
        let entry = registry_snapshot
            .vaults
            .iter()
            .find(|candidate| candidate.id == vault_id)
            .cloned()
            .ok_or(CoreError::VaultNotFound)?;
        Ok((registry_snapshot, entry))
    }

    /// Relocates a registered vault directory on disk (rename or move), reopening it cleanly if active.
    fn relocate_registered_vault(
        &mut self,
        initial_registry: VaultRegistrySnapshot,
        entry: VaultEntry,
        target_vault_path: &VaultPath,
        log_event_name: &str,
    ) -> Result<VaultMutationResult, CoreError> {
        let target_str = target_vault_path.as_str();
        if registry::is_same_vault_path(&entry.path, target_str) {
            return Ok(VaultMutationResult {
                active_vault_changed: false,
                registry: initial_registry,
                snapshot: None,
                vault: entry,
            });
        }

        let source_dir = PathBuf::from(&entry.path);
        let target_dir = PathBuf::from(target_str);
        if !source_dir.is_dir() {
            return Err(CoreError::VaultNotFound);
        }
        if target_dir.exists() {
            return Err(CoreError::TargetPathExists);
        }

        let is_active = self.vault.as_ref().is_some_and(|service| {
            registry::is_same_vault_path(service.vault_path().as_str(), &entry.path)
        });
        if is_active {
            let _ = self.close_vault();
        }

        if let Err(move_error) = registry::move_directory_with_fallback(&source_dir, &target_dir) {
            if is_active {
                let _ = self.reopen_moved_active_vault(&entry.path, Some(entry.id.clone()));
            }
            return Err(move_error);
        }

        self.config
            .remap_config_path_prefix(&source_dir, &target_dir);
        let open_path_after = if is_active {
            Some(target_str.to_owned())
        } else {
            self.vault
                .as_ref()
                .map(|service| service.vault_path().as_str().to_owned())
        };
        let (updated_entry, refreshed_registry) = registry::update_vault_entry_path(
            &mut self.config,
            &entry.id,
            target_str,
            open_path_after.as_deref(),
        )?;

        let snapshot = if is_active {
            Some(self.reopen_moved_active_vault(target_str, Some(updated_entry.id.clone()))?)
        } else {
            None
        };

        self.record_log_lazy(
            LogLevel::Info,
            &LogSource::CoreSubsystem(LogSubsystem::Core),
            log_event_name,
            None,
            |fields| {
                fields.insert("vault_id".to_owned(), updated_entry.id.clone());
            },
        );
        self.emit_event(CoreEvent::VaultRegistryChanged);

        Ok(VaultMutationResult {
            active_vault_changed: is_active,
            registry: refreshed_registry,
            snapshot,
            vault: updated_entry,
        })
    }

    /// Reopens a relocated active vault and refreshes session, logger, `vault_local`, and external plugins state.
    fn reopen_moved_active_vault(
        &mut self,
        new_vault_path: &str,
        vault_id: Option<String>,
    ) -> Result<VaultSnapshot, CoreError> {
        let validated = VaultPath::parse(new_vault_path)?;
        let root_directory = PathBuf::from(validated.as_str());
        ensure_vault_directories(&root_directory)?;
        let internal_dir = root_directory.join(INTERNAL_METADATA_DIRECTORY);
        let external_plugins_dir = internal_dir.join(EXTERNAL_PLUGINS_SUBDIRECTORY);

        if !self.has_explicit_log_directory {
            let log_root = self
                .config
                .config_path()
                .and_then(Path::parent)
                .unwrap_or(internal_dir.as_path());
            self.logger
                .configure_directory(&log_root.join(LOGS_SUBDIRECTORY));
        }
        self.logger.set_vault_context(Some(validated.as_str()));
        if let Some(ref id) = vault_id {
            self.attach_vault_local_config(id);
        }

        self.plugins.clear_origin(PluginOrigin::External);
        if let Err(error) = self
            .plugins
            .load_external_plugins_dir(&external_plugins_dir)
        {
            self.rollback_failed_vault_open();
            return Err(error.into());
        }
        let _ = self.sync_plugins_policy_from_config();
        self.sync_active_rulesets_from_plugins();

        let service = match VaultService::open(validated.as_str(), &[], &self.rulesets) {
            Ok(opened) => opened,
            Err(error) => {
                self.rollback_failed_vault_open();
                return Err(error);
            }
        };
        let snapshot = service.snapshot()?;
        let opened_vault_path = service.vault_path().clone();
        self.logger
            .set_vault_context(Some(opened_vault_path.as_str()));
        self.vault = Some(service);
        if let Some(ref id) = vault_id {
            self.attach_vault_workspace_state(id);
        }
        self.session.mark_vault_open(opened_vault_path);
        self.emit_event(CoreEvent::VaultOpened {
            stats: snapshot.stats.clone(),
            vault_id,
            vault_path: snapshot.vault_path.clone(),
        });
        self.emit_event(CoreEvent::PluginsChanged);
        Ok(snapshot)
    }

    /// Attaches per-vault `vault_local` `config.nom` fault-tolerantly before plugin and ruleset sync.
    fn attach_vault_local_config(&mut self, vault_id: &str) {
        let local_dir = self.resolve_vault_local_dir(vault_id);
        let local_config_path = local_dir.as_ref().map(|dir| dir.join(CONFIG_FILE_NAME));
        if let Some(reason) = self.config.attach_vault_local(vault_id, local_config_path) {
            self.record_log_lazy(
                LogLevel::Warn,
                &LogSource::CoreSubsystem(LogSubsystem::Core),
                "config.vault_local.load_failed",
                None,
                |fields| {
                    fields.insert("reason".to_owned(), reason.to_owned());
                    fields.insert("vault_id".to_owned(), vault_id.to_owned());
                },
            );
        }
    }

    /// Attaches disposable per-vault `workspace_state.json` fault-tolerantly after vault open.
    fn attach_vault_workspace_state(&mut self, vault_id: &str) {
        let local_dir = self.resolve_vault_local_dir(vault_id);
        let state_path = local_dir
            .as_ref()
            .map(|dir| dir.join(WORKSPACE_STATE_FILE_NAME));
        let restore_enabled = self.is_workspace_state_enabled();
        let plugins = &self.plugins;
        match self.workspace_state.attach_vault(
            vault_id,
            state_path,
            restore_enabled,
            &|plugin_id| resolve_workspace_state_load_quota(plugins, plugin_id),
        ) {
            WorkspaceStateLoadOutcome::Empty => {}
            WorkspaceStateLoadOutcome::Loaded {
                dropped_entries,
                plugin_count,
            } => {
                if !dropped_entries.is_empty() {
                    self.record_log_lazy(
                        LogLevel::Warn,
                        &LogSource::CoreSubsystem(LogSubsystem::Core),
                        "workspace_state.entries_dropped",
                        None,
                        |fields| {
                            fields.insert("dropped".to_owned(), dropped_entries.join(","));
                            fields.insert("vault_id".to_owned(), vault_id.to_owned());
                        },
                    );
                }
                self.record_log_lazy(
                    LogLevel::Debug,
                    &LogSource::CoreSubsystem(LogSubsystem::Core),
                    "workspace_state.loaded",
                    None,
                    |fields| {
                        fields.insert("plugin_count".to_owned(), plugin_count.to_string());
                        fields.insert("vault_id".to_owned(), vault_id.to_owned());
                    },
                );
            }
            WorkspaceStateLoadOutcome::Corrupt { reason } => {
                self.record_log_lazy(
                    LogLevel::Warn,
                    &LogSource::CoreSubsystem(LogSubsystem::Core),
                    "workspace_state.load_failed",
                    None,
                    |fields| {
                        fields.insert("reason".to_owned(), reason.to_owned());
                        fields.insert("vault_id".to_owned(), vault_id.to_owned());
                    },
                );
            }
        }
    }

    /// Cleans up partial external plugin, `vault_local`, ruleset, and logger state after a failed vault open.
    fn rollback_failed_vault_open(&mut self) {
        self.plugins.clear_origin(PluginOrigin::External);
        self.config.detach_vault_local();
        let _ = self.sync_plugins_policy_from_config();
        self.sync_active_rulesets_from_plugins();
        self.logger.set_vault_context(None);
    }

    /// Best-effort deletes disposable device-local `workspace_state.json` and `vault_local` `config.nom`
    /// when a vault is removed from the known-vault registry.
    fn cleanup_removed_vault_local_storage(&mut self, vault_id: &str) {
        let Some(local_dir) = self.resolve_vault_local_dir(vault_id) else {
            return;
        };
        if let Err(error) = delete_workspace_state_file(&local_dir.join(WORKSPACE_STATE_FILE_NAME))
        {
            self.record_log_lazy(
                LogLevel::Warn,
                &LogSource::CoreSubsystem(LogSubsystem::Core),
                "workspace_state.cleanup_failed",
                None,
                |fields| {
                    fields.insert("error_code".to_owned(), error.code().to_owned());
                    fields.insert("vault_id".to_owned(), vault_id.to_owned());
                },
            );
        }
        if let Err(error) = delete_regular_config_file(&local_dir.join(CONFIG_FILE_NAME)) {
            self.record_log_lazy(
                LogLevel::Warn,
                &LogSource::CoreSubsystem(LogSubsystem::Core),
                "config.vault_local.cleanup_failed",
                None,
                |fields| {
                    fields.insert("error_code".to_owned(), error.code().to_owned());
                    fields.insert("vault_id".to_owned(), vault_id.to_owned());
                },
            );
        }
        let _ = fs::remove_dir(&local_dir);
    }

    /// Resolves `<state_root>/vaults/<vault_id>` for a validated 10-character Base62 `vault_id`.
    fn resolve_vault_local_dir(&self, vault_id: &str) -> Option<PathBuf> {
        if !is_valid_entity_id(vault_id) {
            return None;
        }
        let parent = self.config.config_path()?.parent()?;
        Some(parent.join(VAULTS_LOCAL_SUBDIRECTORY).join(vault_id))
    }
}
