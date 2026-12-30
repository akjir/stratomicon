// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Single-vault lifecycle coordinator ([`VaultSession`]) managing vault open/close teardown,
//! epoch progression, known-vault registry operations, off-lock index rebuilds, and memory trim.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::time::Instant;

use stratomicon_library::is_valid_entity_id;

use crate::config::{delete_regular_config_file, CONFIG_FILE_NAME};
use crate::error::CoreError;
use crate::events::{CoreEvent, EventBus, MutationSource};
use crate::fs_util::{
    is_symlink_or_reparse_point, strip_path_prefix_with_case, verify_existing_non_symlink_directory,
};
use crate::history::HistoryStore;
use crate::index_health::{IndexHealthSnapshot, IndexHealthStatus, IndexRepairAction};
use crate::logging::{LogLevel, LogSource, LogSubsystem};
use crate::nom::IndexStats;
use crate::runtime::{
    CoreSession, CoreVaultPhase, RuntimeMode, VaultPath, EXTERNAL_PLUGINS_SUBDIRECTORY,
    INTERNAL_METADATA_DIRECTORY,
};
use crate::settings::{delete_regular_file_checked, SettingsService, LOCAL_SETTINGS_FILE_NAME};
use crate::storage::files::ensure_vault_directories;
use crate::storage::index::{
    cleanup_index_runtime_files, sanitize_index_error, BuiltIndexRebuild, IndexRepairReport,
    PreparedIndexRebuild, StartupRecoveryOutcome,
};
use crate::storage::vault::registry::{
    self, VaultEntry, VaultMutationResult, VaultRegistrySnapshot,
};
use crate::storage::vault::{OpenVault, VaultRuntimeStateTarget, VaultSnapshot};
use crate::sync::store::SyncLocalStore;
use crate::workspace_state::{delete_workspace_state_file, WORKSPACE_STATE_FILE_NAME};

use super::change_group::ChangeGroupService;
use super::config::ConfigService;
use super::logging::LogService;
use super::plugin::PluginService;
use super::query::QueryService;
use super::read_service::CoreReadHandle;
use super::telemetry::EventLogSink;
use super::workspace::WorkspaceService;

/// Error message returned when vault relocation targets a symlinked source directory.
const SYMLINK_SOURCE_DIRECTORY_MESSAGE: &str = "Source directory must not be a symbolic link.";

/// Subdirectory name storing per-vault device-local state and `vault_local` overrides.
const VAULTS_LOCAL_SUBDIRECTORY: &str = "vaults";

/// Summary returned by [`crate::CoreApi::trim_memory`] reporting reclaimed runtime cache resources.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct MemoryTrimReport {
    /// Number of compiled WASM modules evicted from the LRU module cache.
    pub cleared_wasm_modules: usize,
    /// True when an open vault's `SQLite` index ran non-blocking `wal_checkpoint(TRUNCATE)` and `shrink_memory`.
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
    pub(crate) settings: &'a mut SettingsService,
    pub(crate) workspace: &'a mut WorkspaceService,
}

/// Owns Stratomicon's single-vault state machine (`CoreSession`) and active [`OpenVault`] resources.
pub(crate) struct VaultSession {
    active: Option<OpenVault>,
    committed_rebuild_watermark: u64,
    in_flight_rebuilds: BTreeSet<u64>,
    local_data_dir: Option<PathBuf>,
    next_rebuild_id: u64,
    pending_removed_vault_state_dir: Option<(String, PathBuf)>,
    read_handle: CoreReadHandle,
    rebuild_started_at: BTreeMap<u64, Instant>,
    session: CoreSession,
}

impl VaultSession {
    /// Creates a closed vault session in the specified runtime mode.
    #[must_use]
    pub(crate) fn new(mode: RuntimeMode, read_handle: CoreReadHandle) -> Self {
        Self {
            active: None,
            committed_rebuild_watermark: 0,
            in_flight_rebuilds: BTreeSet::new(),
            local_data_dir: None,
            next_rebuild_id: 0,
            pending_removed_vault_state_dir: None,
            read_handle,
            rebuild_started_at: BTreeMap::new(),
            session: CoreSession::new(mode),
        }
    }

