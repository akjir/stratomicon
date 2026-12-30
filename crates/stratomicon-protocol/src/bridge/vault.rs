// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Vault lifecycle, registry, and runtime status operations on [`CoreBridge`].

use std::net::SocketAddr;
use std::path::PathBuf;

use stratomicon_core::{
    CoreApi, CoreError, CoreReadSession, ExternalVaultChangeBatch, ExternalVaultReconcileReport,
    MutationSource, VaultWatchTarget,
};

use crate::bridge::{CoreBridge, CoreBridgeError};
use crate::vault::{
    build_server_status, MemoryTrimReportDto, RuntimeStatusDto, ServerStatusDto,
    VaultMutationResultDto, VaultRegistrySnapshotDto, VaultSnapshotDto,
};

impl CoreBridge {
    /// Builds a normalized [`ServerStatusDto`] directly from the active effective settings
    /// document without cloning the full settings map.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError::StateUnavailable`] if the internal state lock is poisoned.
    pub fn build_server_status_from_core(
        &self,
        listen_address: Option<SocketAddr>,
        mode: &'static str,
        supported: bool,
    ) -> Result<ServerStatusDto, CoreBridgeError> {
        self.read_core("build_server_status", |core| {
            Ok(build_server_status(
                core.settings_document(),
                listen_address,
                mode,
                supported,
            ))
        })
    }

    /// Cleanly unloads the active vault and all vault-scoped subsystems.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError::StateUnavailable`] when the state lock is poisoned.
    pub fn close_vault(&self) -> Result<RuntimeStatusDto, CoreBridgeError> {
        self.mutate_core("close_vault", |api| {
            let _ = api.close_vault();
            Ok(api.get_runtime_status())
        })
        .map(RuntimeStatusDto::from)
    }

    /// Creates a new local vault directory under `parent_path`, opens it, and registers it.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when validation, creation, or indexing fails.
    pub fn create_vault(
        &self,
        parent_path: &str,
        vault_name: &str,
        seed_if_empty: bool,
    ) -> Result<VaultMutationResultDto, CoreBridgeError> {
        self.mutate_core("create_vault", |api| {
            api.create_vault(parent_path, vault_name, seed_if_empty)
        })
        .map(VaultMutationResultDto::from)
    }

    /// Returns a snapshot of core runtime metadata, health, and active vault configuration.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError::StateUnavailable`] if the internal state lock is poisoned.
    pub fn get_runtime_status(&self) -> Result<RuntimeStatusDto, CoreBridgeError> {
        self.read_core("get_runtime_status", |core| Ok(core.get_runtime_status()))
            .map(RuntimeStatusDto::from)
    }

    /// Returns a complete untruncated [`VaultSnapshotDto`] for the currently open vault over the
    /// parallel WAL read path.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, the state lock is unavailable, or
    /// non-degraded index queries or vault traversal fail.
    pub fn get_vault_snapshot(&self) -> Result<VaultSnapshotDto, CoreBridgeError> {
        self.read_parallel(
            "get_vault_snapshot",
            CoreReadSession::get_vault_snapshot,
            CoreApi::get_vault_snapshot,
        )
        .map(VaultSnapshotDto::from)
    }

    /// Lists all registered vaults and the current active selection.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError::StateUnavailable`] if the internal state lock is poisoned.
    pub fn list_vaults(&self) -> Result<VaultRegistrySnapshotDto, CoreBridgeError> {
        self.read_core("list_vaults", |core| Ok(core.list_vaults()))
            .map(VaultRegistrySnapshotDto::from)
    }

    /// Moves a registered vault directory into `new_parent_path` preserving its stable vault ID.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the vault is missing, destination is invalid, or moving fails.
    pub fn move_vault(
        &self,
        vault_id: &str,
        new_parent_path: &str,
    ) -> Result<VaultMutationResultDto, CoreBridgeError> {
        self.mutate_core("move_vault", |api| {
            api.move_vault(vault_id, new_parent_path)
        })
        .map(VaultMutationResultDto::from)
    }

    /// Opens an existing local directory as a vault without creating missing folders or seeding.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the directory is missing, invalid, or indexing fails.
    pub fn open_existing_vault(&self, raw_path: &str) -> Result<VaultSnapshotDto, CoreBridgeError> {
        self.mutate_core("open_existing_vault", |api| {
            api.open_existing_vault(raw_path)
        })
        .map(VaultSnapshotDto::from)
    }

    /// Opens a local vault directory, optionally seeding starter `.nom` files when empty.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the path is invalid or vault indexing fails.
    pub fn open_vault(
        &self,
        raw_path: &str,
        seed_if_empty: bool,
    ) -> Result<VaultSnapshotDto, CoreBridgeError> {
        self.mutate_core("open_vault", |api| api.open_vault(raw_path, seed_if_empty))
            .map(VaultSnapshotDto::from)
    }

