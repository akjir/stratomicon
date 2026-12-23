// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Multi-device local synchronization simulator ([`SyncSimulator`]) coordinating independent
//! [`SimulatedDevice`] instances over a shared [`SimulatedRemote`] using the productive
//! [`crate::SyncEngine`], deterministic clock control, and cross-vault convergence verification.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use stratomicon_library::NomUtcTimestamp;
use stratomicon_plugin::WasmEngine;

use crate::api::CoreApi;
use crate::clock::SimulatedClock;
use crate::config::{ConfigScope, ConfigValue};
use crate::runtime::RuntimeMode;
use crate::sync::device::{DeviceConfig, SimulatedDevice, SimulatorError};
use crate::sync::engine::SyncCycleSummary;
use crate::sync::remote::RemoteError;
use crate::sync::simulated_remote::{RemoteSnapshot, SimulatedRemote};
use crate::sync::verify::{
    inspect_device_integrity, scan_local_tracked_files, ConvergenceViolation, IntegrityViolation,
    VaultConvergenceReport, VaultIntegrityReport,
};

/// Deterministic multi-device local synchronization simulator coordinating independent vaults
/// over a shared [`SimulatedRemote`] with controllable clocks, offline toggles, fault injection,
/// and automated integrity/convergence verification.
pub struct SyncSimulator {
    devices: BTreeMap<String, SimulatedDevice>,
    master_clock: SimulatedClock,
    remote: SimulatedRemote,
    root_dir: PathBuf,
}

impl SyncSimulator {
    /// Creates a new multi-device simulator rooted at `root_dir` starting at deterministic `initial_utc`.
    ///
    /// # Errors
    ///
    /// Returns [`SimulatorError::Io`] if creating `root_dir` fails.
    pub fn new(
        root_dir: impl Into<PathBuf>,
        initial_utc: NomUtcTimestamp,
    ) -> Result<Self, SimulatorError> {
        let root_dir = root_dir.into();
        fs::create_dir_all(&root_dir)?;
        let master_clock = SimulatedClock::new(initial_utc);
        let remote = SimulatedRemote::new(Arc::new(master_clock.clone()));
        Ok(Self {
            devices: BTreeMap::new(),
            master_clock,
            remote,
            root_dir,
        })
    }

    /// Registers and opens a new isolated simulated vault device backed by real [`CoreApi`] and
    /// productive [`crate::SyncEngine`].
    ///
    /// # Errors
    ///
    /// Returns [`SimulatorError`] if `config.device_id` already exists or vault/plugin setup fails.
    pub fn add_device(
        &mut self,
        config: DeviceConfig,
    ) -> Result<&mut SimulatedDevice, SimulatorError> {
        self.add_device_inner(config, None)
    }

    /// Registers and opens a simulated vault device with an explicit injectable [`WasmEngine`].
    ///
    /// # Errors
    ///
    /// Returns [`SimulatorError`] if `config.device_id` already exists or vault/plugin setup fails.
    pub fn add_device_with_wasm_engine(
        &mut self,
        config: DeviceConfig,
        wasm_engine: Arc<dyn WasmEngine>,
    ) -> Result<&mut SimulatedDevice, SimulatorError> {
        self.add_device_inner(config, Some(wasm_engine))
    }

    /// Advances the simulator master clock and every device's base UTC clock by `duration`,
    /// preserving each device's individual clock skew.
    ///
    /// Returns `None` if advancing would overflow `9999-12-31T23:59:59Z`.
    #[must_use]
    pub fn advance_all_clocks(&self, duration: Duration) -> Option<NomUtcTimestamp> {
        let updated_master = self.master_clock.advance(duration)?;
        let new_base = self.master_clock.base_utc();
        for device in self.devices.values() {
            device.clock().set_base_utc(new_base);
        }
        Some(updated_master)
    }

    /// Advances the simulator master clock and every device's base UTC clock by `days` uniform
    /// `86_400`-second days (`NOM-SYNC-004`), preserving each device's individual clock skew.
    #[must_use]
    pub fn advance_all_clocks_days(&self, days: i64) -> Option<NomUtcTimestamp> {
        let updated_master = self.master_clock.advance_days(days)?;
        let new_base = self.master_clock.base_utc();
        for device in self.devices.values() {
            device.clock().set_base_utc(new_base);
        }
        Some(updated_master)
    }

    /// Captures a complete backup snapshot of the shared [`SimulatedRemote`].
    ///
    /// # Errors
    ///
    /// Returns [`RemoteError`] if the remote state lock is unavailable.
    pub fn capture_remote_snapshot(&self) -> Result<RemoteSnapshot, RemoteError> {
        self.remote.capture_remote_snapshot()
    }

