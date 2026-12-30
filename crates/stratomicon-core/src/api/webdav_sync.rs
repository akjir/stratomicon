// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Thin [`CoreApi`] facade for vault-local `WebDAV` synchronization configuration, secure
//! credential separation, non-mutating connection probes, enriched sync status reporting, and
//! sanitized sync lifecycle event emission.
//!
//! Strictly imports only leaf `crate::sync::{conflict, credentials, error, webdav_config,
//! webdav_remote}` modules (never `sync::engine`, `sync::orchestrator`, or `sync::mod`) to keep
//! `stratomicon-core`'s internal module DAG strictly acyclic.

use std::time::Instant;

use crate::api::CoreApi;
use crate::error::CoreError;
use crate::events::{CoreEvent, MutationSource};
use crate::logging::LogLevel;
use crate::services::EventLogSink;
use crate::settings::{SettingsScope, WEBDAV_SYNC_CONFIG_KEYS};
use crate::sync::conflict::SyncStatusSnapshot;
use crate::sync::credentials::{SecretString, WebDavAuth};
use crate::sync::error::SyncError;
use crate::sync::webdav_config::{
    normalize_webdav_base_path, sanitize_webdav_error_text, validate_sync_interval,
    validate_webdav_url, validate_webdav_username, webdav_urls_share_origin,
    ConfigureWebDavSyncRequest, TestWebDavConnectionRequest, WebDavConfig,
    WebDavConnectionTestResult, WebDavSyncConfigSnapshot,
};
use crate::sync::webdav_remote::{WebDavRemote, WebDavRetryDiagnostic};

/// Summary metrics forwarded from `sync::orchestrator` to emit [`CoreEvent::SyncCompleted`].
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct SyncCompletedNotice {
    pub(crate) conflict_ids: Vec<String>,
    pub(crate) deferred_local_occ_count: usize,
    pub(crate) deleted_local_count: usize,
    pub(crate) deleted_remote_count: usize,
    pub(crate) last_synced_at: String,
    pub(crate) merged_count: usize,
    pub(crate) moved_local_count: usize,
    pub(crate) moved_remote_count: usize,
    pub(crate) pulled_count: usize,
    pub(crate) pushed_count: usize,
}

