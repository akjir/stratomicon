// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Isolated simulated vault device ([`SimulatedDevice`]), configuration ([`DeviceConfig`]), and
//! typed [`SimulatorError`] executing all local mutations through real [`CoreApi`] / OCC pipelines
//! and productive [`SyncEngine`].

use std::error::Error;
use std::fmt::{Display, Formatter, Result as FmtResult};
use std::fs;
use std::io::{Error as IoError, ErrorKind};
use std::path::{Path, PathBuf};

use stratomicon_library::nom_base::FileNode;
use stratomicon_plugin::PluginDescriptor;

use crate::api::CoreApi;
use crate::clock::SimulatedClock;
use crate::error::CoreError;
use crate::events::{ExternalFileReconcileOutcome, MutationSource};
use crate::fs_util::{is_symlink_or_reparse_point, write_bytes_atomically};
use crate::nom::{
    AppendBlockRequest, ArgumentToken, BlockMoveTarget, BlockUpdatePatch, CreateEntityRequest,
    DeleteBlockRequest, EntityDetail, EntityMutationResult, EntitySummary, IndexStats,
    MoveBlockRequest, NewBlockInput, SetEntityFieldRequest, UpdateBlockRequest,
};
use crate::runtime::RelativeVaultPath;
use crate::settings::{SettingsBucket, SettingsScope, SettingsValue, SettingsWriteOptions};
use crate::storage::files::ensure_contained_target_parent;
use crate::sync::conflict::{SyncConflictReport, SyncStatusSnapshot};
use crate::sync::engine::{SyncCycleSummary, SyncEngine, SyncEngineConfig};
use crate::sync::error::SyncError;
use crate::sync::remote::RemoteError;
use crate::sync::simulated_remote::SimulatedDeviceRemote;

/// Configuration for registering one simulated device inside [`crate::SyncSimulator`].
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DeviceConfig {
    /// Signed clock skew in seconds relative to the simulator master UTC clock.
    pub clock_skew_seconds: i64,
    /// Optional directory containing bundled Core plugins to load for this device.
    pub core_plugins_dir: Option<PathBuf>,
    /// Unique identifier for this simulated device (for example `"vault-a"`).
    pub device_id: String,
    /// Optional Core plugin IDs to exclude when loading `core_plugins_dir` (for plugin version tests).
    pub excluded_core_plugins: Vec<String>,
    /// Configuration passed to this device's productive [`SyncEngine`].
    pub sync_config: SyncEngineConfig,
    /// Optional initial `sync.tombstone_retention_days` (`1..=3650`) configured on this device.
    pub tombstone_retention_days: Option<i64>,
}

impl DeviceConfig {
    /// Creates a minimal device configuration with zero clock skew and default plugins/retention.
    #[must_use]
    pub fn new(device_id: impl Into<String>) -> Self {
        Self {
            clock_skew_seconds: 0,
            core_plugins_dir: None,
            device_id: device_id.into(),
            excluded_core_plugins: Vec::new(),
            sync_config: SyncEngineConfig::default(),
            tombstone_retention_days: None,
        }
    }

    /// Configures signed clock skew in seconds relative to the simulator master UTC clock.
    #[must_use]
    pub const fn with_clock_skew(mut self, skew_seconds: i64) -> Self {
        self.clock_skew_seconds = skew_seconds;
        self
    }

    /// Configures a Core plugins directory loaded into this device's [`CoreApi`].
    #[must_use]
    pub fn with_core_plugins_dir(mut self, directory: impl Into<PathBuf>) -> Self {
        self.core_plugins_dir = Some(directory.into());
        self
    }

    /// Excludes the listed Core plugin identifiers when loading `core_plugins_dir`.
    #[must_use]
    pub fn with_excluded_core_plugins(
        mut self,
        excluded_ids: impl IntoIterator<Item = impl Into<String>>,
    ) -> Self {
        self.excluded_core_plugins = excluded_ids.into_iter().map(Into::into).collect();
        self
    }

