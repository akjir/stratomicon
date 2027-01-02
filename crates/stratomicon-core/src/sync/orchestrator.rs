// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! High-level [`CoreApi`] synchronization execution orchestration bridging [`SyncEngine`],
//! [`WebDavRemote`], and reactive [`crate::CoreEvent`] lifecycle notifications.
//!
//! Lives under `crate::sync` above `crate::api` alongside `sync::engine` so `crate::api` never
//! depends on `SyncEngine`, preserving `stratomicon-core`'s strictly acyclic module DAG.

use std::fmt::{Debug, Formatter, Result as FmtResult};
use std::sync::Arc;

use crate::api::webdav_sync::SyncCompletedNotice;
use crate::api::CoreApi;
use crate::error::CoreError;
use crate::logging::LogLevel;
use crate::secret_store::{CredentialStorageStatus, SecretString};
use crate::sync::credentials::{SyncCredentialProvider, WebDavAuth};
use crate::sync::engine::{SyncCycleSummary, SyncEngine};
use crate::sync::error::SyncError;
use crate::sync::remote::SyncRemote;
use crate::sync::webdav_config::WebDavConfig;
use crate::sync::webdav_remote::WebDavRemote;

/// Prepared off-lock sync run start handle carrying validated `WebDAV` config and credential
/// provider access so OS keyring resolution executes outside `Mutex<CoreApi>`.
pub struct PreparedSyncRunStart {
    config: WebDavConfig,
    config_generation: u64,
    sync_credentials: Arc<dyn SyncCredentialProvider>,
    trigger: String,
    vault_epoch: u64,
    vault_key: String,
}

impl PreparedSyncRunStart {
    /// Resolves `WebDAV` credentials from the OS keyring off-lock and constructs a validated
    /// [`WebDavRemote`] ready for [`CoreApi::finish_sync_run_prepare`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when credential resolution or [`WebDavRemote`] construction fails.
    pub fn execute_off_lock(self) -> Result<ResolvedSyncRunStart, CoreError> {
        let auth = self
            .sync_credentials
            .resolve(&self.vault_key, self.config.username.as_deref())
            .map_err(SyncError::into_core_error)?
            .unwrap_or(WebDavAuth::None);
        let storage = self.sync_credentials.storage_status(&self.vault_key);
        let redaction_tokens = auth.redaction_secret_tokens();
        let remote = WebDavRemote::new(self.config, auth)
            .map_err(|error| SyncError::Remote(error).into_core_error())?;
        Ok(ResolvedSyncRunStart {
            config_generation: self.config_generation,
            redaction_tokens,
            remote,
            storage,
            trigger: self.trigger,
            vault_epoch: self.vault_epoch,
        })
    }
}

impl Debug for PreparedSyncRunStart {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        formatter
            .debug_struct("PreparedSyncRunStart")
            .field("config_generation", &self.config_generation)
            .field("trigger", &self.trigger)
            .field("vault_epoch", &self.vault_epoch)
            .finish_non_exhaustive()
    }
}

/// Off-lock resolved sync run bundle ready to register redaction tokens and begin the active run
/// on [`CoreApi`] after re-verifying `vault_epoch` and `config_generation`.
pub struct ResolvedSyncRunStart {
    config_generation: u64,
    redaction_tokens: Vec<SecretString>,
    remote: WebDavRemote,
    storage: CredentialStorageStatus,
    trigger: String,
    vault_epoch: u64,
}

impl Debug for ResolvedSyncRunStart {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        formatter
            .debug_struct("ResolvedSyncRunStart")
            .field("config_generation", &self.config_generation)
            .field("redaction_token_count", &self.redaction_tokens.len())
            .field("remote", &self.remote)
            .field("trigger", &self.trigger)
            .field("vault_epoch", &self.vault_epoch)
            .finish_non_exhaustive()
    }
}

/// Prepared off-lock synchronization handle constructed under a short [`CoreApi`] lock so
/// transport bridges (`CoreBridge`) can execute all remote `WebDAV` I/O and local file scans off
/// `Mutex<CoreApi>` while enforcing single-vault epoch continuity.
pub struct PreparedSyncRun {
    remote: WebDavRemote,
    run_id: u64,
    vault_epoch: u64,
}

impl PreparedSyncRun {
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

impl Debug for PreparedSyncRun {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        formatter
            .debug_struct("PreparedSyncRun")
            .field("remote", &self.remote)
            .field("run_id", &self.run_id)
            .field("vault_epoch", &self.vault_epoch)
            .finish()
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
        let prepared = self.prepare_sync_run_off_lock(trigger)?;
        let resolved = prepared.execute_off_lock()?;
        self.finish_sync_run_prepare(resolved)
    }