    /// Returns the persisted active vault path when registered and still present on disk.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError::StateUnavailable`] if the internal state lock is poisoned.
    pub fn preferred_startup_vault_path(&self) -> Result<Option<String>, CoreBridgeError> {
        self.read_core("preferred_startup_vault_path", |core| {
            Ok(core.preferred_startup_vault_path())
        })
    }

    /// Reconciles a coalesced external filesystem change batch strictly when the active vault
    /// matches `expected_vault_epoch`, live watching is enabled, and no sync cycle is in flight.
    ///
    /// Returns `Ok(None)` when live watching is disabled for the active vault,
    /// [`CoreError::StaleVaultEpoch`] when the vault closed or switched, and
    /// [`CoreError::SyncInProgress`] when a `WebDAV` sync cycle is running so the caller can defer.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] on stale epoch, active sync deferral, lock poisoning, or index failure.
    pub fn reconcile_external_changes_for_epoch(
        &self,
        expected_vault_epoch: u64,
        batch: &ExternalVaultChangeBatch,
        source: MutationSource,
    ) -> Result<Option<ExternalVaultReconcileReport>, CoreBridgeError> {
        self.mutate_core("reconcile_external_changes", |api| {
            let Some(target) = api.vault_watch_target() else {
                return Err(CoreError::StaleVaultEpoch);
            };
            if target.vault_epoch != expected_vault_epoch {
                return Err(CoreError::StaleVaultEpoch);
            }
            if !target.watch_enabled {
                return Ok(None);
            }
            if target.sync_in_progress {
                return Err(CoreError::SyncInProgress);
            }
            api.reconcile_external_changes(batch, source).map(Some)
        })
    }

    /// Runs an incremental full-vault external rescan strictly when the active vault matches
    /// `expected_vault_epoch`, live watching is enabled, and no sync cycle is in flight.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] on stale epoch, active sync deferral, lock poisoning, or index failure.
    pub fn reconcile_external_vault_rescan_for_epoch(
        &self,
        expected_vault_epoch: u64,
        source: MutationSource,
        force_emit_event: bool,
    ) -> Result<Option<ExternalVaultReconcileReport>, CoreBridgeError> {
        self.mutate_core("reconcile_external_vault_rescan", |api| {
            let Some(target) = api.vault_watch_target() else {
                return Err(CoreError::StaleVaultEpoch);
            };
            if target.vault_epoch != expected_vault_epoch {
                return Err(CoreError::StaleVaultEpoch);
            }
            if !target.watch_enabled {
                return Ok(None);
            }
            if target.sync_in_progress {
                return Err(CoreError::SyncInProgress);
            }
            api.reconcile_external_vault_rescan(source, force_emit_event)
                .map(Some)
        })
    }

    /// Returns a lightweight, zero-I/O snapshot of the active vault's filesystem watch target.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError::StateUnavailable`] when the internal state lock is poisoned.
    pub fn vault_watch_target(&self) -> Result<Option<VaultWatchTarget>, CoreBridgeError> {
        self.read_core("vault_watch_target", |core| Ok(core.vault_watch_target()))
    }

    /// Removes a vault entry from the saved vault list without deleting files on disk.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the vault ID is missing or persistence fails.
    pub fn remove_vault_from_list(
        &self,
        vault_id: &str,
    ) -> Result<VaultRegistrySnapshotDto, CoreBridgeError> {
        self.mutate_core("remove_vault_from_list", |api| {
            api.remove_vault_from_list(vault_id)
        })
        .map(VaultRegistrySnapshotDto::from)
    }

    /// Renames a registered vault folder on disk while preserving its stable vault ID.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the vault is missing, name is invalid, or renaming fails.
    pub fn rename_vault(
        &self,
        vault_id: &str,
        new_name: &str,
    ) -> Result<VaultMutationResultDto, CoreBridgeError> {
        self.mutate_core("rename_vault", |api| api.rename_vault(vault_id, new_name))
            .map(VaultMutationResultDto::from)
    }

    /// Resolves and verifies the on-disk directory path of a registered vault for explorer reveal.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the vault ID or directory does not exist.
    pub fn resolve_vault_directory_path(&self, vault_id: &str) -> Result<PathBuf, CoreBridgeError> {
        self.read_core("resolve_vault_directory_path", |core| {
            core.resolve_vault_directory_path(vault_id)
        })
    }

    /// Validates and updates the configured vault path without opening files on disk.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] for invalid paths or mutex poisoning.
    pub fn set_vault_path(&self, raw_path: &str) -> Result<RuntimeStatusDto, CoreBridgeError> {
        self.mutate_core("set_vault_path", |api| api.set_vault_path(raw_path))
            .map(RuntimeStatusDto::from)
    }