    /// Configures an explicit [`SyncEngineConfig`] for this device's [`SyncEngine`].
    #[must_use]
    pub const fn with_sync_config(mut self, sync_config: SyncEngineConfig) -> Self {
        self.sync_config = sync_config;
        self
    }

    /// Configures an explicit `sync.tombstone_retention_days` value on this device.
    #[must_use]
    pub const fn with_tombstone_retention_days(mut self, retention_days: i64) -> Self {
        self.tombstone_retention_days = Some(retention_days);
        self
    }
}

/// Typed error returned by [`crate::SyncSimulator`] and [`SimulatedDevice`] operations.
#[derive(Debug)]
pub enum SimulatorError {
    /// Underlying [`CoreApi`] operation failed.
    Core(CoreError),
    /// Caller attempted to register a device ID that already exists in the simulator.
    DeviceAlreadyExists(String),
    /// Requested device identifier is not registered in the simulator.
    DeviceNotFound(String),
    /// Caller supplied a malformed, traversal-bearing, or unsafe device identifier.
    InvalidDeviceId(String),
    /// Filesystem setup or staging I/O failed.
    Io(IoError),
    /// Remote [`crate::SyncRemote`] transport operation failed (offline, CAS, injected fault, etc.).
    Remote(RemoteError),
    /// Synchronization engine error (for example exhausted CAS publish retries or corrupt local store).
    Sync(SyncError),
}

impl Display for SimulatorError {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        match self {
            Self::Core(error) => write!(formatter, "core error: {error}"),
            Self::DeviceAlreadyExists(device_id) => {
                write!(formatter, "simulated device '{device_id}' already exists")
            }
            Self::DeviceNotFound(device_id) => {
                write!(formatter, "simulated device '{device_id}' was not found")
            }
            Self::InvalidDeviceId(device_id) => {
                write!(
                    formatter,
                    "invalid simulated device identifier '{device_id}'"
                )
            }
            Self::Io(error) => write!(formatter, "simulator I/O error: {error}"),
            Self::Remote(error) => write!(formatter, "remote error: {error}"),
            Self::Sync(error) => write!(formatter, "sync error: {error}"),
        }
    }
}

impl Error for SimulatorError {
    fn source(&self) -> Option<&(dyn Error + 'static)> {
        match self {
            Self::Core(error) => Some(error),
            Self::Io(error) => Some(error),
            Self::Remote(error) => Some(error),
            Self::Sync(error) => Some(error),
            Self::DeviceAlreadyExists(_) | Self::DeviceNotFound(_) | Self::InvalidDeviceId(_) => {
                None
            }
        }
    }
}

impl From<CoreError> for SimulatorError {
    fn from(error: CoreError) -> Self {
        Self::Core(error)
    }
}

impl From<IoError> for SimulatorError {
    fn from(error: IoError) -> Self {
        Self::Io(error)
    }
}

impl From<RemoteError> for SimulatorError {
    fn from(error: RemoteError) -> Self {
        Self::Remote(error)
    }
}

impl From<SyncError> for SimulatorError {
    fn from(error: SyncError) -> Self {
        match error {
            SyncError::Core(core_error) => Self::Core(core_error),
            SyncError::Io(io_error) => Self::Io(io_error),
            SyncError::Remote(remote_error) => Self::Remote(remote_error),
            other => Self::Sync(other),
        }
    }
}

/// Isolated filesystem directories owned by one [`SimulatedDevice`].
pub(crate) struct SimulatedDevicePaths {
    pub(crate) app_data: PathBuf,
    pub(crate) vault_root: PathBuf,
    pub(crate) vault_state: PathBuf,
}

/// One isolated simulated vault device backed by a real [`CoreApi`], an injectable
/// [`SimulatedClock`], a productive [`SyncEngine`], and a [`SimulatedDeviceRemote`].
pub struct SimulatedDevice {
    app_data_dir: PathBuf,
    clock: SimulatedClock,
    core: CoreApi,
    device_id: String,
    remote_client: SimulatedDeviceRemote,
    sync_engine: SyncEngine,
    vault_dir: PathBuf,
    vault_state_dir: PathBuf,
}