impl CoreApi {
    /// Updates vault-local `WebDAV` sync settings in `vault_local` `config.nom` and stores or
    /// clears credentials strictly inside the runtime [`crate::SyncCredentialProvider`] (never in
    /// `.nom` files or logs).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::VaultNotOpen`] when no vault is open, [`CoreError::SyncConfigInvalid`]
    /// when URL/TLS, base path, username, interval, or secret validation fails, or [`CoreError`]
    /// on config persistence failure.
    pub fn configure_webdav_sync(
        &mut self,
        request: &ConfigureWebDavSyncRequest,
    ) -> Result<WebDavSyncConfigSnapshot, CoreError> {
        let vault_key = self.active_vault_credential_key()?;
        let previous_config = self.settings.webdav_sync_config();

        let trimmed_url = request.url.trim();
        let trimmed_username = request.username.trim();
        let optional_username = if trimmed_username.is_empty() {
            None
        } else {
            Some(trimmed_username)
        };
        if request.enabled && trimmed_url.is_empty() {
            return Err(CoreError::SyncConfigInvalid {
                detail: "WebDAV URL is required when synchronization is enabled.".to_owned(),
            });
        }
        if !trimmed_url.is_empty() {
            validate_webdav_url(trimmed_url, request.allow_insecure_local_http)
                .map_err(|err| SyncError::Remote(err).into_core_error())?;
        }
        let normalized_base = normalize_webdav_base_path(&request.base_path)
            .map_err(|err| SyncError::Remote(err).into_core_error())?;
        validate_webdav_username(optional_username)
            .map_err(|err| SyncError::Remote(err).into_core_error())?;
        validate_sync_interval(request.sync_interval_seconds)
            .map_err(|err| SyncError::Remote(err).into_core_error())?;

        let new_auth = parse_requested_auth_update(
            optional_username,
            request.password.as_deref(),
            request.bearer_token.as_deref(),
            request.clear_credentials,
        )?;
        let previous_url = previous_config.endpoint_url.trim();
        let origin_changed = !previous_url.is_empty()
            && (trimmed_url.is_empty()
                || !webdav_urls_share_origin(
                    previous_url,
                    previous_config.allow_insecure_local_http,
                    trimmed_url,
                    request.allow_insecure_local_http,
                ));
        let should_clear_credentials = request.clear_credentials
            || (new_auth.is_none() && (trimmed_url.is_empty() || origin_changed));

        if let Some(ref auth) = new_auth {
            self.register_sync_redaction_tokens(&auth.redaction_tokens());
        }

        let validated_config = WebDavConfig {
            allow_insecure_local_http: request.allow_insecure_local_http,
            base_path: normalized_base,
            enabled: request.enabled,
            endpoint_url: trimmed_url.to_owned(),
            sync_interval_seconds: request.sync_interval_seconds,
            sync_mode: request.sync_mode,
            username: optional_username.map(str::to_owned),
            ..WebDavConfig::default()
        };

        // Persist settings FIRST so persistence failures never wipe or desynchronize stored
        // runtime credentials. Roll back settings if updating credentials subsequently fails.
        let now = self.now_utc();
        let written_bucket = self
            .settings
            .persist_webdav_sync_config_quiet(&validated_config, now)?;

        let credential_update = if should_clear_credentials {
            self.sync_credentials.clear(&vault_key).map(|_| ())
        } else if let Some(auth) = new_auth {
            self.sync_credentials.store(&vault_key, auth)
        } else {
            Ok(())
        };
        if let Err(sync_error) = credential_update {
            let _ = self
                .settings
                .persist_webdav_sync_config_quiet(&previous_config, now);
            return Err(sync_error.into_core_error());
        }

        let vault_epoch = self.vault_session.vault_epoch();
        let active_source = self.active_source;
        {
            let mut sink = EventLogSink::new(
                &mut self.events,
                self.logging.store_mut(),
                vault_epoch,
                active_source,
            );
            sink.emit(CoreEvent::SettingsChanged {
                bucket: written_bucket,
                keys: WEBDAV_SYNC_CONFIG_KEYS
                    .iter()
                    .map(|key| (*key).to_owned())
                    .collect(),
                scope: SettingsScope::Global("sync".to_owned()),
            });
        }

        let snapshot = self.get_webdav_sync_config()?;
        self.log_credential_fallback_if_active(&snapshot.credential_storage, "configure");
        self.record_sync_log_lazy(LogLevel::Info, "sync.webdav.configured", None, |fields| {
            fields.insert("configured".to_owned(), snapshot.configured.to_string());
            fields.insert(
                "credential_backend".to_owned(),
                snapshot.credential_storage.backend.as_str().to_owned(),
            );
            fields.insert(
                "credential_fallback".to_owned(),
                snapshot.credential_storage.fallback_active.to_string(),
            );
            fields.insert("enabled".to_owned(), snapshot.enabled.to_string());
            fields.insert(
                "has_credentials".to_owned(),
                snapshot.has_credentials.to_string(),
            );
            fields.insert(
                "sync_mode".to_owned(),
                snapshot.sync_mode.as_str().to_owned(),
            );
            fields.insert(
                "sync_interval_seconds".to_owned(),
                snapshot.sync_interval_seconds.to_string(),
            );
        });
        Ok(snapshot)
    }

    /// Returns the sanitized vault-local `WebDAV` sync configuration (never exposing secrets).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::VaultNotOpen`] when no vault is open.
    pub fn get_webdav_sync_config(&self) -> Result<WebDavSyncConfigSnapshot, CoreError> {
        let vault_key = self.active_vault_credential_key()?;
        let config = self.settings.webdav_sync_config();
        let configured = !config.endpoint_url.trim().is_empty();
        let has_credentials = self
            .sync_credentials
            .has_credentials_with_probe(&vault_key, configured)
            .unwrap_or(false);
        let credential_storage = self.sync_credentials.storage_status(&vault_key);
        Ok(WebDavSyncConfigSnapshot {
            allow_insecure_local_http: config.allow_insecure_local_http,
            base_path: config.base_path,
            configured,
            credential_storage,
            enabled: config.enabled,
            has_credentials,
            sync_interval_seconds: config.sync_interval_seconds,
            sync_mode: config.sync_mode,
            url: config.endpoint_url,
            username: config.username.unwrap_or_default(),
        })
    }

