// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! High-level [`CoreApi`] synchronization execution orchestration bridging [`SyncEngine`],
//! [`WebDavRemote`], and reactive [`crate::CoreEvent`] lifecycle notifications.
//!
//! Lives under `crate::sync` above `crate::api` alongside `sync::engine` so `crate::api` never
//! depends on `SyncEngine`, preserving `stratomicon-core`'s strictly acyclic module DAG.

use crate::api::webdav_sync::SyncCompletedNotice;
use crate::api::CoreApi;
use crate::error::CoreError;
use crate::sync::engine::{SyncCycleSummary, SyncEngine};
use crate::sync::error::SyncError;
use crate::sync::remote::SyncRemote;

impl CoreApi {
    /// Runs one full synchronization cycle against the active vault's configured `WebDAV` remote,
    /// emitting `SyncStarted`, optional `SyncConflictsDetected`, and `SyncCompleted` or sanitized
    /// `SyncFailed` events.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::VaultNotOpen`] when no vault is open, [`CoreError::SyncNotConfigured`]
    /// when `WebDAV` sync is disabled or has no URL, [`CoreError::SyncInProgress`] if a cycle is
    /// already running, [`CoreError::SyncAuthFailed`] on authentication rejection,
    /// [`CoreError::SyncPublishConflict`] if CAS retries are exhausted, or
    /// [`CoreError::SyncRemoteUnavailable`] / [`CoreError::SyncStoreCorrupt`] on transport or store failure.
    pub fn trigger_sync(&mut self) -> Result<SyncCycleSummary, CoreError> {
        let remote = self.build_configured_webdav_remote()?;
        let redaction_tokens = remote.redaction_tokens().to_vec();
        self.execute_sync_with_secrets(&SyncEngine::new(), &remote, "manual", &redaction_tokens)
    }

    /// Runs one full synchronization cycle using the default [`SyncEngine`] against an explicit
    /// [`SyncRemote`] implementation, emitting full lifecycle [`crate::CoreEvent`] updates.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, a sync is already running, or the cycle fails.
    pub fn trigger_sync_with_remote(
        &mut self,
        remote: &dyn SyncRemote,
        trigger: &str,
    ) -> Result<SyncCycleSummary, CoreError> {
        self.execute_sync_with_secrets(&SyncEngine::new(), remote, trigger, &[])
    }

    /// Runs one full synchronization cycle using an explicit [`SyncEngine`] (for example with
    /// registered plugin extension handlers or custom retry config) against `remote`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, a sync is already running, or the cycle fails.
    pub fn trigger_sync_with_engine(
        &mut self,
        engine: &SyncEngine,
        remote: &dyn SyncRemote,
        trigger: &str,
    ) -> Result<SyncCycleSummary, CoreError> {
        self.execute_sync_with_secrets(engine, remote, trigger, &[])
    }

    /// Executes one guarded sync cycle and emits terminal success or sanitized failure events.
    fn execute_sync_with_secrets(
        &mut self,
        engine: &SyncEngine,
        remote: &dyn SyncRemote,
        trigger: &str,
        extra_secrets: &[String],
    ) -> Result<SyncCycleSummary, CoreError> {
        self.begin_sync_run(trigger)?;
        match engine.sync_once(self, remote) {
            Ok(summary) => {
                let conflict_ids = summary
                    .conflicts
                    .iter()
                    .map(|report| report.conflict_id.clone())
                    .collect();
                let notice = SyncCompletedNotice {
                    conflict_ids,
                    deferred_local_occ_count: summary.deferred_local_occ.len(),
                    deleted_local_count: summary.deleted_local.len(),
                    deleted_remote_count: summary.deleted_remote.len(),
                    last_synced_at: self.now_utc().to_string(),
                    merged_count: summary.merged.len(),
                    moved_local_count: summary.moved_local.len(),
                    moved_remote_count: summary.moved_remote.len(),
                    pulled_count: summary.pulled.len(),
                    pushed_count: summary.pushed.len(),
                };
                self.finish_sync_run_success(notice);
                Ok(summary)
            }
            Err(sync_error) => {
                let core_error = SyncError::into_core_error(sync_error);
                self.finish_sync_run_failure(&core_error, extra_secrets);
                Err(core_error)
            }
        }
    }
}
