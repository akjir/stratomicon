// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Synchronization status, vault-local `WebDAV` configuration, connection testing, cycle execution,
//! and conflict inspection/resolution methods on [`CoreBridge`].

use std::sync::Arc;

use stratomicon_core::{
    ConfigureWebDavSyncRequest, CoreApi, CoreError, HostSecretStore, LogLevel, LogSubsystem,
    PerfTraceSpan, PreparedSyncRun, SyncCoreAccess, SyncCredentialProvider, SyncCycleSummary,
    SyncEngine, SyncError, TestWebDavConnectionRequest, WebDavRemote,
};

use crate::bridge::{CoreBridge, CoreBridgeError};
use crate::sync::{
    ConfigureWebDavSyncRequestDto, ResolveSyncConflictRequestDto, ResolveSyncConflictResultDto,
    SyncConflictDetailDto, SyncConflictReportDto, SyncCycleSummaryDto, SyncStatusDto,
    TestWebDavConnectionRequestDto, WebDavConnectionTestResultDto, WebDavSyncConfigDto,
};

impl CoreBridge {
    /// Updates vault-local `WebDAV` sync settings and stores or clears credentials strictly in the
    /// runtime credential provider (never in `.nom` files or logs).
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, URL/TLS/path/credential validation
    /// fails, or config persistence fails.
    pub fn configure_webdav_sync(
        &self,
        request_dto: ConfigureWebDavSyncRequestDto,
    ) -> Result<WebDavSyncConfigDto, CoreBridgeError> {
        let request = ConfigureWebDavSyncRequest::from(request_dto);
        let prepared = self.mutate_core("configure_webdav_sync.prepare", |api| {
            api.prepare_configure_webdav_sync(&request)
        })?;
        let outcome = prepared.execute_off_lock();
        self.mutate_core("configure_webdav_sync.finish", |api| {
            api.finish_configure_webdav_sync(outcome)
        })
        .map(WebDavSyncConfigDto::from)
    }

    /// Loads detailed base/local/remote snapshots, `.nom` block diffs, live OCC revision, and
    /// allowed resolution strategies for one unresolved sync conflict.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, the conflict ID is malformed or missing,
    /// or reading `.stratomicon/sync/` fails.
    pub fn get_sync_conflict(
        &self,
        conflict_id: &str,
    ) -> Result<SyncConflictDetailDto, CoreBridgeError> {
        self.read_core("get_sync_conflict", |api| {
            api.get_sync_conflict(conflict_id)
        })
        .map(SyncConflictDetailDto::from)
    }

    /// Returns the aggregate synchronization status snapshot for the active vault, executing
    /// manifest I/O and OS keyring availability probing off the [`CoreApi`] mutex.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open or reading `.stratomicon/sync/` fails.
    pub fn get_sync_status(&self) -> Result<SyncStatusDto, CoreBridgeError> {
        let prepared = self.read_core("get_sync_status.prepare", |api| {
            api.prepare_get_sync_status()
                .map_err(SyncError::into_core_error)
        })?;
        let status = prepared
            .execute_off_lock()
            .map_err(SyncError::into_core_error)?;
        Ok(SyncStatusDto::from(status))
    }

    /// Returns the sanitized vault-local `WebDAV` configuration snapshot (never exposing secrets).
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open.
    pub fn get_webdav_sync_config(&self) -> Result<WebDavSyncConfigDto, CoreBridgeError> {
        let prepared = self.read_core(
            "get_webdav_sync_config",
            CoreApi::prepare_get_webdav_sync_config,
        )?;
        let snapshot = prepared.execute_off_lock();
        Ok(WebDavSyncConfigDto::from(snapshot))
    }

    /// Lists all unresolved persistent synchronization conflicts in `.stratomicon/sync/conflicts.json`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open or reading `.stratomicon/sync/` fails.
    pub fn list_sync_conflicts(&self) -> Result<Vec<SyncConflictReportDto>, CoreBridgeError> {
        self.read_core("list_sync_conflicts", |api| {
            api.list_sync_conflicts()
                .map_err(SyncError::into_core_error)
        })
        .map(|reports| {
            reports
                .into_iter()
                .map(SyncConflictReportDto::from)
                .collect()
        })
    }