    /// Resolves and validates a [`WebDavRemote`] client for a non-mutating connection probe so
    /// transport bridges (`CoreBridge`) can execute the network round-trip off the core lock.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::VaultNotOpen`] when no vault is open, [`CoreError::SyncNotConfigured`]
    /// when neither saved nor overridden URL is present, or [`CoreError::SyncConfigInvalid`] when
    /// URL/TLS, base path, username, or credential parameters fail validation.
    pub fn prepare_webdav_connection_test(
        &mut self,
        request: &TestWebDavConnectionRequest,
    ) -> Result<WebDavRemote, CoreError> {
        let vault_key = self.active_vault_credential_key()?;
        let saved = self.settings.webdav_sync_config();

        let effective_url = request
            .url
            .as_deref()
            .map_or_else(|| saved.endpoint_url.trim(), str::trim)
            .to_owned();
        if effective_url.is_empty() {
            return Err(CoreError::SyncNotConfigured);
        }

        let effective_base_path = request
            .base_path
            .as_deref()
            .unwrap_or(&saved.base_path)
            .to_owned();
        let effective_allow_insecure = request
            .allow_insecure_local_http
            .unwrap_or(saved.allow_insecure_local_http);
        let effective_username = match request.username.as_deref() {
            Some(override_user) => {
                let trimmed = override_user.trim();
                if trimmed.is_empty() {
                    None
                } else {
                    Some(trimmed.to_owned())
                }
            }
            None => saved.username,
        };

        let explicit_auth = parse_requested_auth_update(
            effective_username.as_deref(),
            request.password.as_deref(),
            request.bearer_token.as_deref(),
            false,
        )?;
        let saved_url = saved.endpoint_url.trim();
        let can_reuse_saved_credentials = !saved_url.is_empty()
            && webdav_urls_share_origin(
                saved_url,
                saved.allow_insecure_local_http,
                &effective_url,
                effective_allow_insecure,
            );
        let auth = match explicit_auth {
            Some(candidate) => candidate,
            None if can_reuse_saved_credentials => {
                let resolved = self
                    .sync_credentials
                    .resolve(&vault_key, effective_username.as_deref())
                    .map_err(SyncError::into_core_error)?
                    .unwrap_or(WebDavAuth::None);
                let storage = self.sync_credentials.storage_status(&vault_key);
                self.log_credential_fallback_if_active(&storage, "connection_test");
                resolved
            }
            None => WebDavAuth::None,
        };
        self.register_sync_redaction_tokens(&auth.redaction_tokens());

        let effective_config = WebDavConfig {
            allow_insecure_local_http: effective_allow_insecure,
            base_path: effective_base_path,
            endpoint_url: effective_url,
            username: effective_username,
            ..saved
        };
        WebDavRemote::new(effective_config, auth)
            .map_err(|error| SyncError::Remote(error).into_core_error())
    }

    /// Executes a non-mutating `WebDAV` connectivity, TLS, and authentication probe against either
    /// the saved vault-local settings or optional unsaved overrides in `request`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::VaultNotOpen`], [`CoreError::SyncNotConfigured`], or
    /// [`CoreError::SyncConfigInvalid`] before sending any network request.
    pub fn test_webdav_connection(
        &mut self,
        request: &TestWebDavConnectionRequest,
    ) -> Result<WebDavConnectionTestResult, CoreError> {
        let remote = self.prepare_webdav_connection_test(request)?;
        let result = remote.test_connection();
        let retries = remote.take_retry_diagnostics();
        self.record_webdav_retry_diagnostics(&retries);
        let level = if result.ok {
            LogLevel::Info
        } else {
            LogLevel::Warn
        };
        let detail = (!result.ok).then_some(result.message.as_str());
        self.record_sync_log_lazy(level, "sync.webdav.connection_test", detail, |fields| {
            fields.insert("ok".to_owned(), result.ok.to_string());
            fields.insert("duration_ms".to_owned(), result.latency_ms.to_string());
            fields.insert(
                "base_collection_exists".to_owned(),
                result.base_collection_exists.to_string(),
            );
            if let Some(status) = result.http_status {
                fields.insert("status".to_owned(), status.to_string());
            }
            if let Some(ref error_code) = result.error_code {
                fields.insert("error_code".to_owned(), error_code.clone());
            }
        });
        Ok(result)
    }