    /// Releases reclaimable WASM module cache and `SQLite` index page cache memory.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when locking fails or `SQLite` memory trim pragmas fail.
    pub fn trim_memory(&self) -> Result<MemoryTrimReportDto, CoreBridgeError> {
        self.mutate_core("trim_memory", CoreApi::trim_memory)
            .map(MemoryTrimReportDto::from)
    }
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    use stratomicon_core::{
        ConfigureWebDavSyncRequest, CoreError, ExternalVaultChangeBatch, MutationSource,
        RuntimeMode, SettingsBucket, SettingsScope, SettingsValue, SettingsWriteOptions,
        WebDavSyncMode,
    };

    use super::*;

    static BRIDGE_WATCH_SEQ: AtomicU64 = AtomicU64::new(0);

    fn unique_temp_dir(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let sequence = BRIDGE_WATCH_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "stratomicon-bridge-watch-{tag}-{}-{nanos}-{sequence}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    #[test]
    fn external_reconcile_bridge_guards_epoch_toggle_and_active_sync() {
        let workspace = unique_temp_dir("guards");
        let settings_path = workspace.join("settings.json");
        let vault_dir = workspace.join("vault");
        fs::create_dir_all(&vault_dir).expect("create vault dir");

        let bridge = CoreBridge::new(RuntimeMode::LocalVault, MutationSource::Ui);
        let _ = bridge
            .configure_settings_path(&settings_path)
            .expect("configure settings");
        assert!(bridge
            .vault_watch_target()
            .expect("closed target")
            .is_none());

        let _ = bridge
            .open_vault(vault_dir.to_str().expect("utf8 path"), false)
            .expect("open vault");
        let target = bridge
            .vault_watch_target()
            .expect("open target")
            .expect("vault is open");
        assert!(target.watch_enabled);
        assert!(!target.sync_in_progress);

        // Stale epoch rejects without reconciling.
        let batch = ExternalVaultChangeBatch {
            created_folders: Vec::new(),
            deleted_folders: Vec::new(),
            file_paths: vec!["Incoming.nom".to_owned()],
            rescan_vault: false,
        };
        assert!(matches!(
            bridge.reconcile_external_changes_for_epoch(
                target.vault_epoch.saturating_add(99),
                &batch,
                MutationSource::FileWatcher,
            ),
            Err(CoreBridgeError::Core(CoreError::StaleVaultEpoch))
        ));

        // Matching epoch reconciles and indexes newly added external .nom file.
        fs::write(
            vault_dir.join("Incoming.nom"),
            "NOM 1.0.0\n\ndocument 6bRiDgE001 2026-12-29T10:10:00Z {\n}\n",
        )
        .expect("write Incoming.nom");
        let applied = bridge
            .reconcile_external_changes_for_epoch(
                target.vault_epoch,
                &batch,
                MutationSource::FileWatcher,
            )
            .expect("matching epoch reconcile")
            .expect("watch enabled");
        assert_eq!(applied.entities_created, 1);

        // While WebDAV sync is in progress, watcher reconciliation defers with SyncInProgress.
        let prepared_sync = {
            let mut core = bridge.lock_core().expect("lock core");
            let _ = core
                .configure_webdav_sync(&ConfigureWebDavSyncRequest {
                    allow_insecure_local_http: true,
                    base_path: "vault".to_owned(),
                    bearer_token: None,
                    clear_credentials: false,
                    enabled: true,
                    password: None,
                    sync_interval_seconds: 300,
                    sync_mode: WebDavSyncMode::Manual,
                    url: "http://127.0.0.1:8080/dav".to_owned(),
                    username: String::new(),
                })
                .expect("configure webdav");
            core.prepare_sync_run("manual").expect("begin sync run")
        };
        assert!(matches!(
            bridge.reconcile_external_changes_for_epoch(
                target.vault_epoch,
                &batch,
                MutationSource::FileWatcher,
            ),
            Err(CoreBridgeError::Core(CoreError::SyncInProgress))
        ));
        assert!(matches!(
            bridge.reconcile_external_vault_rescan_for_epoch(
                target.vault_epoch,
                MutationSource::FileWatcher,
                false,
            ),
            Err(CoreBridgeError::Core(CoreError::SyncInProgress))
        ));
        {
            let mut core = bridge.lock_core().expect("lock core");
            core.commit_sync_run_failure(
                &prepared_sync,
                &CoreError::SyncRemoteUnavailable {
                    detail: "test abort".to_owned(),
                },
            );
        }

        // Disabling app.vault_watch_enabled causes Ok(None) without error.
        {
            let mut core = bridge.lock_core().expect("lock core");
            let _ = core
                .settings_set(
                    &SettingsScope::global("app").expect("app scope"),
                    "vault_watch_enabled",
                    SettingsValue::Bool(false),
                    SettingsWriteOptions::new(SettingsBucket::Device),
                )
                .expect("disable watch");
        }
        assert!(bridge
            .reconcile_external_changes_for_epoch(
                target.vault_epoch,
                &batch,
                MutationSource::FileWatcher,
            )
            .expect("disabled watch")
            .is_none());

        let _ = fs::remove_dir_all(&workspace);
    }
}