    /// Borrows a registered simulated device by identifier.
    ///
    /// # Errors
    ///
    /// Returns [`SimulatorError::DeviceNotFound`] if `device_id` is unknown.
    pub fn device(&self, device_id: &str) -> Result<&SimulatedDevice, SimulatorError> {
        self.devices
            .get(device_id)
            .ok_or_else(|| SimulatorError::DeviceNotFound(device_id.to_owned()))
    }

    /// Mutably borrows a registered simulated device by identifier.
    ///
    /// # Errors
    ///
    /// Returns [`SimulatorError::DeviceNotFound`] if `device_id` is unknown.
    pub fn device_mut(&mut self, device_id: &str) -> Result<&mut SimulatedDevice, SimulatorError> {
        self.devices
            .get_mut(device_id)
            .ok_or_else(|| SimulatorError::DeviceNotFound(device_id.to_owned()))
    }

    /// Borrows the simulator's unskewed master UTC clock.
    #[must_use]
    pub const fn master_clock(&self) -> &SimulatedClock {
        &self.master_clock
    }

    /// Borrows the shared [`SimulatedRemote`] for inspecting state or injecting faults.
    #[must_use]
    pub const fn remote(&self) -> &SimulatedRemote {
        &self.remote
    }

    /// Restores the shared [`SimulatedRemote`] to a previously captured backup snapshot.
    ///
    /// # Errors
    ///
    /// Returns [`RemoteError`] if the remote state lock is unavailable.
    pub fn restore_remote_snapshot(&self, snapshot: &RemoteSnapshot) -> Result<(), RemoteError> {
        self.remote.restore_remote_snapshot(snapshot)
    }

    /// Toggles offline connectivity for `device_id` on the shared [`SimulatedRemote`].
    ///
    /// # Errors
    ///
    /// Returns [`SimulatorError`] if `device_id` is unknown or the remote lock fails.
    pub fn set_device_offline(&self, device_id: &str, offline: bool) -> Result<(), SimulatorError> {
        if !self.devices.contains_key(device_id) {
            return Err(SimulatorError::DeviceNotFound(device_id.to_owned()));
        }
        self.remote.set_offline(device_id, offline)?;
        Ok(())
    }

    /// Executes one full productive [`crate::SyncEngine::sync_once`] cycle for `device_id` against
    /// the shared [`SimulatedRemote`].
    ///
    /// # Errors
    ///
    /// Returns [`SimulatorError::Remote`] when offline or transport fails, [`SimulatorError::Sync`]
    /// on CAS retry exhaustion or store errors, or [`SimulatorError::Core`] on local vault failure.
    pub fn sync_device(&mut self, device_id: &str) -> Result<SyncCycleSummary, SimulatorError> {
        let device = self.device_mut(device_id)?;
        device.run_sync_once()
    }

    /// Verifies local integrity invariants for `device_id` (`SQLite` `IndexHealthStatus::Current`,
    /// valid `NOM Base 1.0.0`, zero duplicate IDs, and disk-to-index parity).
    ///
    /// # Errors
    ///
    /// Returns all detected [`IntegrityViolation`]s if any invariant fails.
    pub fn verify_device_integrity(
        &self,
        device_id: &str,
    ) -> Result<VaultIntegrityReport, Vec<IntegrityViolation>> {
        let Some(device) = self.devices.get(device_id) else {
            return Err(vec![IntegrityViolation::InspectionFailed {
                detail: format!("device '{device_id}' is not registered"),
            }]);
        };
        inspect_device_integrity(device)
    }

