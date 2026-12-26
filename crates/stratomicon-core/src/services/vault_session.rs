// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Single-vault lifecycle coordinator ([`VaultSession`]) managing vault open/close teardown,
//! epoch progression, known-vault registry operations, off-lock index rebuilds, and memory trim.

use std::fs;
use std::path::{Path, PathBuf};

use stratomicon_library::is_valid_entity_id;

use crate::config::{delete_regular_config_file, CONFIG_FILE_NAME};
use crate::error::CoreError;
use crate::events::{CoreEvent, EventBus, MutationSource};
use crate::index_health::{IndexHealthSnapshot, IndexHealthStatus, IndexRepairAction};
use crate::logging::{LogLevel, LogSource, LogSubsystem};
use crate::nom::IndexStats;
use crate::runtime::{
    CoreSession, CoreVaultPhase, RuntimeMode, VaultPath, EXTERNAL_PLUGINS_SUBDIRECTORY,
    INTERNAL_METADATA_DIRECTORY,
};
use crate::storage::files::ensure_vault_directories;
use crate::storage::index::{
    sanitize_index_error, BuiltIndexRebuild, IndexRepairReport, PreparedIndexRebuild,
    StartupRecoveryOutcome,
};
use crate::storage::vault::registry::{
    self, VaultEntry, VaultMutationResult, VaultRegistrySnapshot,
};
use crate::storage::vault::{OpenVault, VaultSnapshot};
use crate::workspace_state::{delete_workspace_state_file, WORKSPACE_STATE_FILE_NAME};

use super::change_group::ChangeGroupService;
use super::config::ConfigService;
use super::logging::LogService;
use super::plugin::PluginService;
use super::query::QueryService;
use super::read_service::CoreReadHandle;
use super::telemetry::EventLogSink;
use super::workspace::WorkspaceService;

/// Subdirectory name storing per-vault device-local state and `vault_local` overrides.
const VAULTS_LOCAL_SUBDIRECTORY: &str = "vaults";

/// Summary returned by [`crate::CoreApi::trim_memory`] reporting reclaimed runtime cache resources.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct MemoryTrimReport {
    /// Number of compiled WASM modules evicted from the LRU module cache.
    pub cleared_wasm_modules: usize,
    /// True when an open vault's `SQLite` index ran `wal_checkpoint(PASSIVE)` and `shrink_memory`.
    pub trimmed_index: bool,
}

/// Borrowed subsystem dependencies passed into [`VaultSession`] lifecycle transitions.
pub(crate) struct VaultLifecycleDeps<'a> {
    pub(crate) active_source: MutationSource,
    pub(crate) change_groups: &'a mut ChangeGroupService,
    pub(crate) config: &'a mut ConfigService,
    pub(crate) events: &'a mut EventBus,
    pub(crate) logging: &'a mut LogService,
    pub(crate) plugins: &'a mut PluginService,
    pub(crate) workspace: &'a mut WorkspaceService,
}

/// Owns Stratomicon's single-vault state machine (`CoreSession`) and active [`OpenVault`] resources.
pub(crate) struct VaultSession {
    active: Option<OpenVault>,
    read_handle: CoreReadHandle,
    session: CoreSession,
}

impl VaultSession {
    /// Creates a closed vault session in the specified runtime mode.
    #[must_use]
    pub(crate) const fn new(mode: RuntimeMode, read_handle: CoreReadHandle) -> Self {
        Self {
            active: None,
            read_handle,
            session: CoreSession::new(mode),
        }
    }

    /// Marks the active vault index as [`IndexHealthStatus::Rebuilding`], writes the durable rebuild
    /// marker, emits [`CoreEvent::IndexHealthChanged`], and prepares an off-lock staging rebuild plan.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::VaultNotOpen`] when no vault is open.
    pub(crate) fn begin_index_rebuild(
        &mut self,
        content_revision: u64,
        plugins: &PluginService,
        events: &mut EventBus,
        logging: &mut LogService,
        active_source: MutationSource,
    ) -> Result<PreparedIndexRebuild, CoreError> {
        let vault_epoch = self.session.vault_epoch();
        let (prepared, transition) = {
            let vault = self.open_vault_mut()?;
            let transition = vault.index_mut().begin_rebuilding();
            let prepared = vault.index().prepare_rebuild(
                vault_epoch,
                content_revision,
                vault.files().root_directory().to_path_buf(),
                plugins.rulesets_arc(),
            );
            (prepared, transition)
        };
        if let Some(health) = transition {
            let mut sink =
                EventLogSink::new(events, logging.store_mut(), vault_epoch, active_source);
            sink.emit(CoreEvent::IndexHealthChanged { health });
        }
        Ok(prepared)
    }

