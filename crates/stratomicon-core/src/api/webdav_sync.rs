// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Thin [`CoreApi`] facade for vault-local `WebDAV` synchronization configuration, secure
//! credential separation, non-mutating connection probes, enriched sync status reporting, and
//! sanitized sync lifecycle event emission.
//!
//! Strictly imports only leaf `crate::sync::{conflict, credentials, error, webdav_config,
//! webdav_remote}` modules (never `sync::engine`, `sync::orchestrator`, or `sync::mod`) to keep
//! `stratomicon-core`'s internal module DAG strictly acyclic.

use std::cell::RefCell;
use std::fmt::{Debug, Formatter, Result as FmtResult};
use std::fs;
use std::io::ErrorKind;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Instant;

use stratomicon_library::NomUtcTimestamp;

use crate::api::CoreApi;
use crate::error::CoreError;
use crate::events::{CoreEvent, MutationSource};
use crate::fs_util::{ensure_dir_not_symlinked, is_symlink_or_reparse_point};
use crate::logging::LogLevel;
use crate::services::EventLogSink;
use crate::settings::{SettingsScope, WEBDAV_SYNC_CONFIG_KEYS};
use crate::sync::credentials::{
    CredentialStorageStatus, DeferredCredentialClear, SecretString, SyncCredentialProvider,
    WebDavAuth,
};
use crate::sync::error::SyncError;
use crate::sync::webdav_config::{
    normalize_webdav_base_path, sanitize_webdav_error_text_with_secrets, validate_sync_interval,
    validate_webdav_url, validate_webdav_username, webdav_urls_share_origin,
    ConfigureWebDavSyncRequest, TestWebDavConnectionRequest, WebDavConfig,
    WebDavConnectionTestResult, WebDavSyncConfigSnapshot,
};
use crate::sync::webdav_remote::{WebDavRemote, WebDavRetryDiagnostic};

thread_local! {
    /// Active thread-local collector capturing deferred OS keyring origin-change clears inside
    /// [`CoreApi::capture_deferred_credential_clears`] so transport bridges execute OS keyring
    /// deletes off `Mutex<CoreApi>` while synchronous RAM/env clearing still happens under lock.
    static DEFERRED_ORIGIN_CLEARS: RefCell<Option<Vec<DeferredCredentialClear>>> =
        const { RefCell::new(None) };
}

/// Batch of off-lock OS keyring delete operations captured during a settings mutation on
/// [`CoreApi`], executed after releasing the global core mutex.
#[derive(Default)]
pub struct DeferredCredentialClearBatch {
    clears: Vec<DeferredCredentialClear>,
}

impl DeferredCredentialClearBatch {
    /// Executes all captured OS keyring deletes off the [`CoreApi`] mutex, returning any
    /// sanitized `(error_code, public_message)` failure diagnostics for optional warning logs.
    #[must_use]
    pub fn execute_off_lock(self) -> Vec<(&'static str, &'static str)> {
        let mut failures = Vec::new();
        for deferred in self.clears {
            if let Err(sync_error) = deferred.execute_off_lock() {
                let core_error = sync_error.into_core_error();
                failures.push((core_error.code(), core_error.public_message()));
            }
        }
        failures
    }

    /// Returns `true` when no deferred OS keyring clears were captured.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.clears.is_empty()
    }
}

impl Debug for DeferredCredentialClearBatch {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        formatter
            .debug_struct("DeferredCredentialClearBatch")
            .field("count", &self.clears.len())
            .finish()
    }
}

/// RAII scope guard restoring any enclosing [`DEFERRED_ORIGIN_CLEARS`] state on normal exit or panic.
struct DeferredClearCaptureGuard {
    previous: Option<Vec<DeferredCredentialClear>>,
}

impl DeferredClearCaptureGuard {
    fn enter() -> Self {
        let previous = DEFERRED_ORIGIN_CLEARS.with(|cell| cell.borrow_mut().replace(Vec::new()));
        Self { previous }
    }

    fn finish(mut self) -> Vec<DeferredCredentialClear> {
        let previous = self.previous.take();
        DEFERRED_ORIGIN_CLEARS
            .with(|cell| std::mem::replace(&mut *cell.borrow_mut(), previous))
            .unwrap_or_default()
    }
}

impl Drop for DeferredClearCaptureGuard {
    fn drop(&mut self) {
        if let Some(previous) = self.previous.take() {
            DEFERRED_ORIGIN_CLEARS.with(|cell| {
                *cell.borrow_mut() = Some(previous);
            });
        } else {
            DEFERRED_ORIGIN_CLEARS.with(|cell| {
                *cell.borrow_mut() = None;
            });
        }
    }
}

/// Internal snapshot of `WebDAV` status inputs captured under a brief `CoreApi` lock for
/// off-lock credential probing in [`crate::api::sync::PreparedSyncStatusRead`].
pub(crate) struct SyncStatusEnrichmentInputs {
    pub(crate) config: WebDavConfig,
    pub(crate) last_error: Option<String>,
    pub(crate) sync_credentials: Arc<dyn SyncCredentialProvider>,
    pub(crate) sync_in_progress: bool,
    pub(crate) vault_key: String,
}