    /// Configures an explicit device-local application storage root used to store per-vault
    /// runtime state (`index.sqlite3`, `index-recovery.json`, `history/`, `sync/`) outside the
    /// vault directory even when no `device` `config.nom` path is attached.
    pub(crate) fn set_local_data_dir(&mut self, directory: PathBuf) {
        self.local_data_dir = Some(directory);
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
        let next_rebuild_id = self.next_rebuild_id.wrapping_add(1).max(1);
        let (prepared, transition) = {
            let vault = self.open_vault_mut()?;
            let transition = vault.index_mut().begin_rebuilding();
            let prepared = vault.index().prepare_rebuild(
                vault_epoch,
                content_revision,
                Some(next_rebuild_id),
                vault.files().root_directory().to_path_buf(),
                plugins.rulesets_arc(),
            );
            (prepared, transition)
        };
        self.next_rebuild_id = next_rebuild_id;
        self.in_flight_rebuilds.insert(next_rebuild_id);
        self.rebuild_started_at
            .insert(next_rebuild_id, Instant::now());
        let mut sink = EventLogSink::new(events, logging.store_mut(), vault_epoch, active_source);
        sink.record_log_lazy(
            LogLevel::Debug,
            &LogSource::CoreSubsystem(LogSubsystem::Index),
            "index.rebuild_started",
            None,
            |fields| {
                fields.insert("rebuild_id".to_owned(), next_rebuild_id.to_string());
                fields.insert("vault_epoch".to_owned(), vault_epoch.to_string());
            },
        );
        if let Some(health) = transition {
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
        if let Some(vault) = self.active.as_mut() {
            vault.index_mut().prepare_for_close();
        }
        self.active = None;
        if let Some((removed_id, removed_dir)) = self.pending_removed_vault_state_dir.take() {
            if resolve_vault_local_dir(deps.config, &removed_id).as_deref()
                == Some(removed_dir.as_path())
            {
                let mut sink = EventLogSink::new(
                    deps.events,
                    deps.logging.store_mut(),
                    outgoing_epoch,
                    deps.active_source,
                );
                cleanup_removed_vault_runtime_files(&removed_dir, &removed_id, &mut sink);
                let _ = fs::remove_dir(&removed_dir);
            }
        }
        self.in_flight_rebuilds.clear();
        self.rebuild_started_at.clear();
        self.committed_rebuild_watermark = 0;
        deps.config.detach_vault_local();
        deps.settings.detach_vault();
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
            |fields| {
                fields.insert("vault".to_owned(), vault_basename_label(&previous_path));
                fields.insert("vault_epoch".to_owned(), outgoing_epoch.to_string());
            },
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
        let rebuild_id = built.rebuild_id();
        let duration_ms = rebuild_id
            .and_then(|token| self.rebuild_started_at.remove(&token))
            .map(|started| u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX));
        if vault_epoch != built.vault_epoch() {
            let mut sink =
                EventLogSink::new(events, logging.store_mut(), vault_epoch, active_source);
            sink.record_log_lazy(
                LogLevel::Warn,
                &LogSource::CoreSubsystem(LogSubsystem::Index),
                "index.rebuild_discarded_stale",
                None,
                |fields| {
                    fields.insert("vault_epoch".to_owned(), vault_epoch.to_string());
                    fields.insert("prepared_epoch".to_owned(), built.vault_epoch().to_string());
                    if let Some(token) = rebuild_id {
                        fields.insert("rebuild_id".to_owned(), token.to_string());
                    }
                },
            );
            return Err(CoreError::StaleVaultEpoch);
        }
        if let Some(token) = rebuild_id {
            if token <= self.committed_rebuild_watermark {
                if let Some(vault) = self.active.as_ref() {
                    if vault.index().health_status() == IndexHealthStatus::Current {
                        return vault.index().get_stats();
                    }
                }
            }
        }
        let content_changed = events.content_revision() != built.content_revision();
        let exclusions_changed = self.active.as_ref().is_some_and(|vault| {
            vault.files().exclusions().fingerprint() != built.exclusion_fingerprint()
        });
        let needs_catchup_sync = content_changed || exclusions_changed;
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
                    if needs_catchup_sync {
                        swapped_index.sync_from_vault_directory_with_exclusions(
                            files.root_directory(),
                            plugins.ruleset_registry(),
                            files.exclusions(),
                        )
                    } else {
                        Ok(built.stats().clone())
                    }
                },
            );
            match swap_result {
                Ok((mut stats, health_change)) => {
                    stats.index_status = index.health_status();
                    self.in_flight_rebuilds.clear();
                    self.rebuild_started_at.clear();
                    self.committed_rebuild_watermark = self.next_rebuild_id;
                    Ok((stats, health_change))
                }
                Err(error) => {
                    if let Some(token) = rebuild_id {
                        if token > self.committed_rebuild_watermark
                            && !self.in_flight_rebuilds.remove(&token)
                        {
                            let _ = self.in_flight_rebuilds.pop_first();
                        }
                    }
                    let health_change = if !self.in_flight_rebuilds.is_empty() {
                        None
                    } else if index.has_live_connection() {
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
                        fields.insert("catchup_sync".to_owned(), needs_catchup_sync.to_string());
                        if let Some(token) = rebuild_id {
                            fields.insert("rebuild_id".to_owned(), token.to_string());
                        }
                        if let Some(elapsed) = duration_ms {
                            fields.insert("duration_ms".to_owned(), elapsed.to_string());
                        }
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
                let degraded = health_change
                    .as_ref()
                    .is_some_and(|snapshot| snapshot.status == IndexHealthStatus::Degraded);
                sink.record_log_lazy(
                    LogLevel::Error,
                    &LogSource::CoreSubsystem(LogSubsystem::Index),
                    "index.rebuild_failed",
                    Some(error.public_message()),
                    |fields| {
                        fields.insert("error_code".to_owned(), error.code().to_owned());
                        fields.insert("vault_epoch".to_owned(), vault_epoch.to_string());
                        fields.insert("degraded".to_owned(), degraded.to_string());
                        if let Some(token) = rebuild_id {
                            fields.insert("rebuild_id".to_owned(), token.to_string());
                        }
                        if let Some(elapsed) = duration_ms {
                            fields.insert("duration_ms".to_owned(), elapsed.to_string());
                        }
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
        self.fail_index_rebuild_for_token(vault_epoch, None, error, events, logging, active_source);
    }

    /// Transitions the active vault index to [`IndexHealthStatus::Degraded`] when an off-lock
    /// staging rebuild identified by `(vault_epoch, rebuild_id)` fails and no peer rebuild
    /// remains in flight or has already committed cleanly in this epoch.
    pub(crate) fn fail_index_rebuild_for_token(
        &mut self,
        vault_epoch: u64,
        rebuild_id: Option<u64>,
        error: &CoreError,
        events: &mut EventBus,
        logging: &mut LogService,
        active_source: MutationSource,
    ) {
        if self.session.vault_epoch() != vault_epoch || self.active.is_none() {
            return;
        }
        let should_degrade = match rebuild_id {
            Some(token) => {
                if token <= self.committed_rebuild_watermark
                    || !self.in_flight_rebuilds.remove(&token)
                {
                    return;
                }
                self.in_flight_rebuilds.is_empty()
            }
            None => {
                if self.in_flight_rebuilds.is_empty() {
                    if self.committed_rebuild_watermark > 0 {
                        return;
                    }
                    true
                } else {
                    let _ = self.in_flight_rebuilds.pop_first();
                    self.in_flight_rebuilds.is_empty()
                }
            }
        };

        let duration_ms = rebuild_id
            .and_then(|token| self.rebuild_started_at.remove(&token))
            .map(|started| u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX));
        let transition = if should_degrade {
            self.active
                .as_mut()
                .and_then(|vault| vault.index_mut().mark_degraded(sanitize_index_error(error)))
        } else {
            None
        };
        let mut sink = EventLogSink::new(events, logging.store_mut(), vault_epoch, active_source);
        sink.record_log_lazy(
            LogLevel::Error,
            &LogSource::CoreSubsystem(LogSubsystem::Index),
            "index.rebuild_failed",
            Some(error.public_message()),
            |fields| {
                fields.insert("error_code".to_owned(), error.code().to_owned());
                fields.insert("vault_epoch".to_owned(), vault_epoch.to_string());
                fields.insert("degraded".to_owned(), should_degrade.to_string());
                if let Some(token) = rebuild_id {
                    fields.insert("rebuild_id".to_owned(), token.to_string());
                }
                if let Some(elapsed) = duration_ms {
                    fields.insert("duration_ms".to_owned(), elapsed.to_string());
                }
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
        ensure_target_path_absent(&target_fs_path)?;
        let _ = registry::plan_vault_registration(deps.config.store(), target_vault_path.as_str())?;

        let snapshot = match self.open_vault(target_vault_path.as_str(), seed_if_empty, deps) {
            Ok(snapshot) => snapshot,
            Err(error) => {
                remove_created_vault_dir_if_present(&target_fs_path);
                let mut sink = EventLogSink::new(
                    deps.events,
                    deps.logging.store_mut(),
                    self.session.vault_epoch(),
                    deps.active_source,
                );
                sink.record_log_lazy(
                    LogLevel::Error,
                    &LogSource::CoreSubsystem(LogSubsystem::Core),
                    "vault.create_failed",
                    Some(error.public_message()),
                    |fields| {
                        fields.insert("error_code".to_owned(), error.code().to_owned());
                    },
                );
                return Err(error);
            }
        };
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
        if registry::is_windows_drive_root(&entry.path) || entry.name.contains(':') {
            return Err(CoreError::InvalidVaultName);
        }
        let validated_parent = VaultPath::parse(new_parent_path)?;
        let destination_parent = PathBuf::from(validated_parent.as_str());
        if !destination_parent.is_dir() {
            return Err(CoreError::VaultNotFound);
        }
        if registry::is_same_or_descendant_path(validated_parent.as_str(), &entry.path) {
            return Err(CoreError::VaultMoveIntoSelf);
        }
        let source_path = Path::new(&entry.path);
        if !source_path.is_dir() {
            return Err(CoreError::VaultNotFound);
        }
        let canonical_source = fs::canonicalize(source_path)?;
        let canonical_destination = fs::canonicalize(&destination_parent)?;
        if strip_path_prefix_with_case(&canonical_destination, &canonical_source, cfg!(windows))
            .is_some()
        {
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
        let started = Instant::now();
        let validated = VaultPath::parse(raw_path)?;
        let planned = registry::plan_vault_registration(deps.config.store(), validated.as_str())?;
        let _ = self.close_vault(deps);

        let root_directory = PathBuf::from(validated.as_str());
        ensure_vault_directories(&root_directory)?;
        let internal_dir = root_directory.join(INTERNAL_METADATA_DIRECTORY);
        let vault_config_path = internal_dir.join(CONFIG_FILE_NAME);

        deps.config.attach_default_if_unset(&vault_config_path)?;
        let log_root = deps
            .config
            .config_path()
            .and_then(Path::parent)
            .or(self.local_data_dir.as_deref())
            .unwrap_or(internal_dir.as_path());
        deps.logging.configure_default_directory_under(log_root);
        let mut stream_switched = deps
            .logging
            .set_vault_context_with_id(Some(validated.as_str()), Some(planned.id.as_str()));
        deps.logging.sync_from_config(deps.config.document());

        let (snapshot, external_count, recovery, mount_stream_switched) = match self
            .mount_vault_subsystems(&validated, Some(&planned.id), seed_if_empty, deps)
        {
            Ok(mounted) => mounted,
            Err(error) => {
                let elapsed_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
                let mut sink = EventLogSink::new(
                    deps.events,
                    deps.logging.store_mut(),
                    self.session.vault_epoch(),
                    deps.active_source,
                );
                sink.record_log_lazy(
                    LogLevel::Error,
                    &LogSource::CoreSubsystem(LogSubsystem::Core),
                    "vault.open_failed",
                    Some(error.public_message()),
                    |fields| {
                        fields.insert("error_code".to_owned(), error.code().to_owned());
                        fields.insert("duration_ms".to_owned(), elapsed_ms.to_string());
                    },
                );
                return Err(error);
            }
        };
        stream_switched |= mount_stream_switched;

        let registered =
            match registry::commit_planned_vault_registration(deps.config.store_mut(), &planned) {
                Ok(entry) => entry,
                Err(error) => {
                    self.rollback_mounted_vault(deps);
                    let elapsed_ms =
                        u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
                    let mut sink = EventLogSink::new(
                        deps.events,
                        deps.logging.store_mut(),
                        self.session.vault_epoch(),
                        deps.active_source,
                    );
                    sink.record_log_lazy(
                        LogLevel::Error,
                        &LogSource::CoreSubsystem(LogSubsystem::Core),
                        "vault.open_failed",
                        Some(error.public_message()),
                        |fields| {
                            fields.insert("error_code".to_owned(), error.code().to_owned());
                            fields.insert("duration_ms".to_owned(), elapsed_ms.to_string());
                        },
                    );
                    return Err(error);
                }
            };

        let open_epoch = self.session.vault_epoch();
        let duration_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
        let mut sink = EventLogSink::new(
            deps.events,
            deps.logging.store_mut(),
            open_epoch,
            deps.active_source,
        );
        let recorded_open = sink.record_log_lazy(
            LogLevel::Info,
            &LogSource::CoreSubsystem(LogSubsystem::Core),
            "vault.open",
            None,
            |fields| {
                fields.insert("vault_id".to_owned(), registered.id.clone());
                fields.insert("vault_epoch".to_owned(), open_epoch.to_string());
                fields.insert("seed_if_empty".to_owned(), seed_if_empty.to_string());
                fields.insert("duration_ms".to_owned(), duration_ms.to_string());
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
        if stream_switched && !recorded_open {
            sink.emit_log_update_if_recorded(true);
        }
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
            None,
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
        let started = Instant::now();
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
        let duration_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);

        let mut sink = EventLogSink::new(events, logging.store_mut(), vault_epoch, active_source);
        for health in transitions {
            sink.emit(CoreEvent::IndexHealthChanged { health });
        }
        match result {
            Ok(report) => {
                if report.health.status == IndexHealthStatus::Current {
                    self.in_flight_rebuilds.clear();
                    self.rebuild_started_at.clear();
                    self.committed_rebuild_watermark = self.next_rebuild_id;
                }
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
                        fields.insert("duration_ms".to_owned(), duration_ms.to_string());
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
                        fields.insert("duration_ms".to_owned(), duration_ms.to_string());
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
        &mut self,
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
        let mut plugin_policy_changed = false;
        let mut vault_local_detached = false;
        if deps.config.vault_local_id() == Some(vault_id) {
            deps.config.detach_vault_local();
            vault_local_detached = true;
            plugin_policy_changed = deps.plugins.sync_policy_from_config(deps.config);
        }
        if deps.settings.vault_local_id() == Some(vault_id) {
            deps.settings.detach_vault();
        }
        if let Some(settings_local_path) = deps.settings.resolve_vault_local_settings_path(vault_id)
        {
            let _ = delete_regular_file_checked(&settings_local_path);
        }
        if vault_local_detached {
            let _ = self.sync_exclusions_from_config(
                deps.config,
                deps.plugins,
                deps.events,
                deps.logging,
                deps.active_source,
            );
        }
        let mut sink = EventLogSink::new(
            deps.events,
            deps.logging.store_mut(),
            self.session.vault_epoch(),
            deps.active_source,
        );
        if plugin_policy_changed {
            deps.plugins
                .sync_active_rulesets(self.active.as_mut(), &mut sink);
            sink.emit(CoreEvent::PluginsChanged);
        }
        let local_dir = resolve_vault_local_dir(deps.config, vault_id);
        let is_active_vault = local_dir.as_deref().is_some_and(|dir| {
            self.active
                .as_ref()
                .is_some_and(|vault| vault.runtime_state_dir() == dir)
        });
        if let Some(ref dir) = local_dir {
            cleanup_removed_vault_config_and_workspace_files(dir, vault_id, &mut sink);
            if is_active_vault {
                self.pending_removed_vault_state_dir = Some((vault_id.to_owned(), dir.clone()));
            } else {
                cleanup_removed_vault_runtime_files(dir, vault_id, &mut sink);
                let _ = fs::remove_dir(dir);
            }
        }
        sink.record_log_lazy(
            LogLevel::Info,
            &LogSource::CoreSubsystem(LogSubsystem::Core),
            "vault.removed",
            None,
            |fields| {
                fields.insert("vault_id".to_owned(), vault_id.to_owned());
            },
        );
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
        if registry::is_windows_drive_root(&entry.path) || entry.name.contains(':') {
            return Err(CoreError::InvalidVaultName);
        }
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

    /// Synchronizes active vault-level path exclusion rules from effective `core.excluded_paths`,
    /// atomically swapping [`FileStore`] / [`CoreReadHandle`] and reconciling the `SQLite` index.
    pub(crate) fn sync_exclusions_from_config(
        &mut self,
        config: &ConfigService,
        plugins: &PluginService,
        events: &mut EventBus,
        logging: &mut LogService,
        active_source: MutationSource,
    ) -> bool {
        self.sync_exclusions_with_rules(
            config.vault_exclusion_rules(),
            plugins,
            events,
            logging,
            active_source,
        )
    }

    /// Applies an explicit [`PathExclusionSet`] onto the active vault's [`FileStore`] and
    /// [`CoreReadHandle`], reconciling the `SQLite` index whenever rules changed.
    pub(crate) fn sync_exclusions_with_rules(
        &mut self,
        next_rules: stratomicon_library::PathExclusionSet,
        plugins: &PluginService,
        events: &mut EventBus,
        logging: &mut LogService,
        active_source: MutationSource,
    ) -> bool {
        let Some(vault) = self.active.as_mut() else {
            return false;
        };
        let next_exclusions = std::sync::Arc::new(next_rules);
        let pattern_count = next_exclusions.patterns().len();
        if !vault.update_exclusions(next_exclusions) {
            return false;
        }
        let vault_epoch = self.session.vault_epoch();
        self.read_handle.publish_active_vault(
            vault_epoch,
            vault.files_arc(),
            vault.index().read_pool_arc(),
        );

        let mut sink = EventLogSink::new(events, logging.store_mut(), vault_epoch, active_source);
        let (files, index, _history) = vault.parts_mut();
        match index.health_status() {
            IndexHealthStatus::Degraded => {
                sink.record_log_lazy(
                    LogLevel::Warn,
                    &LogSource::CoreSubsystem(LogSubsystem::Index),
                    "index.sync_deferred",
                    None,
                    |fields| {
                        fields.insert("reason".to_owned(), "degraded".to_owned());
                        fields.insert("patterns".to_owned(), pattern_count.to_string());
                    },
                );
                sink.emit(CoreEvent::IndexRebuilt {
                    stats: IndexStats {
                        index_status: IndexHealthStatus::Degraded,
                        ..IndexStats::default()
                    },
                });
                return true;
            }
            IndexHealthStatus::Rebuilding => {
                sink.record_log_lazy(
                    LogLevel::Warn,
                    &LogSource::CoreSubsystem(LogSubsystem::Index),
                    "index.sync_deferred",
                    None,
                    |fields| {
                        fields.insert("reason".to_owned(), "rebuilding".to_owned());
                        fields.insert("patterns".to_owned(), pattern_count.to_string());
                    },
                );
                if let Some(health) = index.mark_full_rebuild_required_during_rebuild() {
                    sink.emit(CoreEvent::IndexHealthChanged { health });
                }
                return true;
            }
            IndexHealthStatus::Current | IndexHealthStatus::Dirty => {}
        }

        match index.sync_from_vault_directory(files.root_directory(), plugins.ruleset_registry()) {
            Ok(stats) => {
                sink.record_log_lazy(
                    LogLevel::Info,
                    &LogSource::CoreSubsystem(LogSubsystem::Index),
                    "index.exclusions_synced",
                    None,
                    |fields| {
                        fields.insert("entities".to_owned(), stats.entity_count.to_string());
                        fields.insert("patterns".to_owned(), pattern_count.to_string());
                    },
                );
                sink.emit(CoreEvent::IndexRebuilt { stats });
            }
            Err(error) => {
                let transition = index.mark_degraded(sanitize_index_error(&error));
                sink.record_log_lazy(
                    LogLevel::Error,
                    &LogSource::CoreSubsystem(LogSubsystem::Index),
                    "index.exclusions_sync_failed",
                    Some(error.public_message()),
                    |fields| {
                        fields.insert("error_code".to_owned(), error.code().to_owned());
                    },
                );
                if let Some(health) = transition {
                    sink.emit(CoreEvent::IndexHealthChanged { health });
                }
            }
        }
        true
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
        ensure_target_path_absent(&target_dir)?;
        verify_existing_non_symlink_directory(&source_dir, SYMLINK_SOURCE_DIRECTORY_MESSAGE)?;
        let canonical_source = fs::canonicalize(&source_dir)?;
        let active_relocation = classify_active_vault_relocation(
            self.active.as_ref(),
            &initial_registry,
            &entry,
            &canonical_source,
            target_str,
        )?;

        let active_affected = !matches!(active_relocation, ActiveVaultRelocation::NotAffected);
        if active_affected {
            let _ = self.close_vault(deps);
        }

        deps.logging.flush_and_close_active_file();
        if let Err(move_error) = registry::move_directory_with_fallback(&source_dir, &target_dir) {
            let rolled_back = match &active_relocation {
                ActiveVaultRelocation::ExactActive => self
                    .reopen_moved_active_vault(&entry.path, Some(entry.id.clone()), deps)
                    .is_ok(),
                ActiveVaultRelocation::CanonicalAlias {
                    original_path,
                    original_vault_id,
                }
                | ActiveVaultRelocation::NestedActive {
                    original_path,
                    original_vault_id,
                    ..
                } => self
                    .reopen_moved_active_vault(original_path, original_vault_id.clone(), deps)
                    .is_ok(),
                ActiveVaultRelocation::NotAffected => true,
            };
            let mut sink = EventLogSink::new(
                deps.events,
                deps.logging.store_mut(),
                self.session.vault_epoch(),
                deps.active_source,
            );
            sink.record_log_lazy(
                LogLevel::Error,
                &LogSource::CoreSubsystem(LogSubsystem::Core),
                "vault.relocate_failed",
                Some(move_error.public_message()),
                |fields| {
                    fields.insert("vault_id".to_owned(), entry.id.clone());
                    fields.insert("action".to_owned(), log_event_name.to_owned());
                    fields.insert("error_code".to_owned(), move_error.code().to_owned());
                    fields.insert("rolled_back".to_owned(), rolled_back.to_string());
                },
            );
            return Err(move_error);
        }

        deps.config
            .remap_config_path_prefix(&source_dir, &target_dir);
        deps.settings.remap_path_prefix(&source_dir, &target_dir);
        deps.logging
            .remap_log_directory_prefix(&source_dir, &target_dir);
        let open_path_after = match &active_relocation {
            ActiveVaultRelocation::ExactActive | ActiveVaultRelocation::CanonicalAlias { .. } => {
                Some(target_str.to_owned())
            }
            ActiveVaultRelocation::NestedActive { relocated_path, .. } => {
                Some(relocated_path.clone())
            }
            ActiveVaultRelocation::NotAffected => self
                .active
                .as_ref()
                .map(|vault| vault.files().vault_path().as_str().to_owned()),
        };
        let (updated_entry, mut refreshed_registry) = registry::update_vault_entry_path(
            deps.config.store_mut(),
            &entry.id,
            target_str,
            open_path_after.as_deref(),
        )?;

        let snapshot = match active_relocation {
            ActiveVaultRelocation::NotAffected => None,
            ActiveVaultRelocation::ExactActive | ActiveVaultRelocation::CanonicalAlias { .. } => {
                Some(self.reopen_moved_active_vault(
                    target_str,
                    Some(updated_entry.id.clone()),
                    deps,
                )?)
            }
            ActiveVaultRelocation::NestedActive {
                original_vault_id,
                relocated_path,
                ..
            } => {
                let reopen_vault_id = match original_vault_id {
                    Some(nested_id) if nested_id != entry.id => {
                        let (_, updated_registry) = registry::update_vault_entry_path(
                            deps.config.store_mut(),
                            &nested_id,
                            &relocated_path,
                            Some(relocated_path.as_str()),
                        )?;
                        refreshed_registry = updated_registry;
                        Some(nested_id)
                    }
                    other => other,
                };
                Some(self.reopen_moved_active_vault(&relocated_path, reopen_vault_id, deps)?)
            }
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
                fields.insert("active_affected".to_owned(), active_affected.to_string());
                fields.insert("reopened".to_owned(), snapshot.is_some().to_string());
            },
        );
        sink.emit(CoreEvent::VaultRegistryChanged);

        Ok(VaultMutationResult {
            active_vault_changed: active_affected,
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
    ) -> Result<(VaultSnapshot, usize, StartupRecoveryOutcome, bool), CoreError> {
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
        let (settings_local_warn, settings_shared_warn) = deps
            .settings
            .attach_vault(vault_id, Some(Path::new(validated.as_str())));
        if settings_local_warn.is_some() || settings_shared_warn.is_some() {
            let mut sink = EventLogSink::new(
                deps.events,
                deps.logging.store_mut(),
                pre_open_epoch,
                deps.active_source,
            );
            if let Some(reason) = settings_local_warn {
                sink.record_log_lazy(
                    LogLevel::Warn,
                    &LogSource::CoreSubsystem(LogSubsystem::Core),
                    "settings.vault_local.load_failed",
                    None,
                    |fields| {
                        fields.insert("reason".to_owned(), reason.to_owned());
                    },
                );
            }
            if let Some(reason) = settings_shared_warn {
                sink.record_log_lazy(
                    LogLevel::Warn,
                    &LogSource::CoreSubsystem(LogSubsystem::Core),
                    "settings.vault_shared.load_failed",
                    None,
                    |fields| {
                        fields.insert("reason".to_owned(), reason.to_owned());
                    },
                );
            }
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
            match deps.plugins.read_active_core_vault_seeds() {
                Ok(seeds) => seeds,
                Err(error) => {
                    rollback_failed_vault_open(deps, pre_open_epoch);
                    return Err(error);
                }
            }
        } else {
            Vec::new()
        };
        let exclusions = std::sync::Arc::new(deps.config.vault_exclusion_rules());
        let runtime_state_target = resolve_vault_runtime_state_target(
            deps.config,
            self.local_data_dir.as_deref(),
            vault_id,
        );
        let (opened, recovery) = match OpenVault::open_with_exclusions(
            validated.as_str(),
            runtime_state_target,
            &seeds,
            deps.plugins.ruleset_registry(),
            exclusions,
        ) {
            Ok(pair) => pair,
            Err(error) => {
                rollback_failed_vault_open(deps, pre_open_epoch);
                return Err(error);
            }
        };
        let snapshot = match QueryService::new(&opened).snapshot() {
            Ok(snapshot) => snapshot,
            Err(error) => {
                drop(opened);
                rollback_failed_vault_open(deps, pre_open_epoch);
                return Err(error);
            }
        };
        let opened_vault_path = opened.files().vault_path().clone();
        let stream_switched = deps
            .logging
            .set_vault_context_with_id(Some(opened_vault_path.as_str()), vault_id);
        let files_arc = opened.files_arc();
        let read_pool_arc = opened.index().read_pool_arc();
        self.active = Some(opened);
        self.in_flight_rebuilds.clear();
        self.rebuild_started_at.clear();
        self.committed_rebuild_watermark = 0;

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
        Ok((snapshot, external_count, recovery, stream_switched))
    }

    /// Reopens a relocated active vault and refreshes session, logger, `vault_shared`, `vault_local`, and plugins.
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
        deps.config
            .attach_default_if_unset(&internal_dir.join(CONFIG_FILE_NAME))?;

        let log_root = deps
            .config
            .config_path()
            .and_then(Path::parent)
            .or(self.local_data_dir.as_deref())
            .unwrap_or(internal_dir.as_path());
        deps.logging.configure_default_directory_under(log_root);
        let mut stream_switched = deps
            .logging
            .set_vault_context_with_id(Some(validated.as_str()), vault_id.as_deref());

        let (snapshot, external_count, recovery, mount_stream_switched) =
            self.mount_vault_subsystems(&validated, vault_id.as_deref(), false, deps)?;
        stream_switched |= mount_stream_switched;

        let open_epoch = self.session.vault_epoch();
        let mut sink = EventLogSink::new(
            deps.events,
            deps.logging.store_mut(),
            open_epoch,
            deps.active_source,
        );
        let recorded_reopen = sink.record_log_lazy(
            LogLevel::Info,
            &LogSource::CoreSubsystem(LogSubsystem::Core),
            "vault.reopen",
            None,
            |fields| {
                if let Some(id) = vault_id.as_deref() {
                    fields.insert("vault_id".to_owned(), id.to_owned());
                }
                fields.insert("vault_epoch".to_owned(), open_epoch.to_string());
                fields.insert(
                    "entities".to_owned(),
                    snapshot.stats.entity_count.to_string(),
                );
                fields.insert("external_plugins".to_owned(), external_count.to_string());
            },
        );
        if stream_switched && !recorded_reopen {
            sink.emit_log_update_if_recorded(true);
        }
        sink.emit(CoreEvent::VaultOpened {
            stats: snapshot.stats.clone(),
            vault_id,
            vault_path: snapshot.vault_path.clone(),
        });
        record_startup_recovery_outcome(&mut sink, &recovery);
        sink.emit(CoreEvent::PluginsChanged);
        Ok(snapshot)
    }

    /// Rolls back an already-mounted [`OpenVault`] if persisting registration into `config.nom` fails.
    fn rollback_mounted_vault(&mut self, deps: &mut VaultLifecycleDeps<'_>) {
        let outgoing_epoch = self.session.vault_epoch();
        self.read_handle.clear_active_vault();
        self.active = None;
        self.in_flight_rebuilds.clear();
        self.rebuild_started_at.clear();
        self.committed_rebuild_watermark = 0;
        deps.workspace.detach_vault();
        self.session.mark_vault_closed();
        rollback_failed_vault_open(deps, outgoing_epoch);
    }
}

impl Drop for VaultSession {
    fn drop(&mut self) {
        self.read_handle.clear_active_vault();
    }
}

/// Relationship between the currently open vault and a registered vault being relocated on disk.
enum ActiveVaultRelocation {
    /// Active vault aliases the same canonical directory as `source_dir` through a symlink or alternate spelling.
    CanonicalAlias {
        original_path: String,
        original_vault_id: Option<String>,
    },
    /// Active vault matches the relocated entry's exact normalized lexical path.
    ExactActive,
    /// Active vault resides lexically or canonically nested inside the relocated directory tree.
    NestedActive {
        original_path: String,
        original_vault_id: Option<String>,
        relocated_path: String,
    },
    /// Active vault is absent or physically disjoint from the relocated directory tree.
    NotAffected,
}

/// Outcome of verifying one optional subdirectory beneath a canonical parent directory.
enum SubdirVerification {
    Missing,
    Rejected,
    Valid(PathBuf),
}

/// Classifies how the currently open vault relates lexically and canonically to a vault being relocated.
fn classify_active_vault_relocation(
    active: Option<&OpenVault>,
    registry_snapshot: &VaultRegistrySnapshot,
    entry: &VaultEntry,
    canonical_source: &Path,
    target_str: &str,
) -> Result<ActiveVaultRelocation, CoreError> {
    let Some(vault) = active else {
        return Ok(ActiveVaultRelocation::NotAffected);
    };
    let active_path = vault.files().vault_path().as_str();
    if registry::is_same_vault_path(active_path, &entry.path) {
        return Ok(ActiveVaultRelocation::ExactActive);
    }

    let original_vault_id = registry_snapshot
        .vaults
        .iter()
        .find(|candidate| registry::is_same_vault_path(&candidate.path, active_path))
        .map(|candidate| candidate.id.clone());

    if let Some(canonical_suffix) = strip_path_prefix_with_case(
        vault.files().canonical_root(),
        canonical_source,
        cfg!(windows),
    ) {
        if canonical_suffix.as_os_str().is_empty() {
            return Ok(ActiveVaultRelocation::CanonicalAlias {
                original_path: active_path.to_owned(),
                original_vault_id,
            });
        }
        let relocated_path = join_vault_path_suffix(target_str, &canonical_suffix)?;
        return Ok(ActiveVaultRelocation::NestedActive {
            original_path: active_path.to_owned(),
            original_vault_id,
            relocated_path,
        });
    }

    if registry::is_same_or_descendant_path(active_path, &entry.path) {
        if let Some(lexical_suffix) = strip_path_prefix_with_case(
            Path::new(active_path),
            Path::new(&entry.path),
            cfg!(windows),
        ) {
            if !lexical_suffix.as_os_str().is_empty() {
                let relocated_path = join_vault_path_suffix(target_str, &lexical_suffix)?;
                return Ok(ActiveVaultRelocation::NestedActive {
                    original_path: active_path.to_owned(),
                    original_vault_id,
                    relocated_path,
                });
            }
        }
    }

    Ok(ActiveVaultRelocation::NotAffected)
}

/// Best-effort deletes disposable device-local `workspace_state.json` and `vault_local` `config.nom`.
fn cleanup_removed_vault_config_and_workspace_files(
    local_dir: &Path,
    vault_id: &str,
    sink: &mut EventLogSink<'_>,
) {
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
    let _ = delete_regular_file_checked(&local_dir.join(LOCAL_SETTINGS_FILE_NAME));
}

/// Best-effort deletes per-vault `SQLite` index, recovery ledger, history, and sync runtime files
/// inside a verified non-symlink `<state_root>/vaults/<vault_id>` directory.
fn cleanup_removed_vault_runtime_files(
    local_dir: &Path,
    vault_id: &str,
    sink: &mut EventLogSink<'_>,
) {
    cleanup_index_runtime_files(local_dir);
    let mut history_store = HistoryStore::new(local_dir);
    if let Err(error) = history_store.purge_vault() {
        sink.record_log_lazy(
            LogLevel::Warn,
            &LogSource::CoreSubsystem(LogSubsystem::Core),
            "history.cleanup_failed",
            None,
            |fields| {
                fields.insert("error_code".to_owned(), error.code().to_owned());
                fields.insert("vault_id".to_owned(), vault_id.to_owned());
            },
        );
    }
    let sync_store = SyncLocalStore::new(local_dir);
    if let Err(error) = sync_store.purge_all_files() {
        let core_error = error.into_core_error();
        sink.record_log_lazy(
            LogLevel::Warn,
            &LogSource::CoreSubsystem(LogSubsystem::Core),
            "sync.store.cleanup_failed",
            None,
            |fields| {
                fields.insert("error_code".to_owned(), core_error.code().to_owned());
                fields.insert("vault_id".to_owned(), vault_id.to_owned());
            },
        );
    }
}

/// Verifies via `symlink_metadata` that `path` does not exist on disk (catching dangling symlinks).
fn ensure_target_path_absent(path: &Path) -> Result<(), CoreError> {
    match fs::symlink_metadata(path) {
        Ok(_) => Err(CoreError::TargetPathExists),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        Err(error) => Err(CoreError::Io(error)),
    }
}

/// Joins a normalized vault prefix and relative path suffix into a validated [`VaultPath`] string.
fn join_vault_path_suffix(base_vault_path: &str, suffix: &Path) -> Result<String, CoreError> {
    let mut combined = base_vault_path.trim_end_matches('/').to_owned();
    for component in suffix.components() {
        let segment = component
            .as_os_str()
            .to_str()
            .ok_or(CoreError::InvalidVaultPathSegment)?;
        combined.push('/');
        combined.push_str(segment);
    }
    Ok(VaultPath::parse(&combined)?.as_str().to_owned())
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

/// Best-effort removes a newly created non-symlink vault directory after `create_vault` fails.
fn remove_created_vault_dir_if_present(path: &Path) {
    if let Ok(metadata) = fs::symlink_metadata(path) {
        if !is_symlink_or_reparse_point(&metadata) && metadata.is_dir() {
            let _ = fs::remove_dir_all(path);
        }
    }
}

/// Resolves the device-local runtime state strategy (`index.sqlite3`, `index-recovery.json`,
/// `history/`, `sync/`) using strict precedence:
/// 1. `FixedDir(<config_parent>/vaults/<vault_id>)` when a `device` `config.nom` path is attached
///    and `vault_id` is a valid 10-character Base62 identifier (never falls back into `<vault_root>`
///    on symlink tampering; downstream stores fail closed).
/// 2. `LocalDataRoot(<local_data_dir>)` when an explicit local data directory is configured
///    without a persisted `config.nom` vault registry (keyed deterministically by `FileStore`'s
///    verified canonical vault root).
/// 3. `VaultInternal` (`<vault_root>/.stratomicon`) only for unconfigured in-memory test sessions.
fn resolve_vault_runtime_state_target(
    config: &ConfigService,
    local_data_dir: Option<&Path>,
    vault_id: Option<&str>,
) -> VaultRuntimeStateTarget {
    if let Some(config_parent) = config.config_path().and_then(Path::parent) {
        if let Some(id) = vault_id.filter(|candidate| is_valid_entity_id(candidate)) {
            return VaultRuntimeStateTarget::FixedDir(
                config_parent.join(VAULTS_LOCAL_SUBDIRECTORY).join(id),
            );
        }
    }
    if let Some(local_root) = local_data_dir {
        return VaultRuntimeStateTarget::LocalDataRoot(local_root.to_path_buf());
    }
    VaultRuntimeStateTarget::VaultInternal
}

/// Resolves `<state_root>/vaults/<vault_id>` for a validated 10-character Base62 `vault_id`,
/// rejecting symlinked, reparse-point, non-directory, or escaping `vaults/` or `<vault_id>/` paths.
fn resolve_vault_local_dir(config: &ConfigService, vault_id: &str) -> Option<PathBuf> {
    if !is_valid_entity_id(vault_id) {
        return None;
    }
    let parent = config.config_path()?.parent()?;
    let canonical_parent = fs::canonicalize(parent).ok()?;
    let vaults_dir = parent.join(VAULTS_LOCAL_SUBDIRECTORY);
    let local_dir = vaults_dir.join(vault_id);

    let canonical_vaults = match verify_non_symlink_subdir(&canonical_parent, &vaults_dir) {
        SubdirVerification::Missing => return Some(local_dir),
        SubdirVerification::Rejected => return None,
        SubdirVerification::Valid(path) => path,
    };
    match verify_non_symlink_subdir(&canonical_vaults, &local_dir) {
        SubdirVerification::Missing | SubdirVerification::Valid(_) => Some(local_dir),
        SubdirVerification::Rejected => None,
    }
}

/// Extracts a privacy-safe directory leaf label from a normalized vault path for diagnostic logs.
fn vault_basename_label(vault_path: &str) -> String {
    Path::new(vault_path)
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| "vault".to_owned())
}

/// Cleans up partial external plugin, `vault_local`, ruleset, and logger state after a failed vault open.
fn rollback_failed_vault_open(deps: &mut VaultLifecycleDeps<'_>, vault_epoch: u64) {
    let _ = deps.plugins.clear_external_plugins();
    deps.config.detach_vault_local();
    deps.settings.detach_vault();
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

/// Verifies that `child`, when present under `canonical_parent`, is a real non-symlink directory
/// canonically contained beneath `canonical_parent`.
fn verify_non_symlink_subdir(canonical_parent: &Path, child: &Path) -> SubdirVerification {
    match fs::symlink_metadata(child) {
        Ok(metadata) => {
            if is_symlink_or_reparse_point(&metadata) || !metadata.is_dir() {
                return SubdirVerification::Rejected;
            }
            let Ok(canonical_child) = fs::canonicalize(child) else {
                return SubdirVerification::Rejected;
            };
            if strip_path_prefix_with_case(&canonical_child, canonical_parent, cfg!(windows))
                .is_none()
            {
                return SubdirVerification::Rejected;
            }
            SubdirVerification::Valid(canonical_child)
        }
        Err(error) if error.kind() == ErrorKind::NotFound => SubdirVerification::Missing,
        Err(_) => SubdirVerification::Rejected,
    }
}