    /// Cleanly unloads the active vault and all vault-scoped subsystems (`SQLite`, external plugins,
    /// `vault_local` config, workspace state, logger context), transitioning to [`CoreVaultPhase::Closed`].
    pub(crate) fn close_vault(&mut self, deps: &mut VaultLifecycleDeps<'_>) -> bool {
        let Some(previous_path) = self
            .active
            .as_ref()
            .map(|vault| vault.files().vault_path().as_str().to_owned())
        else {
            if self.session.vault_phase() == CoreVaultPhase::PathConfigured {
                self.session.clear_vault_path();
            }
            return false;
        };

        let outgoing_epoch = self.session.vault_epoch();
        deps.events.emit_and_notify(
            outgoing_epoch,
            deps.active_source,
            CoreEvent::VaultClosing {
                vault_path: previous_path.clone(),
            },
        );

        let had_external_plugins = deps.plugins.clear_external_plugins();
        self.read_handle.clear_active_vault();
        self.active = None;
        deps.config.detach_vault_local();
        let policy_changed = deps.plugins.sync_policy_from_config(deps.config);
        if had_external_plugins || policy_changed {
            let mut sink = EventLogSink::new(
                deps.events,
                deps.logging.store_mut(),
                outgoing_epoch,
                deps.active_source,
            );
            deps.plugins.sync_active_rulesets(None, &mut sink);
        }
        deps.workspace.detach_vault();
        deps.change_groups.clear_for_vault_close();
        self.session.mark_vault_closed();
        let stream_switched = deps.logging.set_vault_context_with_id(None, None);

        let closed_epoch = self.session.vault_epoch();
        let mut sink = EventLogSink::new(
            deps.events,
            deps.logging.store_mut(),
            closed_epoch,
            deps.active_source,
        );
        if stream_switched {
            sink.emit_log_update_if_recorded(true);
        }
        sink.record_log_lazy(
            LogLevel::Info,
            &LogSource::CoreSubsystem(LogSubsystem::Core),
            "vault.close",
            None,
            |_| {},
        );
        sink.emit(CoreEvent::VaultClosed {
            previous_vault_path: previous_path,
        });
        if had_external_plugins || policy_changed {
            sink.emit(CoreEvent::PluginsChanged);
        }
        true
    }

    /// Atomically commits a finalized off-lock staging index rebuild after checking `vault_epoch`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::StaleVaultEpoch`], [`CoreError::VaultNotOpen`], or swap/sync failures.
    pub(crate) fn commit_index_rebuild(
        &mut self,
        mut built: BuiltIndexRebuild,
        plugins: &PluginService,
        events: &mut EventBus,
        logging: &mut LogService,
        active_source: MutationSource,
    ) -> Result<IndexStats, CoreError> {
        let vault_epoch = self.session.vault_epoch();
        if vault_epoch != built.vault_epoch() {
            return Err(CoreError::StaleVaultEpoch);
        }
        let content_changed = events.content_revision() != built.content_revision();
        let commit_result = {
            let vault = self.active.as_mut().ok_or(CoreError::VaultNotOpen)?;
            let (files, index, _history) = vault.parts_mut();
            let database_path = built.database_path().to_path_buf();
            let staging_path = built.staging_path().to_path_buf();
            let swap_result = index.swap_built_staging_index_and_finalize(
                &database_path,
                &staging_path,
                |swapped_index| {
                    built.mark_committed();
                    if content_changed {
                        swapped_index.sync_from_vault_directory(
                            files.root_directory(),
                            plugins.ruleset_registry(),
                        )
                    } else {
                        Ok(built.stats().clone())
                    }
                },
            );
            match swap_result {
                Ok((mut stats, health_change)) => {
                    stats.index_status = index.health_status();
                    Ok((stats, health_change))
                }
                Err(error) => {
                    let health_change = if index.has_live_connection() {
                        index.finish_aborted_rebuild_with_live_index()
                    } else {
                        index.mark_degraded(sanitize_index_error(&error))
                    };
                    Err((error, health_change))
                }
            }
        };

        let mut sink = EventLogSink::new(events, logging.store_mut(), vault_epoch, active_source);
        match commit_result {
            Ok((stats, health_change)) => {
                sink.record_log_lazy(
                    LogLevel::Info,
                    &LogSource::CoreSubsystem(LogSubsystem::Index),
                    "index.rebuild",
                    None,
                    |fields| {
                        fields.insert("entities".to_owned(), stats.entity_count.to_string());
                        fields.insert("blocks".to_owned(), stats.block_count.to_string());
                        fields.insert("links".to_owned(), stats.link_count.to_string());
                    },
                );
                if let Some(health) = health_change {
                    sink.emit(CoreEvent::IndexHealthChanged { health });
                }
                sink.emit(CoreEvent::IndexRebuilt {
                    stats: stats.clone(),
                });
                Ok(stats)
            }
            Err((error, health_change)) => {
                sink.record_log_lazy(
                    LogLevel::Error,
                    &LogSource::CoreSubsystem(LogSubsystem::Index),
                    "index.rebuild_failed",
                    Some(error.public_message()),
                    |fields| {
                        fields.insert("error_code".to_owned(), error.code().to_owned());
                    },
                );
                if let Some(health) = health_change {
                    sink.emit(CoreEvent::IndexHealthChanged { health });
                }
                Err(error)
            }
        }
    }