    /// Resolves one persisted synchronization conflict through `MutationCoordinator` with OCC,
    /// updates local baseline state, clears the conflict record, and emits `SyncConflictsChanged`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, the conflict is missing, OCC detects a
    /// concurrent edit, manual `.nom` validation fails, payload bytes are unavailable, or I/O fails.
    pub fn resolve_sync_conflict(
        &self,
        request_dto: ResolveSyncConflictRequestDto,
    ) -> Result<ResolveSyncConflictResultDto, CoreBridgeError> {
        let request = request_dto.try_into_core()?;
        self.mutate_core("resolve_sync_conflict", |api| {
            api.resolve_sync_conflict(&request)
        })
        .map(ResolveSyncConflictResultDto::from)
    }

    /// Installs a platform [`HostSecretStore`] (OS keyring) on the underlying [`CoreApi`], binding
    /// `WebDAV` synchronization credentials to an OS-keyring-backed provider with RAM fallback.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError::StateUnavailable`] if the core mutex is poisoned.
    pub fn set_host_secret_store(
        &self,
        store: Arc<dyn HostSecretStore>,
    ) -> Result<(), CoreBridgeError> {
        self.mutate_core("set_host_secret_store", |api| {
            api.set_host_secret_store(store);
            Ok(())
        })
    }

    /// Replaces the runtime [`SyncCredentialProvider`] on the underlying [`CoreApi`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError::StateUnavailable`] if the core mutex is poisoned.
    pub fn set_sync_credential_provider(
        &self,
        provider: Arc<dyn SyncCredentialProvider>,
    ) -> Result<(), CoreBridgeError> {
        self.mutate_core("set_sync_credential_provider", |api| {
            api.set_sync_credential_provider(provider);
            Ok(())
        })
    }

    /// Wipes all in-memory credential caches (`WebDAV` and plugin secrets) on exit.
    pub fn wipe_credential_cache(&self) {
        if let Ok(mut core) = self.lock_core() {
            core.wipe_all_credential_caches();
        }
    }

    /// Tests connectivity, TLS, authentication, and `WebDAV` capability off the core writer lock.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, `WebDAV` is unconfigured, or endpoint/TLS
    /// validation fails before probing.
    pub fn test_webdav_connection(
        &self,
        request_dto: TestWebDavConnectionRequestDto,
    ) -> Result<WebDavConnectionTestResultDto, CoreBridgeError> {
        let request = TestWebDavConnectionRequest::from(request_dto);
        let prepared = self.read_core("test_webdav_connection.prepare", |api| {
            api.prepare_webdav_connection_test_off_lock(&request)
        })?;
        let resolved = prepared.execute_off_lock()?;
        let remote = self.mutate_core("test_webdav_connection.finish", |api| {
            api.finish_webdav_connection_test_prepare(resolved)
        })?;
        let result = remote.test_connection();
        for retry in remote.take_retry_diagnostics() {
            let _ = self.log_event_lazy(
                LogLevel::Warn,
                LogSubsystem::Sync,
                "sync.webdav.retry",
                None,
                |fields| retry.populate_log_fields(fields),
            );
        }
        let level = if result.ok {
            LogLevel::Info
        } else {
            LogLevel::Warn
        };
        let detail = (!result.ok).then_some(result.message.as_str());
        let _ = self.log_event_lazy(
            level,
            LogSubsystem::Sync,
            "sync.webdav.connection_test",
            detail,
            |fields| result.populate_log_fields(fields),
        );
        Ok(WebDavConnectionTestResultDto::from(result))
    }