/// Internal inputs captured under a brief `CoreApi` lock for off-lock sync run credential
/// resolution in [`crate::sync::orchestrator::PreparedSyncRunStart`].
pub(crate) struct SyncRunWebDavInputs {
    pub(crate) config: WebDavConfig,
    pub(crate) config_generation: u64,
    pub(crate) sync_credentials: Arc<dyn SyncCredentialProvider>,
    pub(crate) vault_epoch: u64,
    pub(crate) vault_key: String,
}

/// Prepared off-lock read handle for resolving `WebDAV` credential availability and storage
/// status without holding the global [`CoreApi`] mutex.
pub struct PreparedWebDavConfigRead {
    config: WebDavConfig,
    sync_credentials: Arc<dyn SyncCredentialProvider>,
    vault_key: String,
}

impl PreparedWebDavConfigRead {
    /// Probes `WebDAV` credential availability and backend metadata off the core mutex and
    /// returns the sanitized [`WebDavSyncConfigSnapshot`].
    #[must_use]
    pub fn execute_off_lock(self) -> WebDavSyncConfigSnapshot {
        let configured = !self.config.endpoint_url.trim().is_empty();
        let has_credentials = self
            .sync_credentials
            .has_credentials_with_probe(&self.vault_key, configured)
            .unwrap_or(false);
        let credential_storage = self.sync_credentials.storage_status(&self.vault_key);
        build_webdav_sync_config_snapshot(self.config, has_credentials, credential_storage)
    }
}

impl Debug for PreparedWebDavConfigRead {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        formatter
            .debug_struct("PreparedWebDavConfigRead")
            .field("configured", &!self.config.endpoint_url.trim().is_empty())
            .field("vault_key", &self.vault_key)
            .finish_non_exhaustive()
    }
}

/// Prepared off-lock `WebDAV` connection test handle carrying validated endpoint settings and
/// credential provider access so OS keyring resolution executes outside the [`CoreApi`] mutex.
pub struct PreparedWebDavConnectionTest {
    can_reuse_saved_credentials: bool,
    effective_config: WebDavConfig,
    explicit_auth: Option<WebDavAuth>,
    sync_credentials: Arc<dyn SyncCredentialProvider>,
    vault_epoch: u64,
    vault_key: String,
}

impl PreparedWebDavConnectionTest {
    /// Resolves any saved credentials from the OS keyring off-lock and builds a validated
    /// [`WebDavRemote`] client ready for final registration on [`CoreApi`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when resolving saved credentials or constructing [`WebDavRemote`] fails.
    pub fn execute_off_lock(self) -> Result<ResolvedWebDavConnectionTest, CoreError> {
        let (auth, fallback_storage) = match self.explicit_auth {
            Some(candidate) => (candidate, None),
            None if self.can_reuse_saved_credentials => {
                let resolved = self
                    .sync_credentials
                    .resolve(&self.vault_key, self.effective_config.username.as_deref())
                    .map_err(SyncError::into_core_error)?
                    .unwrap_or(WebDavAuth::None);
                let storage = self.sync_credentials.storage_status(&self.vault_key);
                (resolved, Some(storage))
            }
            None => (WebDavAuth::None, None),
        };
        let redaction_tokens = auth.redaction_secret_tokens();
        let remote = WebDavRemote::new(self.effective_config, auth)
            .map_err(|error| SyncError::Remote(error).into_core_error())?;
        Ok(ResolvedWebDavConnectionTest {
            fallback_storage,
            redaction_tokens,
            remote,
            vault_epoch: self.vault_epoch,
        })
    }
}

impl Debug for PreparedWebDavConnectionTest {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        formatter
            .debug_struct("PreparedWebDavConnectionTest")
            .field(
                "can_reuse_saved_credentials",
                &self.can_reuse_saved_credentials,
            )
            .field("has_explicit_auth", &self.explicit_auth.is_some())
            .field("vault_epoch", &self.vault_epoch)
            .finish_non_exhaustive()
    }
}

/// Prepared off-lock `WebDAV` credential update handle holding an exclusive RAII configure lease
/// so slow OS keyring writes/clears execute without holding the global [`CoreApi`] mutex while
/// blocking concurrent syncs, connection probes, or conflicting config updates.
pub struct PreparedWebDavSyncConfigure {
    action: WebDavCredentialAction,
    generation: u64,
    lease: WebDavConfigureLease,
    now: NomUtcTimestamp,
    sync_credentials: Arc<dyn SyncCredentialProvider>,
    validated_config: WebDavConfig,
    vault_epoch: u64,
    vault_key: String,
}

impl PreparedWebDavSyncConfigure {
    /// Executes the pending OS keyring credential mutation and post-update availability probe
    /// off the [`CoreApi`] mutex while transferring the RAII configure lease to the outcome.
    #[must_use]
    pub fn execute_off_lock(self) -> WebDavSyncConfigureOutcome {
        let credential_result = match self.action {
            WebDavCredentialAction::Clear => {
                self.sync_credentials.clear(&self.vault_key).map(|_| ())
            }
            WebDavCredentialAction::None => Ok(()),
            WebDavCredentialAction::Store(auth) => {
                self.sync_credentials.store(&self.vault_key, auth)
            }
        };
        let snapshot = if credential_result.is_ok() {
            let configured = !self.validated_config.endpoint_url.trim().is_empty();
            let has_credentials = self
                .sync_credentials
                .has_credentials_with_probe(&self.vault_key, configured)
                .unwrap_or(false);
            let credential_storage = self.sync_credentials.storage_status(&self.vault_key);
            Some(build_webdav_sync_config_snapshot(
                self.validated_config.clone(),
                has_credentials,
                credential_storage,
            ))
        } else {
            None
        };
        WebDavSyncConfigureOutcome {
            credential_result,
            generation: self.generation,
            lease: self.lease,
            now: self.now,
            snapshot,
            validated_config: self.validated_config,
            vault_epoch: self.vault_epoch,
        }
    }
}

