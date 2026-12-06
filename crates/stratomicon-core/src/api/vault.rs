// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Vault lifecycle, registry management, and runtime status methods on [`CoreApi`].

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use stratomicon_plugin::PluginOrigin;

use crate::api::{CoreApi, RuntimeStatus, LOGS_SUBDIRECTORY};
use crate::config::CONFIG_FILE_NAME;
use crate::error::CoreError;
use crate::events::CoreEvent;
use crate::logging::{LogLevel, LogSource, LogSubsystem};
use crate::runtime::{
    CoreVaultPhase, VaultPath, EXTERNAL_PLUGINS_SUBDIRECTORY, INTERNAL_METADATA_DIRECTORY,
};
use crate::vault::{ensure_vault_directories, VaultService, VaultSnapshot};
use crate::vault_registry::{self, VaultEntry, VaultMutationResult, VaultRegistrySnapshot};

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
        if had_external_plugins {
            self.sync_active_rulesets_from_plugins();
        }
        self.vault = None;
        self.session.mark_vault_closed();
        self.logger.set_vault_context(None);

        let recorded = self.logger.record(
            LogLevel::Info,
            &LogSource::CoreSubsystem(LogSubsystem::Core),
            "vault.close",
            &BTreeMap::new(),
            None,
        );
        self.emit_log_update_if_recorded(recorded);
        self.emit_event(CoreEvent::VaultClosed {
            previous_vault_path: previous_path,
        });
        if had_external_plugins {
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
        let validated_name = vault_registry::validate_vault_name(vault_name)?;
        let target_vault_path =
            vault_registry::join_parent_and_name(&validated_parent, &validated_name)?;
        let target_fs_path = PathBuf::from(target_vault_path.as_str());
        if target_fs_path.exists() {
            return Err(CoreError::TargetPathExists);
        }

        let snapshot = self.open_vault(target_vault_path.as_str(), seed_if_empty)?;
        let registry = self.list_vaults();
        let vault = registry
            .vaults
            .iter()
            .find(|entry| entry.path == snapshot.vault_path)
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
        vault_registry::read_registry_from_config(&self.config, open_path)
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
        let entry = self.find_registered_vault(vault_id)?;
        let validated_parent = VaultPath::parse(new_parent_path)?;
        let destination_parent = PathBuf::from(validated_parent.as_str());
        if !destination_parent.is_dir() {
            return Err(CoreError::VaultNotFound);
        }
        if vault_registry::is_same_or_descendant_path(validated_parent.as_str(), &entry.path) {
            return Err(CoreError::VaultMoveIntoSelf);
        }
        let target_vault_path =
            vault_registry::join_parent_and_name(&validated_parent, &entry.name)?;
        self.relocate_registered_vault(vault_id, &target_vault_path, "vault.move")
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
        let registered =
            vault_registry::register_active_vault(&mut self.config, validated.as_str())?;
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
        let _ = self.sync_plugins_policy_from_config();

        self.plugins.clear_origin(PluginOrigin::External);
        let external_count = match self
            .plugins
            .load_external_plugins_dir(&external_plugins_dir)
        {
            Ok(count) => count,
            Err(error) => {
                self.plugins.clear_origin(PluginOrigin::External);
                self.sync_active_rulesets_from_plugins();
                self.logger.set_vault_context(None);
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
                self.plugins.clear_origin(PluginOrigin::External);
                self.sync_active_rulesets_from_plugins();
                self.logger.set_vault_context(None);
                return Err(error);
            }
        };
        let snapshot = service.snapshot()?;
        let opened_vault_path = service.vault_path().clone();

        self.vault = Some(service);
        self.session.mark_vault_open(opened_vault_path);

        let mut fields = BTreeMap::new();
        fields.insert(
            "entities".to_owned(),
            snapshot.stats.entity_count.to_string(),
        );
        fields.insert("files".to_owned(), snapshot.files.len().to_string());
        fields.insert("external_plugins".to_owned(), external_count.to_string());
        let recorded = self.logger.record(
            LogLevel::Info,
            &LogSource::CoreSubsystem(LogSubsystem::Core),
            "vault.open",
            &fields,
            None,
        );
        self.emit_log_update_if_recorded(recorded);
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
            vault_registry::remove_vault_entry(&mut self.config, vault_id, open_path.as_deref())?;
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
        let entry = self.find_registered_vault(vault_id)?;
        let validated_name = vault_registry::validate_vault_name(new_name)?;
        let target_vault_path = if entry.parent_path.is_empty() {
            VaultPath::parse(&validated_name)?
        } else if entry.parent_path == "/" {
            VaultPath::parse(&format!("/{validated_name}"))?
        } else {
            let parent = VaultPath::parse(&entry.parent_path)?;
            vault_registry::join_parent_and_name(&parent, &validated_name)?
        };
        self.relocate_registered_vault(vault_id, &target_vault_path, "vault.rename")
    }

    /// Resolves and verifies the on-disk directory path of a registered vault for OS explorer reveal.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::VaultNotFound`] when the vault ID or its directory is missing.
    pub fn resolve_vault_directory_path(&self, vault_id: &str) -> Result<PathBuf, CoreError> {
        let entry = self.find_registered_vault(vault_id)?;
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
        let matches_open_vault = self
            .vault
            .as_ref()
            .is_some_and(|service| service.vault_path() == &validated);
        if matches_open_vault {
            return Ok(self.get_runtime_status());
        }
        let _ = self.close_vault();
        let _ = self.session.configure_vault_path(validated.as_str())?;
        Ok(self.get_runtime_status())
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

    /// Finds one registered vault entry by identifier or returns [`CoreError::VaultNotFound`].
    fn find_registered_vault(&self, vault_id: &str) -> Result<VaultEntry, CoreError> {
        self.list_vaults()
            .vaults
            .into_iter()
            .find(|entry| entry.id == vault_id)
            .ok_or(CoreError::VaultNotFound)
    }

    /// Relocates a registered vault directory on disk (rename or move), reopening it cleanly if active.
    fn relocate_registered_vault(
        &mut self,
        vault_id: &str,
        target_vault_path: &VaultPath,
        log_event_name: &str,
    ) -> Result<VaultMutationResult, CoreError> {
        let entry = self.find_registered_vault(vault_id)?;
        let target_str = target_vault_path.as_str();
        if entry.path == target_str {
            return Ok(VaultMutationResult {
                active_vault_changed: false,
                registry: self.list_vaults(),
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

        let is_active = self
            .vault
            .as_ref()
            .is_some_and(|service| service.vault_path().as_str() == entry.path);
        if is_active {
            let _ = self.close_vault();
        }

        if let Err(move_error) =
            vault_registry::move_directory_with_fallback(&source_dir, &target_dir)
        {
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
        let updated_entry = vault_registry::update_vault_entry_path(
            &mut self.config,
            vault_id,
            target_str,
            open_path_after.as_deref(),
        )?;

        let snapshot = if is_active {
            Some(self.reopen_moved_active_vault(target_str, Some(updated_entry.id.clone()))?)
        } else {
            None
        };

        let mut fields = BTreeMap::new();
        fields.insert("vault_id".to_owned(), updated_entry.id.clone());
        let recorded = self.logger.record(
            LogLevel::Info,
            &LogSource::CoreSubsystem(LogSubsystem::Core),
            log_event_name,
            &fields,
            None,
        );
        self.emit_log_update_if_recorded(recorded);
        self.emit_event(CoreEvent::VaultRegistryChanged);

        Ok(VaultMutationResult {
            active_vault_changed: is_active,
            registry: self.list_vaults(),
            snapshot,
            vault: updated_entry,
        })
    }

    /// Reopens a relocated active vault and refreshes session, logger, and external plugins state.
    fn reopen_moved_active_vault(
        &mut self,
        new_vault_path: &str,
        vault_id: Option<String>,
    ) -> Result<VaultSnapshot, CoreError> {
        let validated = VaultPath::parse(new_vault_path)?;
        let root_directory = PathBuf::from(validated.as_str());
        ensure_vault_directories(&root_directory)?;
        let external_plugins_dir = root_directory
            .join(INTERNAL_METADATA_DIRECTORY)
            .join(EXTERNAL_PLUGINS_SUBDIRECTORY);
        self.plugins.clear_origin(PluginOrigin::External);
        let _ = self
            .plugins
            .load_external_plugins_dir(&external_plugins_dir)?;
        let _ = self.sync_plugins_policy_from_config();
        self.sync_active_rulesets_from_plugins();

        let service = VaultService::open(validated.as_str(), &[], &self.rulesets)?;
        let snapshot = service.snapshot()?;
        let opened_vault_path = service.vault_path().clone();
        self.logger
            .set_vault_context(Some(opened_vault_path.as_str()));
        self.vault = Some(service);
        self.session.mark_vault_open(opened_vault_path);
        self.emit_event(CoreEvent::VaultOpened {
            stats: snapshot.stats.clone(),
            vault_id,
            vault_path: snapshot.vault_path.clone(),
        });
        self.emit_event(CoreEvent::PluginsChanged);
        Ok(snapshot)
    }
}