    /// Captures validated `WebDAV` sync configuration and credential provider access under a short
    /// read lock so OS keyring resolution can execute off `Mutex<CoreApi>`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::VaultNotOpen`], [`CoreError::SyncNotConfigured`], or
    /// [`CoreError::SyncInProgress`].
    pub fn prepare_sync_run_off_lock(
        &self,
        trigger: &str,
    ) -> Result<PreparedSyncRunStart, CoreError> {
        let inputs = self.capture_sync_run_webdav_inputs()?;
        Ok(PreparedSyncRunStart {
            config: inputs.config,
            config_generation: inputs.config_generation,
            sync_credentials: inputs.sync_credentials,
            trigger: trigger.to_owned(),
            vault_epoch: inputs.vault_epoch,
            vault_key: inputs.vault_key,
        })
    }

    /// Finalizes an off-lock sync run start after re-verifying `vault_epoch` and config
    /// generation, registering secret redaction tokens, marking `sync_in_progress`, and emitting
    /// `SyncStarted`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::StaleVaultEpoch`], [`CoreError::SyncConfigInvalid`],
    /// [`CoreError::SyncInProgress`], or [`CoreError::VaultNotOpen`].
    pub fn finish_sync_run_prepare(
        &mut self,
        resolved: ResolvedSyncRunStart,
    ) -> Result<PreparedSyncRun, CoreError> {
        self.finish_sync_run_webdav_prepare(
            resolved.vault_epoch,
            resolved.config_generation,
            &resolved.storage,
            &resolved.redaction_tokens,
        )?;
        let run_id = self.begin_sync_run(&resolved.trigger)?;
        Ok(PreparedSyncRun {
            remote: resolved.remote,
            run_id,
            vault_epoch: resolved.vault_epoch,
        })
    }

    /// Commits a successful off-lock synchronization cycle prepared via [`Self::prepare_sync_run`],
    /// verifying `vault_epoch` and active `run_id` continuity before emitting terminal
    /// `SyncCompleted` events.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::StaleVaultEpoch`] when the vault was closed or switched mid-sync or
    /// `prepared` no longer matches the currently active sync run.
    pub fn commit_sync_run_success(
        &mut self,
        prepared: &PreparedSyncRun,
        summary: &SyncCycleSummary,
    ) -> Result<(), CoreError> {
        let retries = prepared.remote.take_retry_diagnostics();
        let current_epoch = self.vault_epoch();
        if current_epoch != prepared.vault_epoch || !self.is_active_sync_run(prepared.run_id) {
            self.record_sync_log_lazy(
                LogLevel::Warn,
                "sync.cycle.discarded_stale",
                None,
                |fields| {
                    fields.insert("run_id".to_owned(), prepared.run_id.to_string());
                    fields.insert(
                        "prepared_epoch".to_owned(),
                        prepared.vault_epoch.to_string(),
                    );
                    fields.insert("current_epoch".to_owned(), current_epoch.to_string());
                    fields.insert("outcome".to_owned(), "success".to_owned());
                },
            );
            return Err(CoreError::StaleVaultEpoch);
        }
        self.record_webdav_retry_diagnostics(&retries);
        let conflict_ids = self.persisted_or_summary_conflict_ids(summary);
        let notice = build_sync_completed_notice(summary, conflict_ids, self.now_utc().to_string());
        self.finish_sync_run_success(notice);
        Ok(())
    }