    /// Returns a stable vault credential lookup key (`vault_id` when registered, else normalized vault path).
    pub(crate) fn active_vault_credential_key(&self) -> Result<String, CoreError> {
        let _ = self.vault_session.open_vault_ref()?;
        if let Some(vault_id) = self.settings.vault_local_id() {
            return Ok(vault_id.to_owned());
        }
        self.vault_session
            .session()
            .vault_path()
            .map(|path| path.as_str().to_owned())
            .ok_or(CoreError::VaultNotOpen)
    }

    /// Marks a sync run active, allocates a monotonic run ID, and emits [`CoreEvent::SyncStarted`],
    /// rejecting concurrent re-entry.
    pub(crate) fn begin_sync_run(&mut self, trigger: &str) -> Result<u64, CoreError> {
        let _ = self.vault_session.open_vault_ref()?;
        if self.sync_in_progress {
            return Err(CoreError::SyncInProgress);
        }
        self.sync_run_seq = self.sync_run_seq.wrapping_add(1);
        let run_id = self.sync_run_seq;
        let normalized_trigger = if trigger.trim().is_empty() {
            "manual".to_owned()
        } else {
            trigger.trim().to_owned()
        };
        self.active_sync_run_id = Some(run_id);
        self.active_sync_started_at = Some(Instant::now());
        self.active_sync_trigger = Some(normalized_trigger.clone());
        self.sync_in_progress = true;
        self.record_sync_log_lazy(LogLevel::Info, "sync.cycle.started", None, |fields| {
            fields.insert("run_id".to_owned(), run_id.to_string());
            fields.insert("trigger".to_owned(), normalized_trigger.clone());
        });
        let vault_epoch = self.vault_session.vault_epoch();
        self.events.emit_and_notify(
            vault_epoch,
            MutationSource::Sync,
            CoreEvent::SyncStarted {
                trigger: normalized_trigger,
            },
        );
        Ok(run_id)
    }

    /// Builds a configured [`WebDavRemote`] for the active open vault after registering secret
    /// redaction tokens with [`crate::logging::LogStore`].
    pub(crate) fn build_configured_webdav_remote(&mut self) -> Result<WebDavRemote, CoreError> {
        let vault_key = self.active_vault_credential_key()?;
        let config = self.settings.webdav_sync_config();
        if !config.enabled || config.endpoint_url.trim().is_empty() {
            return Err(CoreError::SyncNotConfigured);
        }
        let auth = self
            .sync_credentials
            .resolve(&vault_key, config.username.as_deref())
            .map_err(SyncError::into_core_error)?
            .unwrap_or(WebDavAuth::None);
        let storage = self.sync_credentials.storage_status(&vault_key);
        self.log_credential_fallback_if_active(&storage, "sync_run");
        self.register_sync_redaction_tokens(&auth.redaction_tokens());
        WebDavRemote::new(config, auth).map_err(|error| SyncError::Remote(error).into_core_error())
    }

    /// Captures the active vault's credential key and effective `WebDAV` configuration before a
    /// generic settings mutation or reload so origin changes purge stale credentials.
    pub(crate) fn capture_active_webdav_origin_state(&self) -> Option<(String, WebDavConfig)> {
        self.active_vault_credential_key()
            .ok()
            .map(|vault_key| (vault_key, self.settings.webdav_sync_config()))
    }