    /// Transitions the active vault index to [`IndexHealthStatus::Degraded`] when an off-lock
    /// staging rebuild fails for `vault_epoch`.
    pub(crate) fn fail_index_rebuild(
        &mut self,
        vault_epoch: u64,
        error: &CoreError,
        events: &mut EventBus,
        logging: &mut LogService,
        active_source: MutationSource,
    ) {
        if self.session.vault_epoch() != vault_epoch {
            return;
        }
        let Some(vault) = self.active.as_mut() else {
            return;
        };
        let transition = vault.index_mut().mark_degraded(sanitize_index_error(error));
        let mut sink = EventLogSink::new(events, logging.store_mut(), vault_epoch, active_source);
        sink.record_log_lazy(
            LogLevel::Error,
            &LogSource::CoreSubsystem(LogSubsystem::Index),
            "index.rebuild_failed",
            Some(error.public_message()),
            |fields| {
                fields.insert("error_code".to_owned(), error.code().to_owned());
            },
        );
        if let Some(health) = transition {
            sink.emit(CoreEvent::IndexHealthChanged { health });
        }
    }

    /// Returns the active vault's observable `SQLite` index consistency snapshot.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::VaultNotOpen`] when no vault is open.
    pub(crate) fn get_index_health(&self) -> Result<IndexHealthSnapshot, CoreError> {
        Ok(self.open_vault_ref()?.index().health_snapshot())
    }

    /// Creates a new local vault directory under `parent_path`, opens it, and registers it in `config.nom`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on invalid path/name, existing target, limit exceeded, or init failure.
    pub(crate) fn create_vault(
        &mut self,
        parent_path: &str,
        vault_name: &str,
        seed_if_empty: bool,
        deps: &mut VaultLifecycleDeps<'_>,
    ) -> Result<VaultMutationResult, CoreError> {
        let validated_parent = VaultPath::parse(parent_path)?;
        let validated_name = registry::validate_vault_name(vault_name)?;
        let target_vault_path = registry::join_parent_and_name(&validated_parent, &validated_name)?;
        let target_fs_path = PathBuf::from(target_vault_path.as_str());
        if target_fs_path.exists() {
            return Err(CoreError::TargetPathExists);
        }

        let snapshot = self.open_vault(target_vault_path.as_str(), seed_if_empty, deps)?;
        let registry_snapshot = self.list_vaults(deps.config);
        let vault = registry_snapshot
            .vaults
            .iter()
            .find(|entry| registry::is_same_vault_path(&entry.path, &snapshot.vault_path))
            .cloned()
            .ok_or(CoreError::VaultNotFound)?;

        Ok(VaultMutationResult {
            active_vault_changed: true,
            registry: registry_snapshot,
            snapshot: Some(snapshot),
            vault,
        })
    }

    /// Returns true when a vault is currently open.
    #[must_use]
    pub(crate) const fn is_open(&self) -> bool {
        self.active.is_some()
    }

    /// Lists all known registered vaults from `config.nom` together with the active selection.
    #[must_use]
    pub(crate) fn list_vaults(&self, config: &ConfigService) -> VaultRegistrySnapshot {
        let open_path = self
            .active
            .as_ref()
            .map(|vault| vault.files().vault_path().as_str());
        registry::read_registry_from_config(config.store(), open_path)
    }

    /// Moves a registered vault directory into `new_parent_path` preserving its stable vault ID.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when unknown, destination is missing/inside self/occupied, or move fails.
    pub(crate) fn move_vault(
        &mut self,
        vault_id: &str,
        new_parent_path: &str,
        deps: &mut VaultLifecycleDeps<'_>,
    ) -> Result<VaultMutationResult, CoreError> {
        let (registry_snapshot, entry) =
            self.find_registered_vault_with_snapshot(deps.config, vault_id)?;
        let validated_parent = VaultPath::parse(new_parent_path)?;
        let destination_parent = PathBuf::from(validated_parent.as_str());
        if !destination_parent.is_dir() {
            return Err(CoreError::VaultNotFound);
        }
        if registry::is_same_or_descendant_path(validated_parent.as_str(), &entry.path) {
            return Err(CoreError::VaultMoveIntoSelf);
        }
        let target_vault_path = registry::join_parent_and_name(&validated_parent, &entry.name)?;
        self.relocate_registered_vault(
            registry_snapshot,
            entry,
            &target_vault_path,
            "vault.move",
            deps,
        )
    }