impl SimulatedDevice {
    /// Constructs a new initialized [`SimulatedDevice`] owned by [`crate::SyncSimulator`].
    #[must_use]
    pub(crate) fn new(
        device_id: String,
        clock: SimulatedClock,
        core: CoreApi,
        remote_client: SimulatedDeviceRemote,
        sync_config: SyncEngineConfig,
        paths: SimulatedDevicePaths,
    ) -> Self {
        Self {
            app_data_dir: paths.app_data,
            clock,
            core,
            device_id,
            remote_client,
            sync_engine: SyncEngine::with_config(sync_config),
            vault_dir: paths.vault_root,
            vault_state_dir: paths.vault_state,
        }
    }

    /// Returns this simulated device's device-local application data directory (holding `config.nom`
    /// and per-vault runtime state under `vaults/<vault_id>/`).
    #[must_use]
    pub fn app_data_dir(&self) -> &Path {
        self.app_data_dir.as_path()
    }

    /// Appends a new Top-Level Block to `entity_id` through [`CoreApi::append_block`] with live OCC.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] if loading or mutating the entity fails.
    pub fn append_block(
        &mut self,
        entity_id: &str,
        block: NewBlockInput,
    ) -> Result<EntityMutationResult, CoreError> {
        let revision = self.core.get_entity(entity_id)?.revision;
        self.core.append_block(&AppendBlockRequest {
            block,
            change_group_id: None,
            dry_run: false,
            entity_id: entity_id.to_owned(),
            expected_revision: revision,
        })
    }

    /// Removes one resolved sync conflict from this device's local sync conflict store.
    ///
    /// # Errors
    ///
    /// Returns [`SyncError`] when updating the conflict store fails.
    pub fn clear_sync_conflict(&mut self, conflict_id: &str) -> Result<bool, SyncError> {
        self.core.clear_sync_conflict(conflict_id)
    }

    /// Borrows this device's controllable [`SimulatedClock`].
    #[must_use]
    pub const fn clock(&self) -> &SimulatedClock {
        &self.clock
    }

    /// Borrows this device's underlying [`CoreApi`] instance.
    #[must_use]
    pub const fn core(&self) -> &CoreApi {
        &self.core
    }

    /// Mutably borrows this device's underlying [`CoreApi`] instance.
    #[must_use]
    pub fn core_mut(&mut self) -> &mut CoreApi {
        &mut self.core
    }

    /// Creates a new `.nom` entity through [`CoreApi::create_entity`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when validation or persistence fails.
    pub fn create_entity(
        &mut self,
        request: &CreateEntityRequest,
    ) -> Result<EntityDetail, CoreError> {
        self.core.create_entity(request)
    }

    /// Deletes one Top-Level Block from `entity_id` through [`CoreApi::delete_block`] with live OCC,
    /// recording its `NOM Sync 1.0.0` `deleted` tombstone using this device's [`SimulatedClock`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the entity or block is missing or validation fails.
    pub fn delete_block(
        &mut self,
        entity_id: &str,
        block_id: &str,
    ) -> Result<EntityMutationResult, CoreError> {
        let revision = self.core.get_entity(entity_id)?.revision;
        self.core.delete_block(&DeleteBlockRequest {
            block_id: block_id.to_owned(),
            change_group_id: None,
            dry_run: false,
            entity_id: entity_id.to_owned(),
            expected_revision: revision,
        })
    }

    /// Deletes an indexed `.nom` entity through [`CoreApi::delete_entity`] with live OCC.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the entity is missing or deletion fails.
    pub fn delete_entity(&mut self, entity_id: &str) -> Result<IndexStats, CoreError> {
        let revision = self.core.get_entity(entity_id)?.revision;
        self.core.delete_entity(entity_id, Some(revision.as_str()))
    }

    /// Returns this simulated device's stable identifier.
    #[must_use]
    pub fn device_id(&self) -> &str {
        self.device_id.as_str()
    }

    /// Loads an indexed `.nom` entity through [`CoreApi::get_entity`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the entity cannot be loaded.
    pub fn get_entity(&self, entity_id: &str) -> Result<EntityDetail, CoreError> {
        self.core.get_entity(entity_id)
    }

