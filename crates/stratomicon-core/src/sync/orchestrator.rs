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
use crate::sync::webdav_remote::WebDavRemote;

/// Prepared off-lock synchronization handle constructed under a short [`CoreApi`] lock so
/// transport bridges (`CoreBridge`) can execute all remote `WebDAV` I/O and local file scans off
/// `Mutex<CoreApi>` while enforcing single-vault epoch continuity.
#[derive(Debug)]
pub struct PreparedSyncRun {
    redaction_tokens: Vec<String>,
    remote: WebDavRemote,
    vault_epoch: u64,
}

impl PreparedSyncRun {
    /// Returns the secret redaction tokens registered for sanitizing terminal failure messages.
    #[must_use]
    pub fn redaction_tokens(&self) -> &[String] {
        &self.redaction_tokens
    }

    /// Borrows the validated [`WebDavRemote`] client for off-lock sync execution.
    #[must_use]
    pub const fn remote(&self) -> &WebDavRemote {
        &self.remote
    }

    /// Returns the active vault epoch captured when this sync run started.
    #[must_use]
    pub const fn vault_epoch(&self) -> u64 {
        self.vault_epoch
    }
}

impl CoreApi {
    /// Prepares a configured [`WebDavRemote`], marks the vault's sync run active, and emits
    /// `SyncStarted` so callers holding `Arc<Mutex<CoreApi>>` can release the lock before executing
    /// [`SyncEngine::sync_once_with_access`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::VaultNotOpen`], [`CoreError::SyncNotConfigured`],
    /// [`CoreError::SyncInProgress`], or [`CoreError::SyncConfigInvalid`].
    pub fn prepare_sync_run(&mut self, trigger: &str) -> Result<PreparedSyncRun, CoreError> {
        let remote = self.build_configured_webdav_remote()?;
        let redaction_tokens = remote.redaction_tokens().to_vec();
        self.begin_sync_run(trigger)?;
        Ok(PreparedSyncRun {
            redaction_tokens,
            remote,
            vault_epoch: self.vault_epoch(),
        })
    }

    /// Commits a successful off-lock synchronization cycle prepared via [`Self::prepare_sync_run`],
    /// verifying `vault_epoch` continuity before emitting terminal `SyncCompleted` events.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::StaleVaultEpoch`] when the vault was closed or switched mid-sync.
    pub fn commit_sync_run_success(
        &mut self,
        prepared: &PreparedSyncRun,
        summary: &SyncCycleSummary,
    ) -> Result<(), CoreError> {
        if self.vault_epoch() != prepared.vault_epoch {
            return Err(CoreError::StaleVaultEpoch);
        }
        let notice = build_sync_completed_notice(summary, self.now_utc().to_string());
        self.finish_sync_run_success(notice);
        Ok(())
    }

    /// Commits a failed off-lock synchronization cycle prepared via [`Self::prepare_sync_run`],
    /// clearing `sync_in_progress` and emitting sanitized `SyncFailed` when `vault_epoch` still matches.
    pub fn commit_sync_run_failure(&mut self, prepared: &PreparedSyncRun, error: &CoreError) {
        if self.vault_epoch() == prepared.vault_epoch {
            self.finish_sync_run_failure(error, &prepared.redaction_tokens);
        }
    }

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
                let notice = build_sync_completed_notice(&summary, self.now_utc().to_string());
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

/// Projects a completed [`SyncCycleSummary`] into a [`SyncCompletedNotice`] for event emission.
fn build_sync_completed_notice(
    summary: &SyncCycleSummary,
    last_synced_at: String,
) -> SyncCompletedNotice {
    let conflict_ids = summary
        .conflicts
        .iter()
        .map(|report| report.conflict_id.clone())
        .collect();
    SyncCompletedNotice {
        conflict_ids,
        deferred_local_occ_count: summary.deferred_local_occ.len(),
        deleted_local_count: summary.deleted_local.len(),
        deleted_remote_count: summary.deleted_remote.len(),
        last_synced_at,
        merged_count: summary.merged.len(),
        moved_local_count: summary.moved_local.len(),
        moved_remote_count: summary.moved_remote.len(),
        pulled_count: summary.pulled.len(),
        pushed_count: summary.pushed.len(),
    }
}