    /// Clears stored `WebDAV` credentials for the active vault whenever a configuration mutation
    /// or vault-local detachment removes or changes the effective `WebDAV` endpoint origin.
    pub(crate) fn clear_webdav_credentials_if_origin_changed(
        &mut self,
        previous: Option<(String, WebDavConfig)>,
    ) {
        let Some((previous_key, previous_config)) = previous else {
            return;
        };
        let previous_url = previous_config.endpoint_url.trim();
        if previous_url.is_empty() {
            return;
        }
        let next_config = self.settings.webdav_sync_config();
        let next_url = next_config.endpoint_url.trim();
        let origin_changed = next_url.is_empty()
            || !webdav_urls_share_origin(
                previous_url,
                previous_config.allow_insecure_local_http,
                next_url,
                next_config.allow_insecure_local_http,
            );
        if origin_changed {
            let mut purged_any = false;
            match self.sync_credentials.clear(&previous_key) {
                Ok(cleared) => {
                    purged_any |= cleared;
                }
                Err(sync_error) => {
                    let core_error = sync_error.into_core_error();
                    self.record_sync_log_lazy(
                        LogLevel::Warn,
                        "sync.credentials.cleanup_failed",
                        Some(core_error.public_message()),
                        |fields| {
                            fields.insert("error_code".to_owned(), core_error.code().to_owned());
                            fields.insert("reason".to_owned(), "origin_changed".to_owned());
                        },
                    );
                }
            }
            if let Ok(next_key) = self.active_vault_credential_key() {
                if next_key != previous_key {
                    match self.sync_credentials.clear(&next_key) {
                        Ok(cleared) => {
                            purged_any |= cleared;
                        }
                        Err(sync_error) => {
                            let core_error = sync_error.into_core_error();
                            self.record_sync_log_lazy(
                                LogLevel::Warn,
                                "sync.credentials.cleanup_failed",
                                Some(core_error.public_message()),
                                |fields| {
                                    fields.insert(
                                        "error_code".to_owned(),
                                        core_error.code().to_owned(),
                                    );
                                    fields.insert("reason".to_owned(), "origin_changed".to_owned());
                                },
                            );
                        }
                    }
                }
            }
            if purged_any {
                self.record_sync_log_lazy(
                    LogLevel::Info,
                    "sync.credentials.purged",
                    None,
                    |fields| {
                        fields.insert("reason".to_owned(), "origin_changed".to_owned());
                    },
                );
            }
        }
    }

    /// Enriches a baseline/conflict [`SyncStatusSnapshot`] with active `WebDAV` configuration,
    /// credential availability, and in-memory run status.
    pub(crate) fn enrich_sync_status(
        &self,
        mut status: SyncStatusSnapshot,
    ) -> Result<SyncStatusSnapshot, CoreError> {
        let vault_key = self.active_vault_credential_key()?;
        let config = self.settings.webdav_sync_config();
        let configured = !config.endpoint_url.trim().is_empty();
        let has_credentials = self
            .sync_credentials
            .has_credentials_with_probe(&vault_key, configured)
            .unwrap_or(false);
        status.configured = configured;
        status.credential_storage = self.sync_credentials.storage_status(&vault_key);
        status.enabled = config.enabled;
        status.has_credentials = has_credentials;
        status.last_error.clone_from(&self.sync_last_error);
        status.sync_in_progress = self.sync_in_progress;
        status.sync_interval_seconds = config.sync_interval_seconds;
        status.sync_mode = config.sync_mode;
        Ok(status)
    }

    /// Emits a sanitized warning log entry when OS keyring storage degraded to RAM session fallback.
    fn log_credential_fallback_if_active(
        &mut self,
        status: &crate::sync::credentials::CredentialStorageStatus,
        operation: &str,
    ) {
        if !status.fallback_active {
            return;
        }
        self.record_sync_log_lazy(
            LogLevel::Warn,
            "sync.credentials.keyring_fallback",
            status.fallback_reason.as_deref(),
            |fields| {
                fields.insert("backend".to_owned(), status.backend.as_str().to_owned());
                fields.insert("operation".to_owned(), operation.to_owned());
                fields.insert("persistent".to_owned(), status.persistent.to_string());
            },
        );
    }

    /// Finalizes a failed sync run, persists the sanitized last error, logs it, and emits
    /// [`CoreEvent::SyncFailed`].
    pub(crate) fn finish_sync_run_failure(&mut self, error: &CoreError, extra_secrets: &[String]) {
        let run_id = self.active_sync_run_id.take();
        let duration_ms = self
            .active_sync_started_at
            .take()
            .map(|started| u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX));
        let trigger = self.active_sync_trigger.take();
        self.sync_in_progress = false;
        let sanitized_message = sanitize_webdav_error_text(&error.to_string(), extra_secrets);
        self.sync_last_error = Some(sanitized_message.clone());