    /// Returns this device's durable local synchronization status from `.stratomicon/sync/`.
    ///
    /// # Errors
    ///
    /// Returns [`SyncError`] when reading `.stratomicon/sync/` fails.
    pub fn get_sync_status(&self) -> Result<SyncStatusSnapshot, SyncError> {
        self.core.get_sync_status()
    }

    /// Lists all indexed `.nom` entities in this device's vault.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the index query fails.
    pub fn list_entities(&self) -> Result<Vec<EntitySummary>, CoreError> {
        self.core.list_all_entities()
    }

    /// Lists all unresolved sync conflict reports persisted in `.stratomicon/sync/conflicts.json`.
    ///
    /// # Errors
    ///
    /// Returns [`SyncError`] when reading `.stratomicon/sync/conflicts.json` fails.
    pub fn list_sync_conflicts(&self) -> Result<Vec<SyncConflictReport>, SyncError> {
        self.core.list_sync_conflicts()
    }

    /// Moves one Top-Level Block inside `entity_id` through [`CoreApi::move_block`] with live OCC.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when moving the block fails.
    pub fn move_block(
        &mut self,
        entity_id: &str,
        block_id: &str,
        target: BlockMoveTarget,
    ) -> Result<EntityMutationResult, CoreError> {
        let revision = self.core.get_entity(entity_id)?.revision;
        self.core.move_block(&MoveBlockRequest {
            block_id: block_id.to_owned(),
            change_group_id: None,
            dry_run: false,
            entity_id: entity_id.to_owned(),
            expected_revision: revision,
            target,
        })
    }

    /// Moves or renames an indexed `.nom` entity through [`CoreApi::move_entity`] with live OCC.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when moving or re-indexing fails.
    pub fn move_entity(
        &mut self,
        entity_id: &str,
        new_relative_path: &str,
    ) -> Result<EntityDetail, CoreError> {
        let revision = self.core.get_entity(entity_id)?.revision;
        self.core
            .move_entity(entity_id, new_relative_path, Some(revision.as_str()))
    }

    /// Reads exact raw bytes for `relative_path` through [`CoreApi::resolve_vault_file_handle`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the file is missing, unsafe, or unreadable.
    pub fn read_vault_file_bytes(&self, relative_path: &str) -> Result<Vec<u8>, CoreError> {
        self.core
            .resolve_vault_file_handle(relative_path)?
            .read_bounded_bytes()
    }

    /// Executes one synchronization cycle using this device's productive [`SyncEngine`].
    ///
    /// # Errors
    ///
    /// Returns [`SimulatorError`] on transport, CAS retry exhaustion, or core failure.
    pub(crate) fn run_sync_once(&mut self) -> Result<SyncCycleSummary, SimulatorError> {
        Ok(self
            .sync_engine
            .sync_once(&mut self.core, &self.remote_client)?)
    }

    /// Saves a full structured [`FileNode`] through [`CoreApi::save_entity`] with live OCC.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when OCC, `NOM Sync 1.0.0`, or Layer 2 validation fails.
    pub fn save_entity(&mut self, file: &FileNode) -> Result<EntityDetail, CoreError> {
        let revision = self.core.get_entity(&file.entity.id)?.revision;
        self.core.save_entity(file, revision.as_str())
    }

    /// Sets or updates a direct entity field through [`CoreApi::set_entity_field`] with live OCC.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when validation or persistence fails.
    pub fn set_entity_field(
        &mut self,
        entity_id: &str,
        field: impl Into<String>,
        value: Vec<ArgumentToken>,
    ) -> Result<EntityMutationResult, CoreError> {
        let revision = self.core.get_entity(entity_id)?.revision;
        self.core.set_entity_field(&SetEntityFieldRequest {
            change_group_id: None,
            dry_run: false,
            entity_id: entity_id.to_owned(),
            expected_revision: revision,
            field: field.into(),
            value,
        })
    }