impl Debug for PreparedWebDavSyncConfigure {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        formatter
            .debug_struct("PreparedWebDavSyncConfigure")
            .field("action", &self.action)
            .field("generation", &self.generation)
            .field("vault_epoch", &self.vault_epoch)
            .finish_non_exhaustive()
    }
}

/// Off-lock resolved connection test bundle ready to register redaction tokens and diagnostics on
/// [`CoreApi`] after re-verifying `vault_epoch`.
pub struct ResolvedWebDavConnectionTest {
    fallback_storage: Option<CredentialStorageStatus>,
    redaction_tokens: Vec<SecretString>,
    remote: WebDavRemote,
    vault_epoch: u64,
}

impl Debug for ResolvedWebDavConnectionTest {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        formatter
            .debug_struct("ResolvedWebDavConnectionTest")
            .field("redaction_token_count", &self.redaction_tokens.len())
            .field("remote", &self.remote)
            .field("vault_epoch", &self.vault_epoch)
            .finish_non_exhaustive()
    }
}

/// Off-lock outcome of a `WebDAV` credential mutation ready to persist validated settings under
/// [`CoreApi::finish_configure_webdav_sync`] while holding the RAII configure lease until commit
/// or drop.
pub struct WebDavSyncConfigureOutcome {
    credential_result: Result<(), SyncError>,
    generation: u64,
    lease: WebDavConfigureLease,
    now: NomUtcTimestamp,
    snapshot: Option<WebDavSyncConfigSnapshot>,
    validated_config: WebDavConfig,
    vault_epoch: u64,
}

impl Debug for WebDavSyncConfigureOutcome {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        formatter
            .debug_struct("WebDavSyncConfigureOutcome")
            .field("credential_ok", &self.credential_result.is_ok())
            .field("generation", &self.generation)
            .field("vault_epoch", &self.vault_epoch)
            .finish_non_exhaustive()
    }
}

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

/// RAII lease ensuring an in-flight off-lock `WebDAV` configuration update blocks concurrent
/// configures, sync runs, and connection probes and automatically releases on drop.
struct WebDavConfigureLease {
    active: Arc<AtomicBool>,
}

impl WebDavConfigureLease {
    /// Attempts to acquire the exclusive in-flight `WebDAV` configure lease.
    fn try_acquire(active: &Arc<AtomicBool>) -> Option<Self> {
        active
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .ok()
            .map(|_| Self {
                active: Arc::clone(active),
            })
    }
}

impl Drop for WebDavConfigureLease {
    fn drop(&mut self) {
        self.active.store(false, Ordering::Release);
    }
}

/// Deferred credential mutation executed off-lock during `WebDAV` configuration updates.
enum WebDavCredentialAction {
    Clear,
    None,
    Store(WebDavAuth),
}