    /// Verifies that `left_device_id` and `right_device_id` both pass [`Self::verify_device_integrity`]
    /// and hold byte- and revision-identical tracked vault files.
    ///
    /// # Errors
    ///
    /// Returns all detected [`ConvergenceViolation`]s when either device fails integrity checks or
    /// their canonical tracked files diverge.
    pub fn verify_vaults_converged(
        &self,
        left_device_id: &str,
        right_device_id: &str,
    ) -> Result<VaultConvergenceReport, Vec<ConvergenceViolation>> {
        let mut violations = Vec::new();
        if let Err(left_errors) = self.verify_device_integrity(left_device_id) {
            violations.push(ConvergenceViolation::IntegrityFailure {
                device_id: left_device_id.to_owned(),
                violations: left_errors,
            });
        }
        if let Err(right_errors) = self.verify_device_integrity(right_device_id) {
            violations.push(ConvergenceViolation::IntegrityFailure {
                device_id: right_device_id.to_owned(),
                violations: right_errors,
            });
        }
        if !violations.is_empty() {
            return Err(violations);
        }

        let (Some(left_device), Some(right_device)) = (
            self.devices.get(left_device_id),
            self.devices.get(right_device_id),
        ) else {
            return Err(vec![ConvergenceViolation::IntegrityFailure {
                device_id: left_device_id.to_owned(),
                violations: vec![IntegrityViolation::InspectionFailed {
                    detail: "compared device is not registered".to_owned(),
                }],
            }]);
        };

        let left_files = match scan_local_tracked_files(left_device) {
            Ok(files) => files,
            Err(error) => {
                return Err(vec![ConvergenceViolation::IntegrityFailure {
                    device_id: left_device_id.to_owned(),
                    violations: vec![IntegrityViolation::InspectionFailed {
                        detail: error.to_string(),
                    }],
                }]);
            }
        };
        let right_files = match scan_local_tracked_files(right_device) {
            Ok(files) => files,
            Err(error) => {
                return Err(vec![ConvergenceViolation::IntegrityFailure {
                    device_id: right_device_id.to_owned(),
                    violations: vec![IntegrityViolation::InspectionFailed {
                        detail: error.to_string(),
                    }],
                }]);
            }
        };

        let all_paths: BTreeSet<&str> = left_files
            .keys()
            .chain(right_files.keys())
            .map(String::as_str)
            .collect();
        for path in &all_paths {
            match (left_files.get(*path), right_files.get(*path)) {
                (Some(left_file), Some(right_file)) => {
                    if left_file.bytes != right_file.bytes
                        || left_file.revision != right_file.revision
                    {
                        violations.push(ConvergenceViolation::ContentMismatch {
                            left_revision: left_file.revision.clone(),
                            relative_path: (*path).to_owned(),
                            right_revision: right_file.revision.clone(),
                        });
                    }
                }
                (Some(_), None) => {
                    violations.push(ConvergenceViolation::MissingOnDevice {
                        missing_device: right_device_id.to_owned(),
                        present_device: left_device_id.to_owned(),
                        relative_path: (*path).to_owned(),
                    });
                }
                (None, Some(_)) => {
                    violations.push(ConvergenceViolation::MissingOnDevice {
                        missing_device: left_device_id.to_owned(),
                        present_device: right_device_id.to_owned(),
                        relative_path: (*path).to_owned(),
                    });
                }
                (None, None) => {}
            }
        }

        if violations.is_empty() {
            Ok(VaultConvergenceReport {
                converged_file_count: all_paths.len(),
                left_device_id: left_device_id.to_owned(),
                right_device_id: right_device_id.to_owned(),
            })
        } else {
            Err(violations)
        }
    }

    /// Internal device setup supporting optional injected [`WasmEngine`].
    fn add_device_inner(
        &mut self,
        config: DeviceConfig,
        wasm_engine: Option<Arc<dyn WasmEngine>>,
    ) -> Result<&mut SimulatedDevice, SimulatorError> {
        if self.devices.contains_key(&config.device_id) {
            return Err(SimulatorError::DeviceAlreadyExists(config.device_id));
        }

        let device_root = self.root_dir.join("devices").join(&config.device_id);
        let app_data_dir = device_root.join("app_data");
        let vault_dir = device_root.join("vault");
        fs::create_dir_all(&app_data_dir)?;
        fs::create_dir_all(&vault_dir)?;

        let device_clock =
            SimulatedClock::with_skew(self.master_clock.base_utc(), config.clock_skew_seconds);
        let mut core = match wasm_engine {
            Some(engine) => CoreApi::with_clock_and_wasm_engine(
                RuntimeMode::LocalVault,
                Arc::new(device_clock.clone()),
                engine,
            ),
            None => CoreApi::with_clock(RuntimeMode::LocalVault, Arc::new(device_clock.clone())),
        };
        let config_path = app_data_dir.join("config.nom");
        let _ = core.configure_config_path(&config_path)?;
        if let Some(plugins_dir) = &config.core_plugins_dir {
            let excluded_refs: Vec<&str> = config
                .excluded_core_plugins
                .iter()
                .map(String::as_str)
                .collect();
            let _ = core.configure_core_plugins_dir_excluding(plugins_dir, &excluded_refs)?;
        }
        let vault_path_str = vault_dir.to_string_lossy().into_owned();
        let _ = core.open_vault(&vault_path_str, false)?;
        if let Some(retention_days) = config.tombstone_retention_days {
            let _ = core.set_config_option(
                ConfigScope::Module("sync".to_owned()),
                "tombstone_retention_days",
                ConfigValue::Integer(retention_days),
            )?;
        }

        let remote_client = self.remote.device_client(config.device_id.clone());
        let key = config.device_id;
        let device = SimulatedDevice::new(
            key.clone(),
            device_clock,
            core,
            remote_client,
            config.sync_config,
            vault_dir,
        );
        self.devices.insert(key.clone(), device);
        self.devices
            .get_mut(&key)
            .ok_or(SimulatorError::DeviceNotFound(key))
    }
}