    /// Enables or disables a registered optional plugin on this device to simulate plugin-set drift.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] if the plugin is missing, mandatory, or config persistence fails.
    pub fn set_plugin_enabled(
        &mut self,
        plugin_id: &str,
        enabled: bool,
    ) -> Result<PluginDescriptor, CoreError> {
        self.core.set_plugin_enabled(plugin_id, enabled)
    }

    /// Persists `sync.tombstone_retention_days` (`1..=3650`) into this device's `settings.json`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when `retention_days` is out of bounds or settings persistence fails.
    pub fn set_tombstone_retention_days(&mut self, retention_days: i64) -> Result<(), CoreError> {
        let _ = self.core.settings_set(
            &SettingsScope::Global("sync".to_owned()),
            "tombstone_retention_days",
            SettingsValue::Int(retention_days),
            SettingsWriteOptions::new(SettingsBucket::Device),
        )?;
        Ok(())
    }

    /// Borrows this device's productive [`SyncEngine`].
    #[must_use]
    pub const fn sync_engine(&self) -> &SyncEngine {
        &self.sync_engine
    }

    /// Mutably borrows this device's productive [`SyncEngine`] (to register handlers or resolutions).
    #[must_use]
    pub fn sync_engine_mut(&mut self) -> &mut SyncEngine {
        &mut self.sync_engine
    }

    /// Returns this device's active `sync.tombstone_retention_days` setting.
    #[must_use]
    pub fn tombstone_retention_days(&self) -> i64 {
        self.core.settings_document().tombstone_retention_days()
    }

    /// Patches one existing Top-Level Block through [`CoreApi::update_block`] with live OCC.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when validation, OCC, or persistence fails.
    pub fn update_block(
        &mut self,
        entity_id: &str,
        block_id: &str,
        changes: BlockUpdatePatch,
    ) -> Result<EntityMutationResult, CoreError> {
        let revision = self.core.get_entity(entity_id)?.revision;
        self.core.update_block(&UpdateBlockRequest {
            block_id: block_id.to_owned(),
            change_group_id: None,
            changes,
            dry_run: false,
            entity_id: entity_id.to_owned(),
            expected_revision: revision,
        })
    }

    /// Returns the root filesystem path of this simulated device's vault.
    #[must_use]
    pub fn vault_dir(&self) -> &Path {
        self.vault_dir.as_path()
    }

    /// Returns this simulated device's per-vault local runtime state directory
    /// (`<app_data_dir>/vaults/<vault_id>/`) holding `index.sqlite3`, `history/`, and `sync/`.
    #[must_use]
    pub fn vault_state_dir(&self) -> &Path {
        self.vault_state_dir.as_path()
    }

    /// Atomically writes `bytes` to `relative_path` inside this device's vault and reconciles it
    /// through [`CoreApi::reconcile_external_file_change`] tagged with [`MutationSource::Sync`].
    ///
    /// # Errors
    ///
    /// Returns [`SimulatorError`] if `relative_path` is unsafe, writing fails, or reconciliation fails.
    pub fn write_raw_vault_file_and_reconcile(
        &mut self,
        relative_path: &str,
        bytes: &[u8],
    ) -> Result<ExternalFileReconcileOutcome, SimulatorError> {
        let validated = RelativeVaultPath::parse(relative_path)?;
        let canonical_vault_root = fs::canonicalize(&self.vault_dir)?;
        ensure_contained_target_parent(&canonical_vault_root, &self.vault_dir, validated.as_str())?;
        let target_path = join_validated_vault_path(&self.vault_dir, validated.as_str());
        match fs::symlink_metadata(&target_path) {
            Ok(metadata) => {
                if is_symlink_or_reparse_point(&metadata) || !metadata.file_type().is_file() {
                    return Err(SimulatorError::Core(CoreError::InvalidRelativeVaultPath));
                }
            }
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            Err(error) => return Err(SimulatorError::Io(error)),
        }
        write_bytes_atomically(
            &target_path,
            ".stratomicon-sync-",
            ".tmp",
            bytes,
            false,
            CoreError::InvalidRelativeVaultPath,
        )?;
        Ok(self
            .core
            .reconcile_external_file_change(validated.as_str(), MutationSource::Sync)?)
    }
}