    /// Opens an existing local directory as a vault without creating missing directories or seeding.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::VaultNotFound`] when missing, or [`CoreError`] on path/index failure.
    pub(crate) fn open_existing_vault(
        &mut self,
        raw_path: &str,
        deps: &mut VaultLifecycleDeps<'_>,
    ) -> Result<VaultSnapshot, CoreError> {
        let validated = VaultPath::parse(raw_path)?;
        if !Path::new(validated.as_str()).is_dir() {
            return Err(CoreError::VaultNotFound);
        }
        self.open_vault(validated.as_str(), false, deps)
    }

    /// Opens a local vault directory, optionally seeding starter `.nom` files when empty.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when path validation fails or initialization fails (rolling back partial state).
    pub(crate) fn open_vault(
        &mut self,
        raw_path: &str,
        seed_if_empty: bool,
        deps: &mut VaultLifecycleDeps<'_>,
    ) -> Result<VaultSnapshot, CoreError> {
        let validated = VaultPath::parse(raw_path)?;
        let _ = self.close_vault(deps);

        let root_directory = PathBuf::from(validated.as_str());
        ensure_vault_directories(&root_directory)?;
        let internal_dir = root_directory.join(INTERNAL_METADATA_DIRECTORY);
        let vault_config_path = internal_dir.join(CONFIG_FILE_NAME);

        deps.config.attach_default_if_unset(&vault_config_path)?;
        let registered =
            registry::register_active_vault(deps.config.store_mut(), validated.as_str())?;
        let log_root = deps
            .config
            .config_path()
            .and_then(Path::parent)
            .unwrap_or(internal_dir.as_path());
        deps.logging.configure_default_directory_under(log_root);
        let _ = deps
            .logging
            .set_vault_context_with_id(Some(validated.as_str()), Some(registered.id.as_str()));
        deps.logging.sync_from_config(deps.config.document());

        let (snapshot, external_count, recovery) =
            self.mount_vault_subsystems(&validated, Some(&registered.id), seed_if_empty, deps)?;

        let open_epoch = self.session.vault_epoch();
        let mut sink = EventLogSink::new(
            deps.events,
            deps.logging.store_mut(),
            open_epoch,
            deps.active_source,
        );
        sink.record_log_lazy(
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
                fields.insert(
                    "index_status".to_owned(),
                    snapshot.index_health.status.as_str().to_owned(),
                );
            },
        );
        sink.emit(CoreEvent::VaultOpened {
            stats: snapshot.stats.clone(),
            vault_id: Some(registered.id),
            vault_path: snapshot.vault_path.clone(),
        });
        record_startup_recovery_outcome(&mut sink, &recovery);
        sink.emit(CoreEvent::VaultRegistryChanged);
        sink.emit(CoreEvent::PluginsChanged);
        Ok(snapshot)
    }

    /// Borrows the active [`OpenVault`] or returns [`CoreError::VaultNotOpen`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::VaultNotOpen`] when no vault is open.
    pub(crate) fn open_vault_ref(&self) -> Result<&OpenVault, CoreError> {
        self.active.as_ref().ok_or(CoreError::VaultNotOpen)
    }

    /// Mutably borrows the active [`OpenVault`] or returns [`CoreError::VaultNotOpen`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::VaultNotOpen`] when no vault is open.
    pub(crate) fn open_vault_mut(&mut self) -> Result<&mut OpenVault, CoreError> {
        self.active.as_mut().ok_or(CoreError::VaultNotOpen)
    }

    /// Borrows the optional active [`OpenVault`] mutably for plugin/config reactions.
    #[must_use]
    pub(crate) fn optional_open_vault_mut(&mut self) -> Option<&mut OpenVault> {
        self.active.as_mut()
    }

    /// Borrows the optional active [`OpenVault`] read-only.
    #[must_use]
    pub(crate) const fn optional_open_vault_ref(&self) -> Option<&OpenVault> {
        self.active.as_ref()
    }

    /// Returns the persisted active vault path when registered and still present on disk.
    #[must_use]
    pub(crate) fn preferred_startup_vault_path(&self, config: &ConfigService) -> Option<String> {
        let registry_snapshot = self.list_vaults(config);
        let active_id = registry_snapshot.active_vault_id.as_deref()?;
        registry_snapshot
            .vaults
            .into_iter()
            .find(|entry| entry.id == active_id && Path::new(&entry.path).is_dir())
            .map(|entry| entry.path)
    }

    /// Captures an immutable off-lock staging rebuild plan for the active open vault.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::VaultNotOpen`] when no vault is open.
    pub(crate) fn prepare_index_rebuild(
        &self,
        content_revision: u64,
        plugins: &PluginService,
    ) -> Result<PreparedIndexRebuild, CoreError> {
        let vault = self.open_vault_ref()?;
        Ok(vault.index().prepare_rebuild(
            self.session.vault_epoch(),
            content_revision,
            vault.files().root_directory().to_path_buf(),
            plugins.rulesets_arc(),
        ))
    }

    /// Runs targeted single-file/folder-prefix `SQLite` repair or escalates to a full atomic
    /// staging rebuild (`force_rebuild = true` skips targeted repair and rebuilds directly).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::VaultNotOpen`] when no vault is open, or [`CoreError`] when repair
    /// and fallback rebuild both fail (leaving the index in [`IndexHealthStatus::Degraded`]).
    pub(crate) fn repair_index(
        &mut self,
        force_rebuild: bool,
        plugins: &PluginService,
        events: &mut EventBus,
        logging: &mut LogService,
        active_source: MutationSource,
    ) -> Result<IndexRepairReport, CoreError> {
        let vault_epoch = self.session.vault_epoch();
        let mut transitions = Vec::new();
        let result = {
            let vault = self.open_vault_mut()?;
            vault
                .index_mut()
                .repair_index(plugins.ruleset_registry(), force_rebuild, |snapshot| {
                    transitions.push(snapshot.clone());
                })
        };

        let mut sink = EventLogSink::new(events, logging.store_mut(), vault_epoch, active_source);
        for health in transitions {
            sink.emit(CoreEvent::IndexHealthChanged { health });
        }
        match result {
            Ok(report) => {
                sink.record_log_lazy(
                    LogLevel::Info,
                    &LogSource::CoreSubsystem(LogSubsystem::Index),
                    "index.repair",
                    None,
                    |fields| {
                        fields.insert("action".to_owned(), report.action.as_str().to_owned());
                        fields.insert(
                            "index_status".to_owned(),
                            report.health.status.as_str().to_owned(),
                        );
                        fields.insert(
                            "repaired_paths".to_owned(),
                            report.repaired_paths.len().to_string(),
                        );
                    },
                );
                if report.action == IndexRepairAction::FullRebuild {
                    sink.emit(CoreEvent::IndexRebuilt {
                        stats: report.stats.clone(),
                    });
                }
                Ok(report)
            }
            Err(error) => {
                sink.record_log_lazy(
                    LogLevel::Error,
                    &LogSource::CoreSubsystem(LogSubsystem::Index),
                    "index.repair_failed",
                    Some(error.public_message()),
                    |fields| {
                        fields.insert("error_code".to_owned(), error.code().to_owned());
                        fields.insert("force_rebuild".to_owned(), force_rebuild.to_string());
                    },
                );
                Err(error)
            }
        }
    }

    /// Removes `vault_id` from the saved vault registry without deleting vault contents on disk.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::VaultNotFound`] or persistence error.
    pub(crate) fn remove_vault_from_list(
        &self,
        vault_id: &str,
        deps: &mut VaultLifecycleDeps<'_>,
    ) -> Result<VaultRegistrySnapshot, CoreError> {
        let open_path = self
            .active
            .as_ref()
            .map(|vault| vault.files().vault_path().as_str().to_owned());
        let snapshot =
            registry::remove_vault_entry(deps.config.store_mut(), vault_id, open_path.as_deref())?;
        if deps.workspace.active_vault_id() == Some(vault_id) {
            deps.workspace.detach_vault();
        }
        if deps.config.vault_local_id() == Some(vault_id) {
            deps.config.detach_vault_local();
        }
        let mut sink = EventLogSink::new(
            deps.events,
            deps.logging.store_mut(),
            self.session.vault_epoch(),
            deps.active_source,
        );
        cleanup_removed_vault_local_storage(deps.config, vault_id, &mut sink);
        sink.emit(CoreEvent::VaultRegistryChanged);
        Ok(snapshot)
    }

    /// Renames a registered vault folder on disk while preserving its stable vault ID.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when missing, invalid name, occupied target, or rename fails.
    pub(crate) fn rename_vault(
        &mut self,
        vault_id: &str,
        new_name: &str,
        deps: &mut VaultLifecycleDeps<'_>,
    ) -> Result<VaultMutationResult, CoreError> {
        let (registry_snapshot, entry) =
            self.find_registered_vault_with_snapshot(deps.config, vault_id)?;
        let validated_name = registry::validate_vault_name(new_name)?;
        let target_vault_path = if entry.parent_path.is_empty() {
            VaultPath::parse(&validated_name)?
        } else if entry.parent_path == "/" {
            VaultPath::parse(&format!("/{validated_name}"))?
        } else {
            let parent = VaultPath::parse(&entry.parent_path)?;
            registry::join_parent_and_name(&parent, &validated_name)?
        };
        self.relocate_registered_vault(
            registry_snapshot,
            entry,
            &target_vault_path,
            "vault.rename",
            deps,
        )
    }

    /// Resolves and verifies the on-disk directory path of a registered vault for OS explorer reveal.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::VaultNotFound`] when missing.
    pub(crate) fn resolve_vault_directory_path(
        &self,
        config: &ConfigService,
        vault_id: &str,
    ) -> Result<PathBuf, CoreError> {
        let (_, entry) = self.find_registered_vault_with_snapshot(config, vault_id)?;
        let directory = PathBuf::from(&entry.path);
        if !directory.is_dir() {
            return Err(CoreError::VaultNotFound);
        }
        Ok(directory)
    }

    /// Borrows the underlying pure [`CoreSession`] state machine.
    #[must_use]
    pub(crate) const fn session(&self) -> &CoreSession {
        &self.session
    }

    /// Validates and updates the configured vault path, unloading any different open vault first.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when `raw_path` fails validation, leaving current state unchanged.
    pub(crate) fn set_vault_path(
        &mut self,
        raw_path: &str,
        deps: &mut VaultLifecycleDeps<'_>,
    ) -> Result<(), CoreError> {
        let validated = VaultPath::parse(raw_path)?;
        let matches_open_vault = self.active.as_ref().is_some_and(|vault| {
            registry::is_same_vault_path(vault.files().vault_path().as_str(), validated.as_str())
        });
        if matches_open_vault {
            return Ok(());
        }
        let _ = self.close_vault(deps);
        let _ = self.session.configure_vault_path(validated.as_str())?;
        Ok(())
    }

    /// Releases reclaimable runtime caches (WASM LRU cache and `SQLite` page cache).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when `SQLite` memory trim pragmas fail.
    pub(crate) fn trim_memory(
        &mut self,
        plugins: &mut PluginService,
        events: &mut EventBus,
        logging: &mut LogService,
        active_source: MutationSource,
    ) -> Result<MemoryTrimReport, CoreError> {
        let cleared_wasm_modules = plugins.cached_wasm_module_count();
        plugins.clear_wasm_cache();
        let trimmed_index = if let Some(vault) = self.active.as_mut() {
            if vault.index().is_degraded() {
                false
            } else {
                vault.index_mut().trim_memory()?;
                true
            }
        } else {
            false
        };
        let mut sink = EventLogSink::new(
            events,
            logging.store_mut(),
            self.session.vault_epoch(),
            active_source,
        );
        sink.record_log_lazy(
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
    pub(crate) const fn vault_epoch(&self) -> u64 {
        self.session.vault_epoch()
    }

    /// Returns the explicit lifecycle phase of the single-vault state machine.
    #[must_use]
    pub(crate) const fn vault_phase(&self) -> CoreVaultPhase {
        self.session.vault_phase()
    }

    /// Reads the known-vault registry once and returns `(snapshot, matching_entry)`.
    fn find_registered_vault_with_snapshot(
        &self,
        config: &ConfigService,
        vault_id: &str,
    ) -> Result<(VaultRegistrySnapshot, VaultEntry), CoreError> {
        let registry_snapshot = self.list_vaults(config);
        let entry = registry_snapshot
            .vaults
            .iter()
            .find(|candidate| candidate.id == vault_id)
            .cloned()
            .ok_or(CoreError::VaultNotFound)?;
        Ok((registry_snapshot, entry))
    }

    /// Relocates a registered vault directory on disk (rename or move), reopening it if active.
    fn relocate_registered_vault(
        &mut self,
        initial_registry: VaultRegistrySnapshot,
        entry: VaultEntry,
        target_vault_path: &VaultPath,
        log_event_name: &str,
        deps: &mut VaultLifecycleDeps<'_>,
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

        let is_active = self.active.as_ref().is_some_and(|vault| {
            registry::is_same_vault_path(vault.files().vault_path().as_str(), &entry.path)
        });
        if is_active {
            let _ = self.close_vault(deps);
        }

        deps.logging.flush_and_close_active_file();
        if let Err(move_error) = registry::move_directory_with_fallback(&source_dir, &target_dir) {
            if is_active {
                let _ = self.reopen_moved_active_vault(&entry.path, Some(entry.id.clone()), deps);
            }
            return Err(move_error);
        }

        deps.config
            .remap_config_path_prefix(&source_dir, &target_dir);
        deps.logging
            .remap_log_directory_prefix(&source_dir, &target_dir);
        let open_path_after = if is_active {
            Some(target_str.to_owned())
        } else {
            self.active
                .as_ref()
                .map(|vault| vault.files().vault_path().as_str().to_owned())
        };
        let (updated_entry, refreshed_registry) = registry::update_vault_entry_path(
            deps.config.store_mut(),
            &entry.id,
            target_str,
            open_path_after.as_deref(),
        )?;

        let snapshot = if is_active {
            Some(self.reopen_moved_active_vault(
                target_str,
                Some(updated_entry.id.clone()),
                deps,
            )?)
        } else {
            None
        };

        let mut sink = EventLogSink::new(
            deps.events,
            deps.logging.store_mut(),
            self.session.vault_epoch(),
            deps.active_source,
        );
        sink.record_log_lazy(
            LogLevel::Info,
            &LogSource::CoreSubsystem(LogSubsystem::Core),
            log_event_name,
            None,
            |fields| {
                fields.insert("vault_id".to_owned(), updated_entry.id.clone());
            },
        );
        sink.emit(CoreEvent::VaultRegistryChanged);

        Ok(VaultMutationResult {
            active_vault_changed: is_active,
            registry: refreshed_registry,
            snapshot,
            vault: updated_entry,
        })
    }

    /// Attaches `vault_local` config, external plugins, rulesets, [`OpenVault`], and workspace state,
    /// rolling back partial subsystem state on any open failure.
    fn mount_vault_subsystems(
        &mut self,
        validated: &VaultPath,
        vault_id: Option<&str>,
        seed_if_empty: bool,
        deps: &mut VaultLifecycleDeps<'_>,
    ) -> Result<(VaultSnapshot, usize, StartupRecoveryOutcome), CoreError> {
        let external_plugins_dir = PathBuf::from(validated.as_str())
            .join(INTERNAL_METADATA_DIRECTORY)
            .join(EXTERNAL_PLUGINS_SUBDIRECTORY);
        let pre_open_epoch = self.session.vault_epoch();
        if let Some(id) = vault_id {
            let local_config_path =
                resolve_vault_local_dir(deps.config, id).map(|dir| dir.join(CONFIG_FILE_NAME));
            let mut sink = EventLogSink::new(
                deps.events,
                deps.logging.store_mut(),
                pre_open_epoch,
                deps.active_source,
            );
            deps.config
                .attach_vault_local(id, local_config_path, &mut sink);
        }

        let external_count = {
            let mut sink = EventLogSink::new(
                deps.events,
                deps.logging.store_mut(),
                pre_open_epoch,
                deps.active_source,
            );
            match deps
                .plugins
                .load_external_plugins_dir(&external_plugins_dir, &mut sink)
            {
                Ok(count) => count,
                Err(error) => {
                    rollback_failed_vault_open(deps, pre_open_epoch);
                    return Err(error);
                }
            }
        };
        let _ = deps.plugins.sync_policy_from_config(deps.config);
        {
            let mut sink = EventLogSink::new(
                deps.events,
                deps.logging.store_mut(),
                pre_open_epoch,
                deps.active_source,
            );
            deps.plugins.sync_active_rulesets(None, &mut sink);
        }

        let seeds = if seed_if_empty {
            deps.plugins.read_active_core_vault_seeds()?
        } else {
            Vec::new()
        };
        let (opened, recovery) =
            match OpenVault::open(validated.as_str(), &seeds, deps.plugins.ruleset_registry()) {
                Ok(pair) => pair,
                Err(error) => {
                    rollback_failed_vault_open(deps, pre_open_epoch);
                    return Err(error);
                }
            };
        let snapshot = QueryService::new(&opened).snapshot()?;
        let opened_vault_path = opened.files().vault_path().clone();
        let _ = deps
            .logging
            .set_vault_context_with_id(Some(opened_vault_path.as_str()), vault_id);
        let files_arc = opened.files_arc();
        let read_pool_arc = opened.index().read_pool_arc();
        self.active = Some(opened);

        if let Some(id) = vault_id {
            let state_path = resolve_vault_local_dir(deps.config, id)
                .map(|dir| dir.join(WORKSPACE_STATE_FILE_NAME));
            let restore_enabled = deps.config.is_workspace_state_enabled();
            let mut sink = EventLogSink::new(
                deps.events,
                deps.logging.store_mut(),
                pre_open_epoch,
                deps.active_source,
            );
            deps.workspace.attach_vault(
                id,
                state_path,
                restore_enabled,
                deps.plugins.registry(),
                &mut sink,
            );
        }
        self.session.mark_vault_open(opened_vault_path);
        self.read_handle
            .publish_active_vault(self.session.vault_epoch(), files_arc, read_pool_arc);
        Ok((snapshot, external_count, recovery))
    }

    /// Reopens a relocated active vault and refreshes session, logger, `vault_local`, and plugins.
    fn reopen_moved_active_vault(
        &mut self,
        new_vault_path: &str,
        vault_id: Option<String>,
        deps: &mut VaultLifecycleDeps<'_>,
    ) -> Result<VaultSnapshot, CoreError> {
        let validated = VaultPath::parse(new_vault_path)?;
        let root_directory = PathBuf::from(validated.as_str());
        ensure_vault_directories(&root_directory)?;
        let internal_dir = root_directory.join(INTERNAL_METADATA_DIRECTORY);

        let log_root = deps
            .config
            .config_path()
            .and_then(Path::parent)
            .unwrap_or(internal_dir.as_path());
        deps.logging.configure_default_directory_under(log_root);
        let _ = deps
            .logging
            .set_vault_context_with_id(Some(validated.as_str()), vault_id.as_deref());

        let (snapshot, _, recovery) =
            self.mount_vault_subsystems(&validated, vault_id.as_deref(), false, deps)?;

        let mut sink = EventLogSink::new(
            deps.events,
            deps.logging.store_mut(),
            self.session.vault_epoch(),
            deps.active_source,
        );
        sink.emit(CoreEvent::VaultOpened {
            stats: snapshot.stats.clone(),
            vault_id,
            vault_path: snapshot.vault_path.clone(),
        });
        record_startup_recovery_outcome(&mut sink, &recovery);
        sink.emit(CoreEvent::PluginsChanged);
        Ok(snapshot)
    }
}

impl Drop for VaultSession {
    fn drop(&mut self) {
        self.read_handle.clear_active_vault();
    }
}

/// Logs and publishes startup crash-recovery or degradation transitions when opening a vault.
fn record_startup_recovery_outcome(sink: &mut EventLogSink<'_>, recovery: &StartupRecoveryOutcome) {
    if !recovery.had_recovery_or_degradation {
        return;
    }
    let level = if recovery.health.status == IndexHealthStatus::Degraded {
        LogLevel::Error
    } else {
        LogLevel::Warn
    };
    sink.record_log_lazy(
        level,
        &LogSource::CoreSubsystem(LogSubsystem::Index),
        "index.startup_recovery",
        recovery.diagnostic.as_deref(),
        |fields| {
            fields.insert("action".to_owned(), recovery.action.as_str().to_owned());
            fields.insert(
                "index_status".to_owned(),
                recovery.health.status.as_str().to_owned(),
            );
        },
    );
    sink.emit(CoreEvent::IndexHealthChanged {
        health: recovery.health.clone(),
    });
}

/// Best-effort deletes disposable device-local `workspace_state.json` and `vault_local` `config.nom`.
fn cleanup_removed_vault_local_storage(
    config: &ConfigService,
    vault_id: &str,
    sink: &mut EventLogSink<'_>,
) {
    let Some(local_dir) = resolve_vault_local_dir(config, vault_id) else {
        return;
    };
    if let Err(error) = delete_workspace_state_file(&local_dir.join(WORKSPACE_STATE_FILE_NAME)) {
        sink.record_log_lazy(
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
        sink.record_log_lazy(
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
fn resolve_vault_local_dir(config: &ConfigService, vault_id: &str) -> Option<PathBuf> {
    if !is_valid_entity_id(vault_id) {
        return None;
    }
    let parent = config.config_path()?.parent()?;
    Some(parent.join(VAULTS_LOCAL_SUBDIRECTORY).join(vault_id))
}

/// Cleans up partial external plugin, `vault_local`, ruleset, and logger state after a failed vault open.
fn rollback_failed_vault_open(deps: &mut VaultLifecycleDeps<'_>, vault_epoch: u64) {
    let _ = deps.plugins.clear_external_plugins();
    deps.config.detach_vault_local();
    let _ = deps.plugins.sync_policy_from_config(deps.config);
    let mut sink = EventLogSink::new(
        deps.events,
        deps.logging.store_mut(),
        vault_epoch,
        deps.active_source,
    );
    deps.plugins.sync_active_rulesets(None, &mut sink);
    let _ = deps.logging.set_vault_context_with_id(None, None);
}