        self.record_sync_log_lazy(
            LogLevel::Error,
            "sync.cycle.failed",
            Some(&sanitized_message),
            |fields| {
                fields.insert("error_code".to_owned(), error.code().to_owned());
                if let Some(id) = run_id {
                    fields.insert("run_id".to_owned(), id.to_string());
                }
                if let Some(ref trigger_label) = trigger {
                    fields.insert("trigger".to_owned(), trigger_label.clone());
                }
                if let Some(elapsed) = duration_ms {
                    fields.insert("duration_ms".to_owned(), elapsed.to_string());
                }
            },
        );
        let vault_epoch = self.vault_session.vault_epoch();
        self.events.emit_and_notify(
            vault_epoch,
            MutationSource::Sync,
            CoreEvent::SyncFailed {
                error_code: error.code().to_owned(),
                message: sanitized_message,
            },
        );
    }

    /// Finalizes a completed sync run, clears `sync_last_error`, emits [`CoreEvent::SyncConflictsDetected`]
    /// when conflicts exist, and emits [`CoreEvent::SyncCompleted`].
    pub(crate) fn finish_sync_run_success(&mut self, mut notice: SyncCompletedNotice) {
        let run_id = self.active_sync_run_id.take();
        let duration_ms = self
            .active_sync_started_at
            .take()
            .map(|started| u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX));
        let trigger = self.active_sync_trigger.take();
        self.sync_in_progress = false;
        self.sync_last_error = None;
        notice.conflict_ids.sort_unstable();
        notice.conflict_ids.dedup();
        let conflict_count = notice.conflict_ids.len();
        let vault_epoch = self.vault_session.vault_epoch();

        if !notice.conflict_ids.is_empty() {
            self.events.emit_and_notify(
                vault_epoch,
                MutationSource::Sync,
                CoreEvent::SyncConflictsDetected {
                    conflict_ids: notice.conflict_ids,
                    unresolved_count: conflict_count,
                },
            );
        }

        let level = if conflict_count > 0 {
            LogLevel::Warn
        } else {
            LogLevel::Info
        };
        self.record_sync_log_lazy(level, "sync.cycle.completed", None, |fields| {
            if let Some(id) = run_id {
                fields.insert("run_id".to_owned(), id.to_string());
            }
            if let Some(ref trigger_label) = trigger {
                fields.insert("trigger".to_owned(), trigger_label.clone());
            }
            if let Some(elapsed) = duration_ms {
                fields.insert("duration_ms".to_owned(), elapsed.to_string());
            }
            fields.insert("conflict_count".to_owned(), conflict_count.to_string());
            fields.insert(
                "deferred_local_occ_count".to_owned(),
                notice.deferred_local_occ_count.to_string(),
            );
            fields.insert(
                "deleted_local_count".to_owned(),
                notice.deleted_local_count.to_string(),
            );
            fields.insert(
                "deleted_remote_count".to_owned(),
                notice.deleted_remote_count.to_string(),
            );
            fields.insert("merged_count".to_owned(), notice.merged_count.to_string());
            fields.insert(
                "moved_local_count".to_owned(),
                notice.moved_local_count.to_string(),
            );
            fields.insert(
                "moved_remote_count".to_owned(),
                notice.moved_remote_count.to_string(),
            );
            fields.insert("pulled_count".to_owned(), notice.pulled_count.to_string());
            fields.insert("pushed_count".to_owned(), notice.pushed_count.to_string());
        });

        self.events.emit_and_notify(
            vault_epoch,
            MutationSource::Sync,
            CoreEvent::SyncCompleted {
                conflict_count,
                deferred_local_occ_count: notice.deferred_local_occ_count,
                deleted_local_count: notice.deleted_local_count,
                deleted_remote_count: notice.deleted_remote_count,
                last_synced_at: notice.last_synced_at,
                merged_count: notice.merged_count,
                moved_local_count: notice.moved_local_count,
                moved_remote_count: notice.moved_remote_count,
                pulled_count: notice.pulled_count,
                pushed_count: notice.pushed_count,
            },
        );
    }

    /// Records drained transient `WebDAV` retry warnings under [`crate::logging::LogSubsystem::Sync`].
    pub(crate) fn record_webdav_retry_diagnostics(
        &mut self,
        diagnostics: &[WebDavRetryDiagnostic],
    ) {
        for retry in diagnostics {
            self.record_sync_log_lazy(LogLevel::Warn, "sync.webdav.retry", None, |fields| {
                fields.insert("method".to_owned(), retry.method.clone());
                fields.insert("attempt".to_owned(), retry.attempt.to_string());
                fields.insert("delay_ms".to_owned(), retry.delay_ms.to_string());
                fields.insert("reason".to_owned(), retry.reason.clone());
                if let Some(status) = retry.status {
                    fields.insert("status".to_owned(), status.to_string());
                }
            });
        }
    }

    /// Returns `true` when `run_id` identifies the currently active synchronization run.
    #[must_use]
    pub(crate) const fn is_active_sync_run(&self, run_id: u64) -> bool {
        self.sync_in_progress && matches!(self.active_sync_run_id, Some(active) if active == run_id)
    }

    /// Registers credential tokens in [`crate::logging::LogStore`] so they are redacted in all logs.
    pub(crate) fn register_sync_redaction_tokens(&mut self, tokens: &[String]) {
        let store = self.logging.store_mut();
        for token in tokens {
            store.register_secret(token);
        }
    }
}