/// Joins a validated forward-slash vault-relative path onto `vault_dir` portably across OSes.
fn join_validated_vault_path(vault_dir: &Path, normalized_relative_path: &str) -> PathBuf {
    let mut joined = vault_dir.to_path_buf();
    for segment in normalized_relative_path.split('/') {
        joined.push(segment);
    }
    joined
}

#[cfg(test)]
mod tests {
    use std::env;
    use std::fs;
    use std::process;

    use stratomicon_library::NomUtcTimestamp;

    use crate::sync::simulator::SyncSimulator;

    use super::*;

    #[cfg(unix)]
    #[test]
    fn write_raw_vault_file_and_reconcile_rejects_symlinked_parent_without_escaping_vault() {
        use std::os::unix::fs::symlink;

        let base = env::temp_dir().join(format!("sim-symlink-audit-{}", process::id()));
        let sim_root = base.join("sim");
        let outside_dir = base.join("outside");
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&outside_dir).expect("create outside dir");

        let utc = NomUtcTimestamp::parse_strict("2026-06-01T10:00:00Z").expect("valid utc");
        let mut simulator = SyncSimulator::new(&sim_root, utc).expect("create simulator");
        let device = simulator
            .add_device(DeviceConfig::new("vault-a"))
            .expect("add device");
        symlink(&outside_dir, device.vault_dir().join("linked")).expect("create dir symlink");

        let result = device.write_raw_vault_file_and_reconcile("linked/pwned.nom", b"escaped");
        assert!(result.is_err());
        assert!(!outside_dir.join("pwned.nom").exists());

        let outside_file = outside_dir.join("target.nom");
        fs::write(&outside_file, b"original").expect("write outside target");
        symlink(&outside_file, device.vault_dir().join("linked-file.nom"))
            .expect("create file symlink");
        let file_result =
            device.write_raw_vault_file_and_reconcile("linked-file.nom", b"overwritten");
        assert!(file_result.is_err());
        assert_eq!(
            fs::read(&outside_file).expect("read outside target"),
            b"original"
        );

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn write_raw_vault_file_and_reconcile_does_not_overwrite_internal_config_before_erroring() {
        let base = env::temp_dir().join(format!("sim-config-audit-{}", process::id()));
        let _ = fs::remove_dir_all(&base);
        let utc = NomUtcTimestamp::parse_strict("2026-06-01T10:00:00Z").expect("valid utc");
        let mut simulator = SyncSimulator::new(&base, utc).expect("create simulator");
        let device = simulator
            .add_device(DeviceConfig::new("vault-a"))
            .expect("add device");
        let vault_settings_path = device.vault_dir().join(".stratomicon").join("settings.nom");
        assert!(!vault_settings_path.exists());

        let result =
            device.write_raw_vault_file_and_reconcile(".stratomicon/settings.nom", b"corrupt");
        assert!(matches!(
            result,
            Err(SimulatorError::Core(CoreError::InvalidRelativeVaultPath))
        ));
        assert!(!vault_settings_path.exists());

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn list_entities_returns_all_indexed_entities_above_max_search_results() {
        let base = env::temp_dir().join(format!("sim-list-entities-over-200-{}", process::id()));
        let _ = fs::remove_dir_all(&base);
        let utc = NomUtcTimestamp::parse_strict("2026-06-01T12:00:00Z").expect("valid utc");
        let mut simulator = SyncSimulator::new(&base, utc).expect("create simulator");
        let device = simulator
            .add_device(DeviceConfig::new("vault-a"))
            .expect("add device");

        for index in 0..201 {
            let _ = device
                .create_entity(&CreateEntityRequest {
                    attributes: std::collections::BTreeMap::new(),
                    blocks: Vec::new(),
                    directive: "document".to_owned(),
                    fields: Vec::new(),
                    relative_path: Some(format!("Note-{index:03}.nom")),
                    title: String::new(),
                })
                .expect("create entity");
        }

        let entities = device.list_entities().expect("list all entities");
        assert_eq!(entities.len(), 201);

        let _ = fs::remove_dir_all(&base);
    }
}