    /// Commits a failed off-lock synchronization cycle prepared via [`Self::prepare_sync_run`],
    /// clearing `sync_in_progress` and emitting sanitized `SyncFailed` when `vault_epoch` and active
    /// `run_id` still match.
    pub fn commit_sync_run_failure(&mut self, prepared: &PreparedSyncRun, error: &CoreError) {
        let retries = prepared.remote.take_retry_diagnostics();
        let current_epoch = self.vault_epoch();
        if current_epoch == prepared.vault_epoch && self.is_active_sync_run(prepared.run_id) {
            self.record_webdav_retry_diagnostics(&retries);
            self.finish_sync_run_failure(error, prepared.remote.redaction_tokens());
        } else {
            self.record_sync_log_lazy(
                LogLevel::Warn,
                "sync.cycle.discarded_stale",
                None,
                |fields| {
                    fields.insert("run_id".to_owned(), prepared.run_id.to_string());
                    fields.insert(
                        "prepared_epoch".to_owned(),
                        prepared.vault_epoch.to_string(),
                    );
                    fields.insert("current_epoch".to_owned(), current_epoch.to_string());
                    fields.insert("outcome".to_owned(), "failure".to_owned());
                },
            );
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
        self.execute_sync_with_secrets(
            &SyncEngine::new(),
            &remote,
            "manual",
            remote.redaction_tokens(),
            Some(&remote),
        )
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
        self.execute_sync_with_secrets(&SyncEngine::new(), remote, trigger, &[], None)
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
        self.execute_sync_with_secrets(engine, remote, trigger, &[], None)
    }

    /// Executes one guarded sync cycle and emits terminal success or sanitized failure events.
    fn execute_sync_with_secrets(
        &mut self,
        engine: &SyncEngine,
        remote: &dyn SyncRemote,
        trigger: &str,
        extra_secrets: &[SecretString],
        webdav_remote: Option<&WebDavRemote>,
    ) -> Result<SyncCycleSummary, CoreError> {
        let _ = self.begin_sync_run(trigger)?;
        let outcome = engine.sync_once(self, remote);
        if let Some(dav_remote) = webdav_remote {
            let retries = dav_remote.take_retry_diagnostics();
            self.record_webdav_retry_diagnostics(&retries);
        }
        match outcome {
            Ok(summary) => {
                let conflict_ids = self.persisted_or_summary_conflict_ids(&summary);
                let notice =
                    build_sync_completed_notice(&summary, conflict_ids, self.now_utc().to_string());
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

    /// Resolves authoritative persisted unresolved conflict IDs from `.stratomicon/sync/conflicts.json`,
    /// falling back to cycle-scoped `summary.conflicts` only if reading the conflict store fails.
    fn persisted_or_summary_conflict_ids(&self, summary: &SyncCycleSummary) -> Vec<String> {
        match self.list_sync_conflicts() {
            Ok(persisted) => persisted
                .into_iter()
                .map(|report| report.conflict_id)
                .collect(),
            Err(_) => summary
                .conflicts
                .iter()
                .map(|report| report.conflict_id.clone())
                .collect(),
        }
    }
}

/// Projects a completed [`SyncCycleSummary`] and authoritative unresolved conflict IDs into a
/// [`SyncCompletedNotice`] for event emission.
fn build_sync_completed_notice(
    summary: &SyncCycleSummary,
    conflict_ids: Vec<String>,
    last_synced_at: String,
) -> SyncCompletedNotice {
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

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::{Arc, Mutex};
    use std::time::{SystemTime, UNIX_EPOCH};

    use stratomicon_library::{encode_base64, NomUtcTimestamp};

    use crate::api::CoreApi;
    use crate::clock::SimulatedClock;
    use crate::events::CoreEvent;
    use crate::runtime::RuntimeMode;
    use crate::sync::remote::{PutCondition, SyncRemote};
    use crate::sync::simulated_remote::SimulatedRemote;
    use crate::sync::webdav_config::{ConfigureWebDavSyncRequest, WebDavSyncMode};

    static ORCHESTRATOR_TEST_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    fn unique_temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system time")
            .as_nanos();
        let sequence = ORCHESTRATOR_TEST_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let directory = std::env::temp_dir().join(format!(
            "stratomicon-orchestrator-{label}-{}-{nanos}-{sequence}",
            std::process::id()
        ));
        fs::create_dir_all(&directory).expect("create temp directory");
        directory
    }

    #[test]
    fn prepared_sync_run_debug_must_not_expose_webdav_credentials() {
        let temp_directory = unique_temp_dir("prepared-sync-debug");
        let mut core = CoreApi::new(RuntimeMode::LocalVault);
        let _ = core
            .open_vault(temp_directory.to_str().expect("utf8 path"), false)
            .expect("open vault");
        let secret_password = "SuperSecretPass!99";
        let expected_basic_encoded = encode_base64(format!("alice:{secret_password}").as_bytes());
        let _ = core
            .configure_webdav_sync(&ConfigureWebDavSyncRequest {
                allow_insecure_local_http: true,
                base_path: "vault".to_owned(),
                bearer_token: None,
                clear_credentials: false,
                enabled: true,
                password: Some(secret_password.to_owned()),
                sync_interval_seconds: 300,
                sync_mode: WebDavSyncMode::Manual,
                url: "http://127.0.0.1:8080/dav".to_owned(),
                username: "alice".to_owned(),
            })
            .expect("configure webdav basic");
        let prepared_basic = core.prepare_sync_run("manual").expect("prepare basic");
        let basic_debug = format!("{prepared_basic:?}");
        assert!(
            !basic_debug.contains(secret_password),
            "PreparedSyncRun Debug leaked raw password: {basic_debug}"
        );
        assert!(
            !basic_debug.contains(&expected_basic_encoded),
            "PreparedSyncRun Debug leaked Base64 Basic credential: {basic_debug}"
        );
        core.commit_sync_run_failure(
            &prepared_basic,
            &crate::error::CoreError::SyncRemoteUnavailable {
                detail: format!("failure containing {secret_password}"),
            },
        );

        let secret_bearer = "SuperSecretBearerToken!88";
        let _ = core
            .configure_webdav_sync(&ConfigureWebDavSyncRequest {
                allow_insecure_local_http: true,
                base_path: "vault".to_owned(),
                bearer_token: Some(secret_bearer.to_owned()),
                clear_credentials: false,
                enabled: true,
                password: None,
                sync_interval_seconds: 300,
                sync_mode: WebDavSyncMode::Manual,
                url: "http://127.0.0.1:8080/dav".to_owned(),
                username: String::new(),
            })
            .expect("configure webdav bearer");
        let prepared_bearer = core.prepare_sync_run("manual").expect("prepare bearer");
        let bearer_debug = format!("{prepared_bearer:?}");
        assert!(
            !bearer_debug.contains(secret_bearer),
            "PreparedSyncRun Debug leaked raw bearer token: {bearer_debug}"
        );

        let _ = fs::remove_dir_all(&temp_directory);
    }

    #[test]
    fn sync_completed_event_reports_persisted_unresolved_conflicts_across_cycles() {
        let temp_directory = unique_temp_dir("orchestrator-conflict-count");
        let now_utc = NomUtcTimestamp::parse_strict("2026-06-01T12:00:00Z").expect("valid utc");
        let clock = Arc::new(SimulatedClock::new(now_utc));
        let remote = SimulatedRemote::new(clock);
        let mut core = CoreApi::new(RuntimeMode::LocalVault);
        let _ = core
            .open_vault(temp_directory.to_str().expect("utf8 path"), false)
            .expect("open vault");
        let captured_events = Arc::new(Mutex::new(Vec::<CoreEvent>::new()));
        let sink_events = Arc::clone(&captured_events);
        let _subscription = core.subscribe_events(Arc::new(move |envelope| {
            sink_events
                .lock()
                .expect("events mutex")
                .push(envelope.event.clone());
        }));

        // Cycle 1: untracked corrupt remote .nom persists conflict C1 with no baseline entry.
        let etag = remote
            .put_object("Bad.nom", b"not valid nom", PutCondition::IfNoneMatch)
            .expect("put corrupt remote object");
        let summary_one = core
            .trigger_sync_with_remote(&remote, "manual")
            .expect("cycle 1");
        assert_eq!(summary_one.conflicts.len(), 1);
        let first_conflict_id = summary_one.conflicts[0].conflict_id.clone();

        // Remote removes Bad.nom while C1 remains unresolved in local conflicts.json.
        remote
            .delete_object("Bad.nom", &etag)
            .expect("delete corrupt remote object");
        captured_events.lock().expect("events mutex").clear();

        // Cycle 2: Bad.nom is absent everywhere, so C1 stays persisted in conflicts.json.
        let _summary_two = core
            .trigger_sync_with_remote(&remote, "manual")
            .expect("cycle 2");
        let persisted_conflicts = core
            .list_sync_conflicts()
            .expect("list persisted conflicts");
        assert_eq!(persisted_conflicts.len(), 1);
        assert_eq!(persisted_conflicts[0].conflict_id, first_conflict_id);

        let events = captured_events.lock().expect("events mutex").clone();
        let completed_conflict_count = events
            .iter()
            .find_map(|event| match event {
                CoreEvent::SyncCompleted { conflict_count, .. } => Some(*conflict_count),
                _ => None,
            })
            .expect("SyncCompleted event must be emitted");
        assert_eq!(
            completed_conflict_count,
            persisted_conflicts.len(),
            "SyncCompleted.conflict_count must equal persisted unresolved conflict count"
        );
        let detected_conflicts = events.iter().find_map(|event| match event {
            CoreEvent::SyncConflictsDetected {
                conflict_ids,
                unresolved_count,
            } => Some((conflict_ids.clone(), *unresolved_count)),
            _ => None,
        });
        assert_eq!(
            detected_conflicts,
            Some((vec![first_conflict_id.clone()], 1)),
            "SyncConflictsDetected must report persisted unresolved conflicts"
        );

        // Off-lock commit_sync_run_success must also report persisted conflicts even when summary is empty.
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
            .expect("configure webdav for off-lock commit");
        captured_events.lock().expect("events mutex").clear();
        let prepared = core.prepare_sync_run("manual").expect("prepare sync run");
        core.commit_sync_run_success(&prepared, &crate::sync::engine::SyncCycleSummary::default())
            .expect("commit sync run success");
        let off_lock_events = captured_events.lock().expect("events mutex").clone();
        let off_lock_completed = off_lock_events
            .iter()
            .find_map(|event| match event {
                CoreEvent::SyncCompleted { conflict_count, .. } => Some(*conflict_count),
                _ => None,
            })
            .expect("off-lock SyncCompleted event");
        assert_eq!(
            off_lock_completed, 1,
            "commit_sync_run_success must report persisted unresolved conflict count"
        );
        let off_lock_detected = off_lock_events.iter().find_map(|event| match event {
            CoreEvent::SyncConflictsDetected {
                conflict_ids,
                unresolved_count,
            } => Some((conflict_ids.clone(), *unresolved_count)),
            _ => None,
        });
        assert_eq!(
            off_lock_detected,
            Some((vec![first_conflict_id], 1)),
            "commit_sync_run_success must emit persisted conflict IDs in SyncConflictsDetected"
        );

        let _ = fs::remove_dir_all(&temp_directory);
    }

    #[test]
    fn stale_prepared_sync_run_must_not_clear_active_sync_or_emit_duplicate_completion() {
        let temp_directory = unique_temp_dir("stale-prepared-run");
        let mut core = CoreApi::new(RuntimeMode::LocalVault);
        let _ = core
            .open_vault(temp_directory.to_str().expect("utf8 path"), false)
            .expect("open vault");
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

        let run1 = core.prepare_sync_run("manual").expect("prepare run1");
        core.commit_sync_run_success(&run1, &crate::sync::engine::SyncCycleSummary::default())
            .expect("commit run1");

        // Replaying run1 when no sync is active must fail.
        assert!(
            core.commit_sync_run_success(&run1, &crate::sync::engine::SyncCycleSummary::default())
                .is_err(),
            "replaying already-committed PreparedSyncRun must be rejected"
        );

        // Start run2 in the same vault_epoch; stale run1 failure must NOT clear run2's sync_in_progress flag.
        let run2 = core.prepare_sync_run("manual").expect("prepare run2");
        core.commit_sync_run_failure(&run1, &crate::error::CoreError::SyncAuthFailed);
        assert!(
            core.get_sync_status().expect("status").sync_in_progress,
            "stale run1 commit_sync_run_failure must not clear active run2 sync_in_progress"
        );
        assert!(
            matches!(
                core.prepare_sync_run("manual"),
                Err(crate::error::CoreError::SyncInProgress)
            ),
            "concurrent run3 must still be rejected with SyncInProgress while run2 is active"
        );

        core.commit_sync_run_success(&run2, &crate::sync::engine::SyncCycleSummary::default())
            .expect("commit run2");
        let _ = fs::remove_dir_all(&temp_directory);
    }

    #[test]
    fn configure_webdav_sync_rejects_invalid_bearer_tokens_before_persisting() {
        let temp_directory = unique_temp_dir("invalid-bearer-config");
        let mut core = CoreApi::new(RuntimeMode::LocalVault);
        let _ = core
            .open_vault(temp_directory.to_str().expect("utf8 path"), false)
            .expect("open vault");

        for bad_token in ["tok\x1ben", "tok en", "tok\ten", "tok\u{202E}en", "töken"] {
            let result = core.configure_webdav_sync(&ConfigureWebDavSyncRequest {
                allow_insecure_local_http: true,
                base_path: "vault".to_owned(),
                bearer_token: Some(bad_token.to_owned()),
                clear_credentials: false,
                enabled: true,
                password: None,
                sync_interval_seconds: 300,
                sync_mode: WebDavSyncMode::Manual,
                url: "http://127.0.0.1:8080/dav".to_owned(),
                username: String::new(),
            });
            assert!(
                matches!(result, Err(crate::error::CoreError::SyncConfigInvalid { .. })),
                "configure_webdav_sync must reject invalid Bearer token {bad_token:?}, got {result:?}"
            );
        }

        let _ = fs::remove_dir_all(&temp_directory);
    }
}