impl Debug for WebDavCredentialAction {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        match self {
            Self::Clear => formatter.write_str("Clear"),
            Self::None => formatter.write_str("None"),
            Self::Store(_) => formatter.write_str("Store([REDACTED])"),
        }
    }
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
        let prepared = self.prepare_configure_webdav_sync(request)?;
        let outcome = prepared.execute_off_lock();
        self.finish_configure_webdav_sync(outcome)
    }

    /// Commits a `WebDAV` configuration update whose OS keyring mutation completed off-lock,
    /// re-checking `vault_epoch`, configuration generation, and credential success before
    /// persisting the validated settings to disk and releasing the RAII configure lease.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::StaleVaultEpoch`] when the vault closed, switched, or observed an
    /// intervening origin change mid-update, or the underlying credential/persistence [`CoreError`].
    pub fn finish_configure_webdav_sync(
        &mut self,
        outcome: WebDavSyncConfigureOutcome,
    ) -> Result<WebDavSyncConfigSnapshot, CoreError> {
        let WebDavSyncConfigureOutcome {
            credential_result,
            generation,
            lease: _lease,
            now,
            snapshot,
            validated_config,
            vault_epoch: expected_vault_epoch,
        } = outcome;
        let vault_epoch = self.vault_session.vault_epoch();
        if vault_epoch != expected_vault_epoch || self.webdav_config_generation != generation {
            return Err(CoreError::StaleVaultEpoch);
        }
        if let Err(sync_error) = credential_result {
            return Err(sync_error.into_core_error());
        }
        let Some(snapshot) = snapshot else {
            return Err(CoreError::SyncConfigInvalid {
                detail: "WebDAV configuration outcome snapshot was unavailable.".to_owned(),
            });
        };

        let written_bucket = self
            .settings
            .persist_webdav_sync_config_quiet(&validated_config, now)?;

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

    /// Finalizes an off-lock `WebDAV` connection test preparation after re-verifying `vault_epoch`,
    /// registering secret redaction tokens and logging any OS keyring fallback warning.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::StaleVaultEpoch`] when the open vault changed while resolving credentials.
    pub fn finish_webdav_connection_test_prepare(
        &mut self,
        resolved: ResolvedWebDavConnectionTest,
    ) -> Result<WebDavRemote, CoreError> {
        if self.vault_session.vault_epoch() != resolved.vault_epoch {
            return Err(CoreError::StaleVaultEpoch);
        }
        if let Some(ref storage) = resolved.fallback_storage {
            self.log_credential_fallback_if_active(storage, "connection_test");
        }
        self.register_sync_redaction_tokens(&resolved.redaction_tokens);
        Ok(resolved.remote)
    }

    /// Returns the sanitized vault-local `WebDAV` sync configuration (never exposing secrets).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::VaultNotOpen`] when no vault is open.
    pub fn get_webdav_sync_config(&self) -> Result<WebDavSyncConfigSnapshot, CoreError> {
        self.prepare_get_webdav_sync_config()
            .map(PreparedWebDavConfigRead::execute_off_lock)
    }

    /// Validates `request`, preflights settings writability, acquires an exclusive RAII configure
    /// lease, registers secret redaction tokens, and returns an off-lock credential update handle
    /// without mutating live `WebDAV` settings until [`Self::finish_configure_webdav_sync`] commits.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::VaultNotOpen`], [`CoreError::SyncInProgress`],
    /// [`CoreError::SyncConfigInvalid`], or settings preflight errors.
    pub fn prepare_configure_webdav_sync(
        &mut self,
        request: &ConfigureWebDavSyncRequest,
    ) -> Result<PreparedWebDavSyncConfigure, CoreError> {
        let vault_key = self.active_vault_credential_key()?;
        if self.sync_in_progress || self.is_webdav_configure_in_progress() {
            return Err(CoreError::SyncInProgress);
        }
        let vault_epoch = self.vault_session.vault_epoch();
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

        // Verify the target settings.json path is writable without mutating live settings before
        // off-lock credential clearing/storing succeeds.
        self.preflight_webdav_settings_writable()?;

        let lease = WebDavConfigureLease::try_acquire(&self.webdav_config_in_progress)
            .ok_or(CoreError::SyncInProgress)?;
        self.webdav_config_generation = self.webdav_config_generation.wrapping_add(1);
        let generation = self.webdav_config_generation;

        if let Some(ref auth) = new_auth {
            self.register_sync_redaction_tokens(&auth.redaction_secret_tokens());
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

        let now = self.now_utc();
        let action = if should_clear_credentials {
            WebDavCredentialAction::Clear
        } else if let Some(auth) = new_auth {
            WebDavCredentialAction::Store(auth)
        } else {
            WebDavCredentialAction::None
        };

        Ok(PreparedWebDavSyncConfigure {
            action,
            generation,
            lease,
            now,
            sync_credentials: Arc::clone(&self.sync_credentials),
            validated_config,
            vault_epoch,
            vault_key,
        })
    }

    /// Captures vault-local `WebDAV` settings and a cloned credential provider handle so
    /// transport bridges can probe OS keyring availability completely off the core mutex.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::VaultNotOpen`] when no vault is open.
    pub fn prepare_get_webdav_sync_config(&self) -> Result<PreparedWebDavConfigRead, CoreError> {
        let vault_key = self.active_vault_credential_key()?;
        let config = self.settings.webdav_sync_config();
        Ok(PreparedWebDavConfigRead {
            config,
            sync_credentials: Arc::clone(&self.sync_credentials),
            vault_key,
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
        let prepared = self.prepare_webdav_connection_test_off_lock(request)?;
        let resolved = prepared.execute_off_lock()?;
        self.finish_webdav_connection_test_prepare(resolved)
    }

    /// Captures validated `WebDAV` connection probe settings and credential provider access so
    /// OS keyring resolution and [`WebDavRemote`] construction execute off the core mutex.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::VaultNotOpen`], [`CoreError::SyncNotConfigured`], or
    /// [`CoreError::SyncConfigInvalid`] before touching the OS keyring or network.
    pub fn prepare_webdav_connection_test_off_lock(
        &self,
        request: &TestWebDavConnectionRequest,
    ) -> Result<PreparedWebDavConnectionTest, CoreError> {
        let vault_key = self.active_vault_credential_key()?;
        if self.is_webdav_configure_in_progress() {
            return Err(CoreError::SyncInProgress);
        }
        let vault_epoch = self.vault_session.vault_epoch();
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

        let effective_config = WebDavConfig {
            allow_insecure_local_http: effective_allow_insecure,
            base_path: effective_base_path,
            endpoint_url: effective_url,
            username: effective_username,
            ..saved
        };
        Ok(PreparedWebDavConnectionTest {
            can_reuse_saved_credentials,
            effective_config,
            explicit_auth,
            sync_credentials: Arc::clone(&self.sync_credentials),
            vault_epoch,
            vault_key,
        })
    }

    /// Executes `operation` while capturing any origin-change OS keyring delete operations into a
    /// `DeferredCredentialClearBatch` so callers holding `Mutex<CoreApi>` can execute OS keyring
    /// IPC completely off-lock while RAM/env suppression takes effect immediately under lock.
    pub fn capture_deferred_credential_clears<T>(
        operation: impl FnOnce() -> T,
    ) -> (T, DeferredCredentialClearBatch) {
        let guard = DeferredClearCaptureGuard::enter();
        let outcome = operation();
        let clears = guard.finish();
        (outcome, DeferredCredentialClearBatch { clears })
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
            result.populate_log_fields(fields);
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
        if self.sync_in_progress || self.is_webdav_configure_in_progress() {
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
        let inputs = self.capture_sync_run_webdav_inputs()?;
        let auth = inputs
            .sync_credentials
            .resolve(&inputs.vault_key, inputs.config.username.as_deref())
            .map_err(SyncError::into_core_error)?
            .unwrap_or(WebDavAuth::None);
        let storage = inputs.sync_credentials.storage_status(&inputs.vault_key);
        let redaction_tokens = auth.redaction_secret_tokens();
        let remote = WebDavRemote::new(inputs.config, auth)
            .map_err(|error| SyncError::Remote(error).into_core_error())?;
        self.finish_sync_run_webdav_prepare(
            inputs.vault_epoch,
            inputs.config_generation,
            &storage,
            &redaction_tokens,
        )?;
        Ok(remote)
    }

    /// Captures validated `WebDAV` configuration and credential provider state under a brief
    /// [`CoreApi`] lock so OS keyring resolution can execute off-lock.
    pub(crate) fn capture_sync_run_webdav_inputs(&self) -> Result<SyncRunWebDavInputs, CoreError> {
        let vault_key = self.active_vault_credential_key()?;
        if self.sync_in_progress || self.is_webdav_configure_in_progress() {
            return Err(CoreError::SyncInProgress);
        }
        let config = self.settings.webdav_sync_config();
        if !config.enabled || config.endpoint_url.trim().is_empty() {
            return Err(CoreError::SyncNotConfigured);
        }
        Ok(SyncRunWebDavInputs {
            config,
            config_generation: self.webdav_config_generation,
            sync_credentials: Arc::clone(&self.sync_credentials),
            vault_epoch: self.vault_session.vault_epoch(),
            vault_key,
        })
    }

    /// Re-verifies `vault_epoch` and `webdav_config_generation`, logs keyring fallback diagnostics,
    /// and registers redaction tokens after off-lock credential resolution completes.
    pub(crate) fn finish_sync_run_webdav_prepare(
        &mut self,
        expected_vault_epoch: u64,
        expected_config_generation: u64,
        storage: &CredentialStorageStatus,
        redaction_tokens: &[SecretString],
    ) -> Result<(), CoreError> {
        if self.vault_session.vault_epoch() != expected_vault_epoch {
            return Err(CoreError::StaleVaultEpoch);
        }
        if self.webdav_config_generation != expected_config_generation {
            return Err(CoreError::SyncConfigInvalid {
                detail: "WebDAV configuration changed while resolving credentials; retry sync."
                    .to_owned(),
            });
        }
        self.log_credential_fallback_if_active(storage, "sync_run");
        self.register_sync_redaction_tokens(redaction_tokens);
        Ok(())
    }

    /// Captures non-secret sync status fields and credential provider handle under a brief lock
    /// so OS keyring availability probing can execute off-lock.
    pub(crate) fn capture_sync_status_enrichment_inputs(
        &self,
    ) -> Result<SyncStatusEnrichmentInputs, CoreError> {
        let vault_key = self.active_vault_credential_key()?;
        Ok(SyncStatusEnrichmentInputs {
            config: self.settings.webdav_sync_config(),
            last_error: self.sync_last_error.clone(),
            sync_credentials: Arc::clone(&self.sync_credentials),
            sync_in_progress: self.sync_in_progress,
            vault_key,
        })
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
    ///
    /// When invoked inside [`Self::capture_deferred_credential_clears`], RAM/env suppression
    /// executes immediately under lock while blocking OS keyring deletes are queued for off-lock
    /// execution.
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
        if !origin_changed {
            return;
        }

        self.webdav_config_generation = self.webdav_config_generation.wrapping_add(1);
        let mut keys_to_clear = vec![previous_key];
        if let Ok(next_key) = self.active_vault_credential_key() {
            if keys_to_clear.first().map(String::as_str) != Some(next_key.as_str()) {
                keys_to_clear.push(next_key);
            }
        }

        let capturing_deferred = DEFERRED_ORIGIN_CLEARS.with(|cell| cell.borrow().is_some());
        let mut purged_any = false;
        for vault_key in keys_to_clear {
            if capturing_deferred {
                match self.sync_credentials.prepare_clear_off_lock(&vault_key) {
                    Ok((cleared_sync, deferred)) => {
                        purged_any |= cleared_sync;
                        if let Some(op) = deferred {
                            DEFERRED_ORIGIN_CLEARS.with(|cell| {
                                if let Some(list) = cell.borrow_mut().as_mut() {
                                    list.push(op);
                                }
                            });
                        }
                    }
                    Err(sync_error) => {
                        let core_error = sync_error.into_core_error();
                        self.record_sync_log_lazy(
                            LogLevel::Warn,
                            "sync.credentials.cleanup_failed",
                            Some(core_error.public_message()),
                            |fields| {
                                fields
                                    .insert("error_code".to_owned(), core_error.code().to_owned());
                                fields.insert("reason".to_owned(), "origin_changed".to_owned());
                            },
                        );
                    }
                }
            } else {
                match self.sync_credentials.clear(&vault_key) {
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
                                fields
                                    .insert("error_code".to_owned(), core_error.code().to_owned());
                                fields.insert("reason".to_owned(), "origin_changed".to_owned());
                            },
                        );
                    }
                }
            }
        }
        if purged_any {
            self.record_sync_log_lazy(LogLevel::Info, "sync.credentials.purged", None, |fields| {
                fields.insert("reason".to_owned(), "origin_changed".to_owned());
            });
        }
    }

    /// Returns `true` when an off-lock `WebDAV` configuration update holds the active lease.
    #[must_use]
    fn is_webdav_configure_in_progress(&self) -> bool {
        self.webdav_config_in_progress.load(Ordering::Acquire)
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

    /// Read-only preflight verifying the target `settings.json` file and parent directory are not
    /// blocked by a symlink, reparse point, or directory before mutating runtime credentials.
    fn preflight_webdav_settings_writable(&self) -> Result<(), CoreError> {
        let target_path = match self.settings.vault_local_id() {
            Some(vault_id) => self.settings.resolve_vault_local_settings_path(vault_id),
            None => self.settings.device_path().map(Path::to_path_buf),
        };
        let Some(path) = target_path else {
            return Ok(());
        };
        if let Some(parent) = path.parent().filter(|dir| !dir.as_os_str().is_empty()) {
            ensure_dir_not_symlinked(
                parent,
                "Settings parent directory must not be a symbolic link.",
            )?;
        }
        match fs::symlink_metadata(&path) {
            Ok(metadata) => {
                if is_symlink_or_reparse_point(&metadata) || !metadata.file_type().is_file() {
                    return Err(CoreError::InvalidVaultPathSegment);
                }
                Ok(())
            }
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
            Err(error) => Err(CoreError::Io(error)),
        }
    }

    /// Finalizes a failed sync run, persists the sanitized last error, logs it, and emits
    /// [`CoreEvent::SyncFailed`].
    pub(crate) fn finish_sync_run_failure(
        &mut self,
        error: &CoreError,
        extra_secrets: &[SecretString],
    ) {
        let run_id = self.active_sync_run_id.take();
        let duration_ms = self
            .active_sync_started_at
            .take()
            .map(|started| u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX));
        let trigger = self.active_sync_trigger.take();
        self.sync_in_progress = false;
        let sanitized_message =
            sanitize_webdav_error_text_with_secrets(&error.to_string(), extra_secrets);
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
                retry.populate_log_fields(fields);
            });
        }
    }

    /// Returns `true` when `run_id` identifies the currently active synchronization run.
    #[must_use]
    pub(crate) const fn is_active_sync_run(&self, run_id: u64) -> bool {
        self.sync_in_progress && matches!(self.active_sync_run_id, Some(active) if active == run_id)
    }

    /// Registers wipe-on-drop credential tokens in [`crate::logging::LogStore`] so they are
    /// redacted across all diagnostic logs.
    pub(crate) fn register_sync_redaction_tokens(&mut self, tokens: &[SecretString]) {
        let store = self.logging.store_mut();
        for token in tokens {
            store.register_secret(token.expose_str());
        }
    }
}