    /// Executes one full synchronization cycle against the configured `WebDAV` remote for the
    /// active vault off the core writer lock (including OS keyring credential resolution),
    /// emitting lifecycle events and returning a [`SyncCycleSummaryDto`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, sync is unconfigured or already running,
    /// the vault closes/switches mid-sync, remote authentication or transport fails, or CAS publish
    /// retries are exhausted.
    pub fn trigger_sync(&self) -> Result<SyncCycleSummaryDto, CoreBridgeError> {
        let trace_span = PerfTraceSpan::start_if(self.is_trace_enabled());
        let prepared_start = self.read_core("trigger_sync.prepare", |api| {
            api.prepare_sync_run_off_lock("manual")
        })?;
        let resolved = prepared_start.execute_off_lock()?;
        let prepared = self.mutate_core("trigger_sync.start", |api| {
            api.finish_sync_run_prepare(resolved)
        })?;
        let outcome = self.execute_prepared_sync_run(&prepared, |access, remote| {
            let engine = SyncEngine::new();
            engine.sync_once_with_access(access, remote)
        });
        let ok = outcome.is_ok();
        trace_span.finish_with(|duration_us, duration_ms| {
            let _ = self.log_event_lazy(
                LogLevel::Trace,
                LogSubsystem::Sync,
                "sync.bridge.off_lock",
                None,
                |fields| {
                    fields.insert("duration_ms".to_owned(), duration_ms);
                    fields.insert("duration_us".to_owned(), duration_us.to_string());
                    fields.insert("ok".to_owned(), ok.to_string());
                },
            );
        });
        outcome
    }

    /// Runs a prepared off-lock sync cycle guarded by [`ActiveSyncRunGuard`] so panics or errors
    /// always release `sync_in_progress`.
    fn execute_prepared_sync_run<F>(
        &self,
        prepared: &PreparedSyncRun,
        run_engine: F,
    ) -> Result<SyncCycleSummaryDto, CoreBridgeError>
    where
        F: FnOnce(&mut BridgeSyncAccess<'_>, &WebDavRemote) -> Result<SyncCycleSummary, SyncError>,
    {
        let mut guard = ActiveSyncRunGuard::new(self, prepared);
        let mut access = BridgeSyncAccess {
            bridge: self,
            poisoned: false,
            vault_epoch: prepared.vault_epoch(),
        };
        let outcome = run_engine(&mut access, prepared.remote());
        match outcome {
            Ok(summary) => {
                let commit_result = self.mutate_core("trigger_sync.finish", |api| {
                    api.commit_sync_run_success(prepared, &summary)
                });
                guard.disarm();
                commit_result?;
                Ok(SyncCycleSummaryDto::from(summary))
            }
            Err(sync_error) => {
                if access.poisoned {
                    guard.disarm();
                    return Err(CoreBridgeError::StateUnavailable);
                }
                let core_error = SyncError::into_core_error(sync_error);
                let commit_result = self.mutate_core("trigger_sync.fail", |api| {
                    api.commit_sync_run_failure(prepared, &core_error);
                    Ok(())
                });
                guard.disarm();
                commit_result?;
                Err(CoreBridgeError::Core(core_error))
            }
        }
    }
}

/// RAII cleanup guard ensuring an off-lock [`CoreBridge::trigger_sync`] panic unwind resets
/// `sync_in_progress` via [`CoreApi::commit_sync_run_failure`] instead of wedging the vault.
struct ActiveSyncRunGuard<'a> {
    armed: bool,
    bridge: &'a CoreBridge,
    prepared: &'a PreparedSyncRun,
}

impl<'a> ActiveSyncRunGuard<'a> {
    const fn new(bridge: &'a CoreBridge, prepared: &'a PreparedSyncRun) -> Self {
        Self {
            armed: true,
            bridge,
            prepared,
        }
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for ActiveSyncRunGuard<'_> {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let vault_epoch = self.prepared.vault_epoch();
        let _ = self.bridge.log_event_lazy(
            LogLevel::Error,
            LogSubsystem::Sync,
            "sync.cycle.aborted_unwind",
            Some("Synchronization cycle aborted unexpectedly during panic unwind."),
            |fields| {
                fields.insert("vault_epoch".to_owned(), vault_epoch.to_string());
            },
        );
        let error = CoreError::SyncRemoteUnavailable {
            detail: "Synchronization cycle aborted unexpectedly.".to_owned(),
        };
        let _ = self.bridge.mutate_core("trigger_sync.abort", |api| {
            api.commit_sync_run_failure(self.prepared, &error);
            Ok(())
        });
    }
}