/// Validates optional Basic password or Bearer token updates from configure/test requests.
fn parse_requested_auth_update(
    username: Option<&str>,
    password: Option<&str>,
    bearer_token: Option<&str>,
    clear_credentials: bool,
) -> Result<Option<WebDavAuth>, CoreError> {
    if clear_credentials {
        return Ok(None);
    }
    let has_password = password.is_some_and(|raw| !raw.is_empty());
    let has_bearer = bearer_token.is_some_and(|raw| !raw.is_empty());
    if has_password && has_bearer {
        return Err(CoreError::SyncConfigInvalid {
            detail: "Specify either a password or a bearer token, not both.".to_owned(),
        });
    }
    if let Some(raw_token) = bearer_token.filter(|raw| !raw.is_empty()) {
        let token = SecretString::new(raw_token).ok_or_else(|| CoreError::SyncConfigInvalid {
            detail: "Bearer token is empty, oversized, or contains forbidden control bytes."
                .to_owned(),
        })?;
        let candidate = WebDavAuth::Bearer { token };
        if candidate.authorization_header_value().is_none() {
            return Err(CoreError::SyncConfigInvalid {
                detail: "Bearer token contains whitespace, control, or non-ASCII characters."
                    .to_owned(),
            });
        }
        return Ok(Some(candidate));
    }
    if let Some(raw_password) = password.filter(|raw| !raw.is_empty()) {
        let effective_username = username.ok_or_else(|| CoreError::SyncConfigInvalid {
            detail: "WebDAV username is required when setting a password.".to_owned(),
        })?;
        let secret =
            SecretString::new(raw_password).ok_or_else(|| CoreError::SyncConfigInvalid {
                detail: "Password is empty, oversized, or contains forbidden control bytes."
                    .to_owned(),
            })?;
        let candidate = WebDavAuth::Basic {
            password: secret,
            username: effective_username.to_owned(),
        };
        if candidate.authorization_header_value().is_none() {
            return Err(CoreError::SyncConfigInvalid {
                detail:
                    "WebDAV Basic credentials exceed header size or contain invalid characters."
                        .to_owned(),
            });
        }
        return Ok(Some(candidate));
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::PathBuf;
    use std::process;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::Arc;

    use crate::runtime::RuntimeMode;
    use crate::settings::{
        SettingsBucket, SettingsScope, SettingsValue, SettingsWriteOptions,
        LOCAL_SETTINGS_FILE_NAME,
    };
    use crate::sync::credentials::DefaultSyncCredentialProvider;
    use crate::sync::webdav_config::WebDavSyncMode;

    use super::*;

    static WEBDAV_API_TEST_SEQ: AtomicU64 = AtomicU64::new(0);

    fn unique_temp_dir(label: &str) -> PathBuf {
        let seq = WEBDAV_API_TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "stratomicon-webdav-api-{label}-{}-{seq}",
            process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    #[test]
    fn clear_credentials_and_origin_change_suppress_env_credentials_without_leaking() {
        let root = unique_temp_dir("env-suppression");
        let vault_dir = root.join("vault");
        let app_dir = root.join("app");
        fs::create_dir_all(&vault_dir).expect("create vault dir");
        fs::create_dir_all(&app_dir).expect("create app dir");

        let mut core = CoreApi::new(RuntimeMode::LocalVault);
        core.set_sync_credential_provider(Arc::new(
            DefaultSyncCredentialProvider::with_env_override_for_test(WebDavAuth::Bearer {
                token: SecretString::new("env-leaked-secret").expect("valid secret"),
            }),
        ));
        let _ = core
            .configure_settings_path(&app_dir.join(LOCAL_SETTINGS_FILE_NAME))
            .expect("configure settings path");
        let _ = core
            .open_vault(vault_dir.to_str().expect("utf8 vault path"), false)
            .expect("open vault");

        // Initial setup inherits env fallback credentials.
        let initial = core
            .configure_webdav_sync(&ConfigureWebDavSyncRequest {
                allow_insecure_local_http: false,
                base_path: String::new(),
                bearer_token: None,
                clear_credentials: false,
                enabled: true,
                password: None,
                sync_interval_seconds: 300,
                sync_mode: WebDavSyncMode::Manual,
                url: "https://origin-a.example/dav".to_owned(),
                username: String::new(),
            })
            .expect("configure initial origin");
        assert!(initial.has_credentials);

        // 1. Explicit clear_credentials: true must suppress env fallback.
        let cleared = core
            .configure_webdav_sync(&ConfigureWebDavSyncRequest {
                allow_insecure_local_http: false,
                base_path: String::new(),
                bearer_token: None,
                clear_credentials: true,
                enabled: true,
                password: None,
                sync_interval_seconds: 300,
                sync_mode: WebDavSyncMode::Manual,
                url: "https://origin-a.example/dav".to_owned(),
                username: String::new(),
            })
            .expect("clear credentials");
        assert!(!cleared.has_credentials);
        let remote_after_clear = core
            .build_configured_webdav_remote()
            .expect("build remote after clear");
        let empty_tokens: &[String] = &[];
        assert_eq!(remote_after_clear.redaction_tokens(), empty_tokens);

        // 2. Storing explicit credentials lifts suppression, then switching origin via
        //    configure_webdav_sync must suppress env fallback on the new origin.
        let restored = core
            .configure_webdav_sync(&ConfigureWebDavSyncRequest {
                allow_insecure_local_http: false,
                base_path: String::new(),
                bearer_token: Some("explicit-origin-a-token".to_owned()),
                clear_credentials: false,
                enabled: true,
                password: None,
                sync_interval_seconds: 300,
                sync_mode: WebDavSyncMode::Manual,
                url: "https://origin-a.example/dav".to_owned(),
                username: String::new(),
            })
            .expect("store explicit credentials");
        assert!(restored.has_credentials);

        let switched = core
            .configure_webdav_sync(&ConfigureWebDavSyncRequest {
                allow_insecure_local_http: false,
                base_path: String::new(),
                bearer_token: None,
                clear_credentials: false,
                enabled: true,
                password: None,
                sync_interval_seconds: 300,
                sync_mode: WebDavSyncMode::Manual,
                url: "https://origin-b.example/dav".to_owned(),
                username: String::new(),
            })
            .expect("switch origin");
        assert!(!switched.has_credentials);
        let remote_after_switch = core
            .build_configured_webdav_remote()
            .expect("build remote after switch");
        assert_eq!(remote_after_switch.redaction_tokens(), empty_tokens);

        // 3. Re-store explicit token on origin-b, then switch origin via generic config option
        //    (exercising clear_webdav_credentials_if_origin_changed) -> env secret must not leak.
        let _ = core
            .configure_webdav_sync(&ConfigureWebDavSyncRequest {
                allow_insecure_local_http: false,
                base_path: String::new(),
                bearer_token: Some("explicit-origin-b-token".to_owned()),
                clear_credentials: false,
                enabled: true,
                password: None,
                sync_interval_seconds: 300,
                sync_mode: WebDavSyncMode::Manual,
                url: "https://origin-b.example/dav".to_owned(),
                username: String::new(),
            })
            .expect("store explicit token on origin-b");
        let sync_scope = SettingsScope::global("sync").expect("sync scope");
        let _ = core
            .settings_set(
                &sync_scope,
                "webdav_url",
                SettingsValue::String("https://origin-c.example/dav".to_owned()),
                SettingsWriteOptions::new(SettingsBucket::VaultLocal),
            )
            .expect("redirect webdav_url via settings_set");
        assert!(
            !core
                .get_webdav_sync_config()
                .expect("config snapshot")
                .has_credentials,
            "origin change via settings_set must suppress env credentials"
        );
        let remote_after_config_change = core
            .build_configured_webdav_remote()
            .expect("build remote after settings_set");
        assert_eq!(remote_after_config_change.redaction_tokens(), empty_tokens);

        let _ = fs::remove_dir_all(&root);
    }
}