/// Projects a validated [`WebDavConfig`] and off-lock credential probe into a sanitized snapshot.
fn build_webdav_sync_config_snapshot(
    config: WebDavConfig,
    has_credentials: bool,
    credential_storage: CredentialStorageStatus,
) -> WebDavSyncConfigSnapshot {
    let configured = !config.endpoint_url.trim().is_empty();
    WebDavSyncConfigSnapshot {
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
        assert_eq!(remote_after_clear.redaction_tokens().len(), 0);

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
        assert_eq!(remote_after_switch.redaction_tokens().len(), 0);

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
        assert_eq!(remote_after_config_change.redaction_tokens().len(), 0);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn off_lock_webdav_prepare_finish_rejects_stale_vault_epoch_and_redacts_debug() {
        let root = unique_temp_dir("off-lock-stale-epoch");
        let vault_a = root.join("vault-a");
        let vault_b = root.join("vault-b");
        let app_dir = root.join("app");
        fs::create_dir_all(&vault_a).expect("create vault-a");
        fs::create_dir_all(&vault_b).expect("create vault-b");
        fs::create_dir_all(&app_dir).expect("create app");

        let mut core = CoreApi::new(RuntimeMode::LocalVault);
        let _ = core
            .configure_settings_path(&app_dir.join(LOCAL_SETTINGS_FILE_NAME))
            .expect("configure settings");
        let _ = core
            .open_vault(vault_a.to_str().expect("utf8 vault-a"), false)
            .expect("open vault-a");

        let secret = "SuperSecretOffLockToken!42";
        let prepared_test = core
            .prepare_webdav_connection_test_off_lock(&TestWebDavConnectionRequest {
                allow_insecure_local_http: Some(false),
                base_path: Some("vault".to_owned()),
                bearer_token: Some(secret.to_owned()),
                password: None,
                url: Some("https://cloud.example/dav".to_owned()),
                username: None,
            })
            .expect("prepare connection test");
        assert!(
            !format!("{prepared_test:?}").contains(secret),
            "PreparedWebDavConnectionTest Debug must redact credentials"
        );
        let resolved_test = prepared_test
            .execute_off_lock()
            .expect("resolve connection test off-lock");
        assert!(
            !format!("{resolved_test:?}").contains(secret),
            "ResolvedWebDavConnectionTest Debug must redact credentials"
        );

        let prepared_cfg = core
            .prepare_configure_webdav_sync(&ConfigureWebDavSyncRequest {
                allow_insecure_local_http: false,
                base_path: "vault".to_owned(),
                bearer_token: Some(secret.to_owned()),
                clear_credentials: false,
                enabled: true,
                password: None,
                sync_interval_seconds: 300,
                sync_mode: WebDavSyncMode::Manual,
                url: "https://cloud.example/dav".to_owned(),
                username: String::new(),
            })
            .expect("prepare configure");
        assert!(
            !format!("{prepared_cfg:?}").contains(secret),
            "PreparedWebDavSyncConfigure Debug must redact credentials"
        );
        let cfg_outcome = prepared_cfg.execute_off_lock();
        assert!(!format!("{cfg_outcome:?}").contains(secret));

        // Switch vaults before commit -> both finish calls must fail closed with StaleVaultEpoch.
        let _ = core
            .open_vault(vault_b.to_str().expect("utf8 vault-b"), false)
            .expect("switch to vault-b");
        assert!(matches!(
            core.finish_configure_webdav_sync(cfg_outcome),
            Err(CoreError::StaleVaultEpoch)
        ));
        assert!(matches!(
            core.finish_webdav_connection_test_prepare(resolved_test),
            Err(CoreError::StaleVaultEpoch)
        ));
        assert!(
            !core
                .get_webdav_sync_config()
                .expect("vault-b config")
                .configured,
            "stale finish must not leak config into vault-b"
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn in_flight_webdav_configure_rejects_concurrent_ops_and_releases_lease_on_drop() {
        let root = unique_temp_dir("off-lock-configure-lease");
        let vault_dir = root.join("vault");
        let app_dir = root.join("app");
        fs::create_dir_all(&vault_dir).expect("create vault");
        fs::create_dir_all(&app_dir).expect("create app");

        let mut core = CoreApi::new(RuntimeMode::LocalVault);
        let _ = core
            .configure_settings_path(&app_dir.join(LOCAL_SETTINGS_FILE_NAME))
            .expect("configure settings");
        let _ = core
            .open_vault(vault_dir.to_str().expect("utf8 vault"), false)
            .expect("open vault");

        let _ = core
            .configure_webdav_sync(&ConfigureWebDavSyncRequest {
                allow_insecure_local_http: false,
                base_path: "origin-a".to_owned(),
                bearer_token: Some("origin-a-secret".to_owned()),
                clear_credentials: false,
                enabled: true,
                password: None,
                sync_interval_seconds: 300,
                sync_mode: WebDavSyncMode::Manual,
                url: "https://origin-a.example/dav".to_owned(),
                username: String::new(),
            })
            .expect("initial configure");

        let switch_request = ConfigureWebDavSyncRequest {
            allow_insecure_local_http: false,
            base_path: "origin-b".to_owned(),
            bearer_token: None,
            clear_credentials: false,
            enabled: true,
            password: None,
            sync_interval_seconds: 120,
            sync_mode: WebDavSyncMode::Interval,
            url: "https://origin-b.example/dav".to_owned(),
            username: String::new(),
        };
        let test_request = TestWebDavConnectionRequest {
            allow_insecure_local_http: None,
            base_path: None,
            bearer_token: None,
            password: None,
            url: None,
            username: None,
        };

        // Hold prepared handle without executing off-lock -> live settings stay on origin-a,
        // and concurrent configure / connection test / sync run all reject with SyncInProgress.
        let prepared = core
            .prepare_configure_webdav_sync(&switch_request)
            .expect("prepare origin switch");
        assert_eq!(
            core.get_webdav_sync_config()
                .expect("live config during prepare")
                .url,
            "https://origin-a.example/dav",
            "prepare must not mutate live endpoint_url before off-lock credential work completes"
        );
        assert!(matches!(
            core.prepare_webdav_connection_test_off_lock(&test_request),
            Err(CoreError::SyncInProgress)
        ));
        assert!(matches!(
            core.prepare_configure_webdav_sync(&switch_request),
            Err(CoreError::SyncInProgress)
        ));
        assert!(matches!(
            core.prepare_sync_run("manual"),
            Err(CoreError::SyncInProgress)
        ));

        // Dropping PreparedWebDavSyncConfigure releases the RAII lease automatically.
        drop(prepared);
        assert!(
            core.prepare_webdav_connection_test_off_lock(&test_request)
                .is_ok(),
            "dropping PreparedWebDavSyncConfigure must release the configure lease"
        );

        // Execute off-lock and hold WebDavSyncConfigureOutcome -> still blocks concurrent ops,
        // and dropping outcome without calling finish releases the lease cleanly.
        let prepared_again = core
            .prepare_configure_webdav_sync(&switch_request)
            .expect("prepare second origin switch");
        let outcome = prepared_again.execute_off_lock();
        assert!(matches!(
            core.prepare_webdav_connection_test_off_lock(&test_request),
            Err(CoreError::SyncInProgress)
        ));
        assert!(matches!(
            core.prepare_sync_run("manual"),
            Err(CoreError::SyncInProgress)
        ));
        drop(outcome);
        assert!(
            core.prepare_webdav_connection_test_off_lock(&test_request)
                .is_ok(),
            "dropping WebDavSyncConfigureOutcome must release the configure lease"
        );
        assert_eq!(
            core.get_webdav_sync_config()
                .expect("config after abandoned configure")
                .url,
            "https://origin-a.example/dav"
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn failed_credential_write_and_stale_vault_epoch_leave_prior_settings_untouched() {
        struct AlwaysFailWriteProvider;

        impl SyncCredentialProvider for AlwaysFailWriteProvider {
            fn clear(&self, _vault_key: &str) -> Result<bool, SyncError> {
                Err(SyncError::Io(std::io::Error::other(
                    "simulated keyring clear failure",
                )))
            }

            fn has_credentials(&self, _vault_key: &str) -> Result<bool, SyncError> {
                Ok(true)
            }

            fn resolve(
                &self,
                _vault_key: &str,
                _configured_username: Option<&str>,
            ) -> Result<Option<WebDavAuth>, SyncError> {
                Ok(None)
            }

            fn store(&self, _vault_key: &str, _auth: WebDavAuth) -> Result<(), SyncError> {
                Err(SyncError::Io(std::io::Error::other(
                    "simulated keyring store failure",
                )))
            }
        }

        let root = unique_temp_dir("off-lock-settings-intact");
        let vault_a = root.join("vault-a");
        let vault_b = root.join("vault-b");
        let app_dir = root.join("app");
        fs::create_dir_all(&vault_a).expect("create vault-a");
        fs::create_dir_all(&vault_b).expect("create vault-b");
        fs::create_dir_all(&app_dir).expect("create app");
        let settings_path = app_dir.join(LOCAL_SETTINGS_FILE_NAME);

        let mut core = CoreApi::new(RuntimeMode::LocalVault);
        let _ = core
            .configure_settings_path(&settings_path)
            .expect("configure settings");
        let _ = core
            .open_vault(vault_a.to_str().expect("utf8 vault-a"), false)
            .expect("open vault-a");

        let _ = core
            .configure_webdav_sync(&ConfigureWebDavSyncRequest {
                allow_insecure_local_http: false,
                base_path: "keep-a".to_owned(),
                bearer_token: Some("initial-token".to_owned()),
                clear_credentials: false,
                enabled: true,
                password: None,
                sync_interval_seconds: 300,
                sync_mode: WebDavSyncMode::Manual,
                url: "https://origin-a.example/dav".to_owned(),
                username: String::new(),
            })
            .expect("configure vault-a initial");

        // 1. Failing credential store leaves live and persisted vault-a settings completely untouched.
        core.set_sync_credential_provider(Arc::new(AlwaysFailWriteProvider));
        let failed = core.configure_webdav_sync(&ConfigureWebDavSyncRequest {
            allow_insecure_local_http: false,
            base_path: "mutated-fail".to_owned(),
            bearer_token: Some("failing-token".to_owned()),
            clear_credentials: false,
            enabled: true,
            password: None,
            sync_interval_seconds: 60,
            sync_mode: WebDavSyncMode::Interval,
            url: "https://origin-fail.example/dav".to_owned(),
            username: String::new(),
        });
        assert!(failed.is_err(), "failed credential store must return error");
        let live_after_fail = core
            .get_webdav_sync_config()
            .expect("live config after fail");
        assert_eq!(live_after_fail.url, "https://origin-a.example/dav");
        assert_eq!(live_after_fail.base_path, "keep-a");
        assert_eq!(live_after_fail.sync_interval_seconds, 300);

        // 2. StaleVaultEpoch during off-lock configure leaves prior vault-a settings untouched.
        core.set_sync_credential_provider(Arc::new(DefaultSyncCredentialProvider::new()));
        let prepared = core
            .prepare_configure_webdav_sync(&ConfigureWebDavSyncRequest {
                allow_insecure_local_http: false,
                base_path: "stale-discard".to_owned(),
                bearer_token: Some("stale-token".to_owned()),
                clear_credentials: false,
                enabled: true,
                password: None,
                sync_interval_seconds: 90,
                sync_mode: WebDavSyncMode::Interval,
                url: "https://origin-stale.example/dav".to_owned(),
                username: String::new(),
            })
            .expect("prepare stale update");
        let outcome = prepared.execute_off_lock();

        let _ = core
            .open_vault(vault_b.to_str().expect("utf8 vault-b"), false)
            .expect("switch to vault-b");
        assert!(matches!(
            core.finish_configure_webdav_sync(outcome),
            Err(CoreError::StaleVaultEpoch)
        ));
        assert!(
            !core
                .get_webdav_sync_config()
                .expect("vault-b config")
                .configured
        );

        // Reopen vault-a and verify prior vault-a settings were never overwritten on disk.
        let _ = core
            .open_vault(vault_a.to_str().expect("utf8 vault-a"), false)
            .expect("reopen vault-a");
        let reopened_a = core
            .get_webdav_sync_config()
            .expect("reopened vault-a config");
        assert_eq!(reopened_a.url, "https://origin-a.example/dav");
        assert_eq!(reopened_a.base_path, "keep-a");
        assert_eq!(reopened_a.sync_interval_seconds, 300);

        let _ = fs::remove_dir_all(&root);
    }
}