/// Short-lived [`CoreBridge`] lock adapter executing each [`CoreApi`] step with vault-epoch checks
/// while keeping `Mutex<CoreApi>` unlocked across all `WebDAV` network I/O and local file reads.
struct BridgeSyncAccess<'a> {
    bridge: &'a CoreBridge,
    poisoned: bool,
    vault_epoch: u64,
}

impl SyncCoreAccess for BridgeSyncAccess<'_> {
    fn with_core<T>(
        &mut self,
        operation: impl FnOnce(&mut CoreApi) -> Result<T, SyncError>,
    ) -> Result<T, SyncError> {
        let mut outcome = None;
        let bridge_result = self.bridge.mutate_core("trigger_sync.step", |api| {
            if api.vault_epoch() != self.vault_epoch {
                return Err(CoreError::StaleVaultEpoch);
            }
            outcome = Some(operation(api));
            Ok(())
        });
        match bridge_result {
            Ok(()) => outcome.unwrap_or_else(|| Err(SyncError::Core(CoreError::StaleVaultEpoch))),
            Err(CoreBridgeError::Core(core_error)) => Err(SyncError::Core(core_error)),
            Err(CoreBridgeError::StateUnavailable) => {
                self.poisoned = true;
                Err(SyncError::Core(CoreError::VaultNotOpen))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::panic::{self, AssertUnwindSafe};
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    use stratomicon_core::{MutationSource, RuntimeMode};

    use crate::sync::WebDavSyncModeDto;

    use super::*;

    static SYNC_TEST_SEQ: AtomicU64 = AtomicU64::new(0);

    fn unique_sync_test_vault(label: &str) -> std::path::PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let sequence = SYNC_TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        std::env::temp_dir().join(format!(
            "stratomicon-bridge-sync-{label}-{}-{nanos}-{sequence}",
            std::process::id()
        ))
    }

    #[test]
    fn trigger_sync_panic_unwind_resets_sync_in_progress_via_raii_guard() {
        let vault_dir = unique_sync_test_vault("panic-unwind");
        fs::create_dir_all(&vault_dir).expect("create temp vault dir");

        let bridge = CoreBridge::new(RuntimeMode::LocalVault, MutationSource::Ui);
        bridge
            .open_vault(vault_dir.to_str().expect("utf8 path"), false)
            .expect("open vault");
        bridge
            .configure_webdav_sync(ConfigureWebDavSyncRequestDto {
                allow_insecure_local_http: true,
                base_path: String::new(),
                bearer_token: None,
                clear_credentials: false,
                enabled: true,
                password: None,
                sync_interval_seconds: 300,
                sync_mode: WebDavSyncModeDto::Manual,
                url: "http://127.0.0.1:1/dav".to_owned(),
                username: String::new(),
            })
            .expect("configure webdav");

        let prepared = bridge
            .mutate_core("trigger_sync.prepare", |api| api.prepare_sync_run("manual"))
            .expect("prepare sync run");
        assert!(
            bridge
                .get_sync_status()
                .expect("status while active")
                .sync_in_progress
        );

        let caught = panic::catch_unwind(AssertUnwindSafe(|| {
            let _ = bridge.execute_prepared_sync_run(&prepared, |_, _| {
                panic::resume_unwind(Box::new("simulated off-lock sync panic"))
            });
        }));
        assert!(caught.is_err(), "simulated panic must unwind");

        let status_after = bridge.get_sync_status().expect("status after panic unwind");
        assert!(
            !status_after.sync_in_progress,
            "RAII guard must reset sync_in_progress on panic unwind"
        );
        assert!(
            status_after.last_error.is_some(),
            "RAII guard must record terminal sync failure diagnostics"
        );

        let next_prepared = bridge
            .mutate_core("trigger_sync.prepare_after_unwind", |api| {
                api.prepare_sync_run("manual")
            })
            .expect("subsequent sync must not be wedged by SyncInProgress");
        let _ = bridge.mutate_core("trigger_sync.cleanup", |api| {
            api.commit_sync_run_failure(
                &next_prepared,
                &CoreError::SyncRemoteUnavailable {
                    detail: "test cleanup".to_owned(),
                },
            );
            Ok(())
        });

        let _ = bridge.close_vault();
        let _ = fs::remove_dir_all(&vault_dir);
    }
}
