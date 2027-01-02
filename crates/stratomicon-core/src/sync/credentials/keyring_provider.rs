// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Resilient OS-keyring-backed [`SyncCredentialProvider`] with zero-disk emergency session
//! fallback, bounded retry cooldown, and strict non-path account key derivation.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt::{Debug, Formatter, Result as FmtResult};
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant};

use serde_json::{Map, Value};
use stratomicon_library::{sanitize_single_line_label, sha256_hex};

use crate::secret_store::wipe_bytes;
use crate::sync::error::SyncError;
use crate::sync::webdav_config::validate_webdav_username;

use super::{
    apply_configured_username, is_valid_bearer_token, resolve_env_webdav_auth,
    CredentialStorageStatus, DeferredCredentialClear, HostSecretStore, HostSecretStoreError,
    InMemoryCredentialStore, SecretString, SyncCredentialProvider, WebDavAuth,
    MAX_CREDENTIAL_FALLBACK_REASON_BYTES, MAX_HOST_SECRET_RECORD_BYTES,
    OS_KEYRING_RETRY_COOLDOWN_SECS,
};

/// Dedicated [`HostSecretStore`] namespace for vault `WebDAV` synchronization credentials.
pub const WEBDAV_SECRET_NAMESPACE: &str = "webdav";

/// Current compact JSON schema version for encoded `WebDAV` keyring records.
const WEBDAV_RECORD_VERSION: u64 = 1;

/// Per-vault cached outcome observed from the backing OS keyring.
#[derive(Clone)]
enum CachedKeyringEntry {
    Absent,
    Present(WebDavAuth),
}

/// Synchronized cache, fallback diagnostics, and env-suppression state for [`OsKeyringCredentialProvider`].
#[derive(Default)]
struct KeyringProviderState {
    keyring_cache: BTreeMap<String, CachedKeyringEntry>,
    last_unavailable: Option<(Instant, String)>,
    pending_delete_vaults: BTreeSet<String>,
    session_override_vaults: BTreeSet<String>,
    suppressed_env_vaults: BTreeSet<String>,
    vault_fallback_reasons: BTreeMap<String, String>,
    vault_generations: BTreeMap<String, u64>,
    wipe_generation: u64,
}

impl KeyringProviderState {
    /// Increments and returns the per-vault mutation generation for `vault_key`.
    fn bump_vault_generation(&mut self, vault_key: &str) -> u64 {
        let next = self.vault_generation(vault_key).wrapping_add(1);
        self.vault_generations.insert(vault_key.to_owned(), next);
        next
    }

    /// Returns the current per-vault mutation generation (`0` if never mutated).
    fn vault_generation(&self, vault_key: &str) -> u64 {
        self.vault_generations.get(vault_key).copied().unwrap_or(0)
    }
}

/// [`SyncCredentialProvider`] backed by a platform [`HostSecretStore`] with explicit zero-disk
/// RAM session fallback and optional process-environment fallback.
///
/// Secrets are never written to disk outside the OS keyring. When the OS keyring is unavailable,
/// locked, or rejects an entry size bound, operations degrade explicitly to in-memory session
/// storage and report `fallback_active = true` through [`SyncCredentialProvider::storage_status`].
pub struct OsKeyringCredentialProvider {
    #[cfg(test)]
    env_override: Option<WebDavAuth>,
    host_store: Arc<dyn HostSecretStore>,
    retry_cooldown: Duration,
    session_fallback: InMemoryCredentialStore,
    state: Arc<RwLock<KeyringProviderState>>,
}

impl OsKeyringCredentialProvider {
    /// Creates a new OS-keyring-backed provider wrapping `host_store`.
    #[must_use]
    pub fn new(host_store: Arc<dyn HostSecretStore>) -> Self {
        Self {
            #[cfg(test)]
            env_override: None,
            host_store,
            retry_cooldown: Duration::from_secs(OS_KEYRING_RETRY_COOLDOWN_SECS),
            session_fallback: InMemoryCredentialStore::new(),
            state: Arc::new(RwLock::new(KeyringProviderState::default())),
        }
    }

    /// Creates a provider with custom retry cooldown and optional env override for unit tests.
    #[cfg(test)]
    #[must_use]
    pub(crate) fn with_test_options(
        host_store: Arc<dyn HostSecretStore>,
        retry_cooldown: Duration,
        env_override: Option<WebDavAuth>,
    ) -> Self {
        Self {
            env_override,
            host_store,
            retry_cooldown,
            session_fallback: InMemoryCredentialStore::new(),
            state: Arc::new(RwLock::new(KeyringProviderState::default())),
        }
    }

    /// Returns the static identifier of the underlying [`HostSecretStore`] backend.
    #[must_use]
    pub fn backend_name(&self) -> &'static str {
        self.host_store.backend_name()
    }

    /// Reads cached keyring entry or probes the OS keyring off-lock when allowed.
    ///
    /// When a prior `clear()` could not reach a locked OS keyring (`pending_delete_vaults`),
    /// never resurrects the old secret; instead retries `delete_secret` once cooldown elapses.
    fn lookup_keyring_auth(
        &self,
        vault_key: &str,
        allow_probe: bool,
    ) -> Result<Option<WebDavAuth>, SyncError> {
        let (observed_vault_gen, observed_wipe_gen, is_pending_delete, should_probe) = {
            let guard = self.state.read().map_err(|_| lock_unavailable_error())?;
            let vault_gen = guard.vault_generation(vault_key);
            let wipe_gen = guard.wipe_generation;
            if guard.pending_delete_vaults.contains(vault_key) {
                let can_retry = allow_probe
                    && guard.last_unavailable.as_ref().is_none_or(|(at, _)| {
                        self.retry_cooldown.is_zero() || at.elapsed() >= self.retry_cooldown
                    });
                (vault_gen, wipe_gen, true, can_retry)
            } else {
                match guard.keyring_cache.get(vault_key) {
                    Some(CachedKeyringEntry::Present(auth)) => return Ok(Some(auth.clone())),
                    Some(CachedKeyringEntry::Absent) => return Ok(None),
                    None => {
                        if !allow_probe {
                            return Ok(None);
                        }
                        let can_probe = guard.last_unavailable.as_ref().is_none_or(|(at, _)| {
                            self.retry_cooldown.is_zero() || at.elapsed() >= self.retry_cooldown
                        });
                        (vault_gen, wipe_gen, false, can_probe)
                    }
                }
            }
        };

        if !should_probe {
            return Ok(None);
        }

        let account_key = webdav_account_key(vault_key);
        if is_pending_delete {
            match self
                .host_store
                .delete_secret(WEBDAV_SECRET_NAMESPACE, &account_key)
            {
                Ok(_) | Err(HostSecretStoreError::NotFound) => {
                    let mut guard = self.state.write().map_err(|_| lock_unavailable_error())?;
                    if guard.vault_generation(vault_key) == observed_vault_gen {
                        guard.pending_delete_vaults.remove(vault_key);
                        if guard.wipe_generation == observed_wipe_gen {
                            guard
                                .keyring_cache
                                .insert(vault_key.to_owned(), CachedKeyringEntry::Absent);
                        }
                        guard.vault_fallback_reasons.remove(vault_key);
                        guard.last_unavailable = None;
                    }
                }
                Err(HostSecretStoreError::Unavailable { detail }) => {
                    let reason = format_clear_unavailable_reason(&detail);
                    let mut guard = self.state.write().map_err(|_| lock_unavailable_error())?;
                    if guard.vault_generation(vault_key) == observed_vault_gen {
                        guard
                            .vault_fallback_reasons
                            .insert(vault_key.to_owned(), reason.clone());
                        guard.last_unavailable = Some((Instant::now(), reason));
                    }
                }
                Err(HostSecretStoreError::InvalidInput { detail }) => {
                    let reason = format_invalid_input_reason(&detail);
                    let mut guard = self.state.write().map_err(|_| lock_unavailable_error())?;
                    if guard.vault_generation(vault_key) == observed_vault_gen {
                        guard
                            .vault_fallback_reasons
                            .insert(vault_key.to_owned(), reason);
                    }
                }
            }
            return Ok(None);
        }

        match self
            .host_store
            .get_secret(WEBDAV_SECRET_NAMESPACE, &account_key)
        {
            Ok(Some(record)) => match decode_webdav_record(&record) {
                Ok(auth) => {
                    let mut guard = self.state.write().map_err(|_| lock_unavailable_error())?;
                    if guard.pending_delete_vaults.contains(vault_key) {
                        return Ok(None);
                    }
                    if guard.vault_generation(vault_key) != observed_vault_gen {
                        return Ok(match guard.keyring_cache.get(vault_key) {
                            Some(CachedKeyringEntry::Present(current)) => Some(current.clone()),
                            Some(CachedKeyringEntry::Absent) | None => None,
                        });
                    }
                    if guard.wipe_generation == observed_wipe_gen {
                        guard.keyring_cache.insert(
                            vault_key.to_owned(),
                            CachedKeyringEntry::Present(auth.clone()),
                        );
                    }
                    guard.vault_fallback_reasons.remove(vault_key);
                    guard.last_unavailable = None;
                    Ok(Some(auth))
                }
                Err(reason) => {
                    let mut guard = self.state.write().map_err(|_| lock_unavailable_error())?;
                    if guard.vault_generation(vault_key) == observed_vault_gen
                        && !guard.pending_delete_vaults.contains(vault_key)
                    {
                        if guard.wipe_generation == observed_wipe_gen {
                            guard
                                .keyring_cache
                                .insert(vault_key.to_owned(), CachedKeyringEntry::Absent);
                        }
                        guard
                            .vault_fallback_reasons
                            .insert(vault_key.to_owned(), reason);
                    }
                    Ok(None)
                }
            },
            Ok(None) | Err(HostSecretStoreError::NotFound) => {
                let mut guard = self.state.write().map_err(|_| lock_unavailable_error())?;
                if guard.vault_generation(vault_key) == observed_vault_gen
                    && !guard.pending_delete_vaults.contains(vault_key)
                {
                    if guard.wipe_generation == observed_wipe_gen {
                        guard
                            .keyring_cache
                            .insert(vault_key.to_owned(), CachedKeyringEntry::Absent);
                    }
                    guard.vault_fallback_reasons.remove(vault_key);
                    guard.last_unavailable = None;
                }
                Ok(None)
            }
            Err(HostSecretStoreError::Unavailable { detail }) => {
                let reason = format_unavailable_reason(&detail);
                let mut guard = self.state.write().map_err(|_| lock_unavailable_error())?;
                if guard.vault_generation(vault_key) == observed_vault_gen {
                    guard
                        .vault_fallback_reasons
                        .insert(vault_key.to_owned(), reason.clone());
                    guard.last_unavailable = Some((Instant::now(), reason));
                }
                Ok(None)
            }
            Err(HostSecretStoreError::InvalidInput { detail }) => {
                let reason = format_invalid_input_reason(&detail);
                let mut guard = self.state.write().map_err(|_| lock_unavailable_error())?;
                if guard.vault_generation(vault_key) == observed_vault_gen {
                    guard
                        .vault_fallback_reasons
                        .insert(vault_key.to_owned(), reason);
                }
                Ok(None)
            }
        }
    }

    /// Returns `true` when env fallback has been explicitly suppressed for `vault_key`.
    fn is_env_suppressed(&self, vault_key: &str) -> Result<bool, SyncError> {
        let guard = self.state.read().map_err(|_| lock_unavailable_error())?;
        Ok(guard.suppressed_env_vaults.contains(vault_key))
    }

    /// Resolves optional process-environment credentials (or deterministic test override).
    #[cfg(test)]
    fn resolve_env_fallback(&self, configured_username: Option<&str>) -> Option<WebDavAuth> {
        if let Some(override_auth) = &self.env_override {
            return Some(apply_configured_username(
                override_auth.clone(),
                configured_username,
            ));
        }
        resolve_env_webdav_auth(configured_username)
    }

    /// Resolves optional process-environment credentials.
    #[cfg(not(test))]
    fn resolve_env_fallback(&self, configured_username: Option<&str>) -> Option<WebDavAuth> {
        let _ = &self.host_store;
        resolve_env_webdav_auth(configured_username)
    }
}

impl Debug for OsKeyringCredentialProvider {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        let cached_count = self
            .state
            .read()
            .map_or(0, |guard| guard.keyring_cache.len());
        formatter
            .debug_struct("OsKeyringCredentialProvider")
            .field("backend_name", &self.host_store.backend_name())
            .field("cached_vault_count", &cached_count)
            .field("session_fallback", &self.session_fallback)
            .finish_non_exhaustive()
    }
}

impl SyncCredentialProvider for OsKeyringCredentialProvider {
    fn clear(&self, vault_key: &str) -> Result<bool, SyncError> {
        let (cleared_local, deferred) = self.prepare_clear_off_lock(vault_key)?;
        let cleared_keyring = match deferred {
            Some(pending) => pending.execute_off_lock()?,
            None => false,
        };
        Ok(cleared_local || cleared_keyring)
    }

    fn prepare_clear_off_lock(
        &self,
        vault_key: &str,
    ) -> Result<(bool, Option<DeferredCredentialClear>), SyncError> {
        let cleared_session = self.session_fallback.clear(vault_key)?;
        let (newly_suppressed, clear_generation, clear_wipe_gen) = {
            let mut guard = self.state.write().map_err(|_| lock_unavailable_error())?;
            let generation = guard.bump_vault_generation(vault_key);
            let wipe_gen = guard.wipe_generation;
            guard.pending_delete_vaults.insert(vault_key.to_owned());
            guard.session_override_vaults.remove(vault_key);
            guard.keyring_cache.remove(vault_key);
            (
                guard.suppressed_env_vaults.insert(vault_key.to_owned()),
                generation,
                wipe_gen,
            )
        };
        let cleared_env = newly_suppressed && self.resolve_env_fallback(None).is_some();

        let account_key = webdav_account_key(vault_key);
        let host_store = Arc::clone(&self.host_store);
        let state = Arc::clone(&self.state);
        let owned_vault_key = vault_key.to_owned();
        let deferred = DeferredCredentialClear::new(move || {
            execute_keyring_delete(
                host_store.as_ref(),
                state.as_ref(),
                &owned_vault_key,
                &account_key,
                clear_generation,
                clear_wipe_gen,
            )
        });

        Ok((cleared_session || cleared_env, Some(deferred)))
    }

    fn has_credentials(&self, vault_key: &str) -> Result<bool, SyncError> {
        self.has_credentials_with_probe(vault_key, true)
    }

    fn has_credentials_with_probe(
        &self,
        vault_key: &str,
        probe_external: bool,
    ) -> Result<bool, SyncError> {
        if self.session_fallback.has_credentials(vault_key)? {
            return Ok(true);
        }
        if self
            .lookup_keyring_auth(vault_key, probe_external)?
            .is_some()
        {
            return Ok(true);
        }
        if self.is_env_suppressed(vault_key)? {
            return Ok(false);
        }
        Ok(self.resolve_env_fallback(None).is_some())
    }

    fn resolve(
        &self,
        vault_key: &str,
        configured_username: Option<&str>,
    ) -> Result<Option<WebDavAuth>, SyncError> {
        if let Some(session_auth) = self
            .session_fallback
            .resolve(vault_key, configured_username)?
        {
            if session_auth.is_configured() {
                return Ok(Some(session_auth));
            }
        }
        if let Some(keyring_auth) = self.lookup_keyring_auth(vault_key, true)? {
            if keyring_auth.is_configured() {
                return Ok(Some(apply_configured_username(
                    keyring_auth,
                    configured_username,
                )));
            }
        }
        if self.is_env_suppressed(vault_key)? {
            return Ok(None);
        }
        Ok(self.resolve_env_fallback(configured_username))
    }

    fn storage_status(&self, vault_key: &str) -> CredentialStorageStatus {
        let Ok(guard) = self.state.read() else {
            return CredentialStorageStatus::session_fallback(
                "Credential store lock is unavailable. Credentials are kept in memory for this session only.",
            );
        };
        let vault_reason = guard.vault_fallback_reasons.get(vault_key).cloned();
        let global_reason = guard
            .last_unavailable
            .as_ref()
            .map(|(_, reason)| reason.clone());
        let active_reason = vault_reason.or(global_reason);

        if guard.session_override_vaults.contains(vault_key)
            || self
                .session_fallback
                .has_credentials(vault_key)
                .unwrap_or(false)
        {
            return CredentialStorageStatus::session_fallback(
                active_reason.as_deref().unwrap_or(
                    "OS keyring is unavailable or locked. Credentials are kept in memory for this session only.",
                ),
            );
        }

        if matches!(
            guard.keyring_cache.get(vault_key),
            Some(CachedKeyringEntry::Present(_))
        ) {
            return CredentialStorageStatus::os_keyring();
        }

        let env_suppressed = guard.suppressed_env_vaults.contains(vault_key);
        drop(guard);

        if !env_suppressed && self.resolve_env_fallback(None).is_some() {
            return CredentialStorageStatus::environment(
                active_reason.is_some(),
                active_reason.as_deref(),
            );
        }

        if let Some(reason) = active_reason {
            return CredentialStorageStatus::session_fallback(&reason);
        }

        CredentialStorageStatus::os_keyring()
    }

    fn store(&self, vault_key: &str, auth: WebDavAuth) -> Result<(), SyncError> {
        if !auth.is_configured() {
            let _ = self.clear(vault_key)?;
            return Ok(());
        }

        let encoded = encode_webdav_record(&auth)?;
        let account_key = webdav_account_key(vault_key);

        match self
            .host_store
            .set_secret(WEBDAV_SECRET_NAMESPACE, &account_key, &encoded)
        {
            Ok(()) => {
                let _ = self.session_fallback.clear(vault_key)?;
                let mut guard = self.state.write().map_err(|_| lock_unavailable_error())?;
                let _ = guard.bump_vault_generation(vault_key);
                guard.pending_delete_vaults.remove(vault_key);
                guard
                    .keyring_cache
                    .insert(vault_key.to_owned(), CachedKeyringEntry::Present(auth));
                guard.session_override_vaults.remove(vault_key);
                guard.suppressed_env_vaults.remove(vault_key);
                guard.vault_fallback_reasons.remove(vault_key);
                guard.last_unavailable = None;
                Ok(())
            }
            Err(HostSecretStoreError::InvalidInput { detail }) => {
                let reason = format_invalid_input_reason(&detail);
                self.session_fallback.store(vault_key, auth)?;
                let mut guard = self.state.write().map_err(|_| lock_unavailable_error())?;
                let _ = guard.bump_vault_generation(vault_key);
                guard.pending_delete_vaults.remove(vault_key);
                guard.keyring_cache.remove(vault_key);
                guard.session_override_vaults.insert(vault_key.to_owned());
                guard.suppressed_env_vaults.remove(vault_key);
                guard
                    .vault_fallback_reasons
                    .insert(vault_key.to_owned(), reason);
                Ok(())
            }
            Err(HostSecretStoreError::Unavailable { detail }) => {
                let reason = format_unavailable_reason(&detail);
                self.session_fallback.store(vault_key, auth)?;
                let mut guard = self.state.write().map_err(|_| lock_unavailable_error())?;
                let _ = guard.bump_vault_generation(vault_key);
                guard.pending_delete_vaults.remove(vault_key);
                guard.keyring_cache.remove(vault_key);
                guard.session_override_vaults.insert(vault_key.to_owned());
                guard.suppressed_env_vaults.remove(vault_key);
                guard
                    .vault_fallback_reasons
                    .insert(vault_key.to_owned(), reason.clone());
                guard.last_unavailable = Some((Instant::now(), reason));
                Ok(())
            }
            Err(HostSecretStoreError::NotFound) => {
                let reason = format_unavailable_reason("keyring collection was not found");
                self.session_fallback.store(vault_key, auth)?;
                let mut guard = self.state.write().map_err(|_| lock_unavailable_error())?;
                let _ = guard.bump_vault_generation(vault_key);
                guard.pending_delete_vaults.remove(vault_key);
                guard.keyring_cache.remove(vault_key);
                guard.session_override_vaults.insert(vault_key.to_owned());
                guard.suppressed_env_vaults.remove(vault_key);
                guard
                    .vault_fallback_reasons
                    .insert(vault_key.to_owned(), reason.clone());
                guard.last_unavailable = Some((Instant::now(), reason));
                Ok(())
            }
        }
    }

    fn wipe_in_memory_cache(&self) {
        self.session_fallback.clear_all();
        if let Ok(mut guard) = self.state.write() {
            guard.wipe_generation = guard.wipe_generation.wrapping_add(1);
            guard.keyring_cache.clear();
            guard.session_override_vaults.clear();
        }
    }
}

/// Derives an injective, non-path OS keyring account key for `vault_key` under the `v1:webdav:`
/// namespace (`v1:webdav:id:<10-char-base62>` for registered vaults, or
/// `v1:webdav:path:<32-lowercase-hex>` for unregistered vault paths).
#[must_use]
pub fn webdav_account_key(vault_key: &str) -> String {
    if is_registered_vault_id(vault_key) {
        format!("v1:webdav:id:{vault_key}")
    } else {
        let digest = sha256_hex(vault_key.as_bytes());
        let short = digest.get(..32).unwrap_or(digest.as_str());
        format!("v1:webdav:path:{short}")
    }
}

/// Decodes a compact JSON keyring payload into a validated [`WebDavAuth`], zeroing transient
/// secret strings inside the parsed JSON tree before returning.
fn decode_webdav_record(record: &SecretString) -> Result<WebDavAuth, String> {
    let raw = record.expose_str();
    if raw.len() > MAX_HOST_SECRET_RECORD_BYTES {
        return Err(
            "Stored OS keyring credential record exceeds size limit. Re-enter credentials or clear them."
                .to_owned(),
        );
    }
    let mut parsed: Value = serde_json::from_str(raw).map_err(|_| {
        "Stored OS keyring credential record is corrupt. Re-enter credentials or clear them."
            .to_owned()
    })?;
    let Some(object) = parsed.as_object_mut() else {
        return Err(
            "Stored OS keyring credential record has invalid structure. Re-enter credentials or clear them."
                .to_owned(),
        );
    };
    if object.get("v").and_then(Value::as_u64) != Some(WEBDAV_RECORD_VERSION) {
        wipe_json_secret_fields(object);
        return Err(
            "Stored OS keyring credential record uses an unsupported version. Re-enter credentials or clear them."
                .to_owned(),
        );
    }
    let kind = object.get("t").and_then(Value::as_str).map(str::to_owned);
    let outcome = match kind.as_deref() {
        Some("basic") => {
            let username = object
                .get("u")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned();
            if validate_webdav_username(Some(username.as_str())).is_err() {
                Err(
                    "Stored OS keyring username is invalid. Re-enter credentials or clear them."
                        .to_owned(),
                )
            } else if let Some(Value::String(password_raw)) = object.remove("p") {
                SecretString::new(password_raw)
                    .map(|password| WebDavAuth::Basic { password, username })
                    .ok_or_else(|| {
                        "Stored OS keyring password is invalid. Re-enter credentials or clear them."
                            .to_owned()
                    })
            } else {
                Err(
                    "Stored OS keyring password is missing. Re-enter credentials or clear them."
                        .to_owned(),
                )
            }
        }
        Some("bearer") => {
            if let Some(Value::String(token_raw)) = object.remove("k") {
                if is_valid_bearer_token(&token_raw) {
                    SecretString::new(token_raw)
                        .map(|token| WebDavAuth::Bearer { token })
                        .ok_or_else(|| {
                            "Stored OS keyring token is invalid. Re-enter credentials or clear them."
                                .to_owned()
                        })
                } else {
                    let mut raw_bytes = token_raw.into_bytes();
                    wipe_bytes(&mut raw_bytes);
                    Err(
                        "Stored OS keyring token is invalid. Re-enter credentials or clear them."
                            .to_owned(),
                    )
                }
            } else {
                Err(
                    "Stored OS keyring token is missing. Re-enter credentials or clear them."
                        .to_owned(),
                )
            }
        }
        _ => Err(
            "Stored OS keyring credential type is unknown. Re-enter credentials or clear them."
                .to_owned(),
        ),
    };
    wipe_json_secret_fields(object);
    outcome
}

/// Serializes `auth` into a compact bounded JSON record inside [`SecretString`], zeroing
/// intermediate JSON secret buffers before dropping.
fn encode_webdav_record(auth: &WebDavAuth) -> Result<SecretString, SyncError> {
    let mut map = Map::new();
    map.insert("v".to_owned(), Value::from(WEBDAV_RECORD_VERSION));
    match auth {
        WebDavAuth::Basic { password, username } => {
            map.insert("t".to_owned(), Value::String("basic".to_owned()));
            map.insert("u".to_owned(), Value::String(username.clone()));
            map.insert(
                "p".to_owned(),
                Value::String(password.expose_str().to_owned()),
            );
        }
        WebDavAuth::Bearer { token } => {
            map.insert("t".to_owned(), Value::String("bearer".to_owned()));
            map.insert("k".to_owned(), Value::String(token.expose_str().to_owned()));
        }
        WebDavAuth::None => {
            return Err(SyncError::InvalidStoreData {
                detail: "Cannot serialize empty WebDAV authentication credentials.".to_owned(),
            });
        }
    }
    let serialized = serde_json::to_string(&map);
    wipe_json_secret_fields(&mut map);
    let json_text = serialized.map_err(|_| SyncError::InvalidStoreData {
        detail: "Failed to serialize WebDAV credential record.".to_owned(),
    })?;
    SecretString::from_host_record(json_text).ok_or_else(|| SyncError::InvalidStoreData {
        detail: "Serialized WebDAV credential record exceeds maximum host keyring size.".to_owned(),
    })
}

/// Executes an external OS keyring deletion off-lock and reconciles generation-guarded cache state.
fn execute_keyring_delete(
    host_store: &dyn HostSecretStore,
    state: &RwLock<KeyringProviderState>,
    vault_key: &str,
    account_key: &str,
    clear_generation: u64,
    clear_wipe_gen: u64,
) -> Result<bool, SyncError> {
    match host_store.delete_secret(WEBDAV_SECRET_NAMESPACE, account_key) {
        Ok(deleted) => {
            let mut guard = state.write().map_err(|_| lock_unavailable_error())?;
            if guard.vault_generation(vault_key) == clear_generation {
                guard.pending_delete_vaults.remove(vault_key);
                if guard.wipe_generation == clear_wipe_gen {
                    guard
                        .keyring_cache
                        .insert(vault_key.to_owned(), CachedKeyringEntry::Absent);
                }
                guard.vault_fallback_reasons.remove(vault_key);
                guard.last_unavailable = None;
            }
            Ok(deleted)
        }
        Err(HostSecretStoreError::NotFound) => {
            let mut guard = state.write().map_err(|_| lock_unavailable_error())?;
            if guard.vault_generation(vault_key) == clear_generation {
                guard.pending_delete_vaults.remove(vault_key);
                if guard.wipe_generation == clear_wipe_gen {
                    guard
                        .keyring_cache
                        .insert(vault_key.to_owned(), CachedKeyringEntry::Absent);
                }
                guard.vault_fallback_reasons.remove(vault_key);
                guard.last_unavailable = None;
            }
            Ok(false)
        }
        Err(HostSecretStoreError::Unavailable { detail }) => {
            let reason = format_clear_unavailable_reason(&detail);
            let mut guard = state.write().map_err(|_| lock_unavailable_error())?;
            if guard.vault_generation(vault_key) == clear_generation {
                guard.pending_delete_vaults.insert(vault_key.to_owned());
                guard
                    .vault_fallback_reasons
                    .insert(vault_key.to_owned(), reason.clone());
                guard.last_unavailable = Some((Instant::now(), reason));
            }
            Ok(false)
        }
        Err(HostSecretStoreError::InvalidInput { detail }) => {
            let reason = format_invalid_input_reason(&detail);
            let mut guard = state.write().map_err(|_| lock_unavailable_error())?;
            if guard.vault_generation(vault_key) == clear_generation {
                guard.pending_delete_vaults.remove(vault_key);
                guard
                    .vault_fallback_reasons
                    .insert(vault_key.to_owned(), reason);
            }
            Ok(false)
        }
    }
}

/// Overwrites transient secret string values (`"p"` and `"k"`) inside a JSON map before drop.
fn wipe_json_secret_fields(object: &mut Map<String, Value>) {
    for key in ["p", "k"] {
        if let Some(Value::String(secret_value)) = object.remove(key) {
            let mut bytes = secret_value.into_bytes();
            wipe_bytes(&mut bytes);
        }
    }
}

/// Formats a sanitized Sentence-case warning when clearing failed against a locked/unavailable keyring.
fn format_clear_unavailable_reason(detail: &str) -> String {
    let cleaned = sanitize_single_line_label(detail, 120);
    let text = if cleaned.is_empty() {
        "OS keyring is unavailable or locked; stored OS entry could not be deleted. Session credentials were cleared.".to_owned()
    } else {
        format!(
            "OS keyring is unavailable or locked ({cleaned}); stored OS entry could not be deleted. Session credentials were cleared."
        )
    };
    sanitize_single_line_label(&text, MAX_CREDENTIAL_FALLBACK_REASON_BYTES)
}

/// Formats a sanitized Sentence-case warning when the OS keyring rejected payload size or format.
fn format_invalid_input_reason(detail: &str) -> String {
    let cleaned = sanitize_single_line_label(detail, 120);
    let text = if cleaned.is_empty() {
        "Secret exceeds OS keyring storage limits. Credentials are kept in memory for this session only.".to_owned()
    } else {
        format!(
            "Secret exceeds OS keyring storage limits ({cleaned}). Credentials are kept in memory for this session only."
        )
    };
    sanitize_single_line_label(&text, MAX_CREDENTIAL_FALLBACK_REASON_BYTES)
}

/// Formats a sanitized Sentence-case warning when the OS keyring is unavailable or locked.
fn format_unavailable_reason(detail: &str) -> String {
    let cleaned = sanitize_single_line_label(detail, 120);
    let text = if cleaned.is_empty() {
        "OS keyring is unavailable or locked. Credentials are kept in memory for this session only."
            .to_owned()
    } else {
        format!(
            "OS keyring is unavailable or locked ({cleaned}). Credentials are kept in memory for this session only."
        )
    };
    sanitize_single_line_label(&text, MAX_CREDENTIAL_FALLBACK_REASON_BYTES)
}

/// Returns `true` when `vault_key` is a canonical 10-character Base62 vault identifier.
fn is_registered_vault_id(vault_key: &str) -> bool {
    vault_key.len() == 10 && vault_key.bytes().all(|byte| byte.is_ascii_alphanumeric())
}

/// Builds a sanitized lock error when internal provider state is poisoned.
fn lock_unavailable_error() -> SyncError {
    SyncError::InvalidStoreData {
        detail: "Credential store lock is unavailable.".to_owned(),
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::{Barrier, Mutex};
    use std::thread;

    use crate::sync::credentials::CredentialStorageBackend;

    use super::*;

    #[derive(Clone)]
    enum FaultMode {
        InvalidInput(&'static str),
        None,
        Unavailable(&'static str),
    }

    struct FakeHostSecretStore {
        entries: Mutex<BTreeMap<(String, String), SecretString>>,
        fault: Mutex<FaultMode>,
        get_calls: AtomicUsize,
        set_calls: AtomicUsize,
    }

    impl FakeHostSecretStore {
        fn new() -> Self {
            Self {
                entries: Mutex::new(BTreeMap::new()),
                fault: Mutex::new(FaultMode::None),
                get_calls: AtomicUsize::new(0),
                set_calls: AtomicUsize::new(0),
            }
        }

        fn insert_raw(&self, namespace: &str, account_key: &str, raw: &str) {
            let secret = SecretString::from_host_record(raw).expect("valid raw record");
            self.entries
                .lock()
                .expect("lock entries")
                .insert((namespace.to_owned(), account_key.to_owned()), secret);
        }

        fn set_fault(&self, mode: FaultMode) {
            *self.fault.lock().expect("lock fault") = mode;
        }
    }

    impl HostSecretStore for FakeHostSecretStore {
        fn backend_name(&self) -> &'static str {
            "test:fake_keyring"
        }

        fn delete_secret(
            &self,
            namespace: &str,
            account_key: &str,
        ) -> Result<bool, HostSecretStoreError> {
            match self.fault.lock().expect("lock fault").clone() {
                FaultMode::None => Ok(self
                    .entries
                    .lock()
                    .expect("lock entries")
                    .remove(&(namespace.to_owned(), account_key.to_owned()))
                    .is_some()),
                FaultMode::Unavailable(detail) => Err(HostSecretStoreError::Unavailable {
                    detail: detail.to_owned(),
                }),
                FaultMode::InvalidInput(detail) => Err(HostSecretStoreError::InvalidInput {
                    detail: detail.to_owned(),
                }),
            }
        }

        fn get_secret(
            &self,
            namespace: &str,
            account_key: &str,
        ) -> Result<Option<SecretString>, HostSecretStoreError> {
            self.get_calls.fetch_add(1, Ordering::Relaxed);
            match self.fault.lock().expect("lock fault").clone() {
                FaultMode::None => Ok(self
                    .entries
                    .lock()
                    .expect("lock entries")
                    .get(&(namespace.to_owned(), account_key.to_owned()))
                    .cloned()),
                FaultMode::Unavailable(detail) => Err(HostSecretStoreError::Unavailable {
                    detail: detail.to_owned(),
                }),
                FaultMode::InvalidInput(detail) => Err(HostSecretStoreError::InvalidInput {
                    detail: detail.to_owned(),
                }),
            }
        }

        fn set_secret(
            &self,
            namespace: &str,
            account_key: &str,
            secret: &SecretString,
        ) -> Result<(), HostSecretStoreError> {
            self.set_calls.fetch_add(1, Ordering::Relaxed);
            match self.fault.lock().expect("lock fault").clone() {
                FaultMode::None => {
                    self.entries.lock().expect("lock entries").insert(
                        (namespace.to_owned(), account_key.to_owned()),
                        secret.clone(),
                    );
                    Ok(())
                }
                FaultMode::Unavailable(detail) => Err(HostSecretStoreError::Unavailable {
                    detail: detail.to_owned(),
                }),
                FaultMode::InvalidInput(detail) => Err(HostSecretStoreError::InvalidInput {
                    detail: detail.to_owned(),
                }),
            }
        }
    }

    #[test]
    fn webdav_account_key_uses_base62_id_or_hashed_path_never_raw_paths() {
        assert_eq!(webdav_account_key("8pQr2mK4nV"), "v1:webdav:id:8pQr2mK4nV");

        let path_key = webdav_account_key("/home/alice/private-vault");
        assert!(path_key.starts_with("v1:webdav:path:"));
        assert_eq!(path_key.len(), "v1:webdav:path:".len() + 32);
        assert!(
            !path_key.contains("alice") && !path_key.contains("private-vault"),
            "account key must never leak filesystem paths"
        );
    }

    #[test]
    fn os_keyring_provider_round_trips_basic_and_bearer_across_restarts_with_caching() {
        let store = Arc::new(FakeHostSecretStore::new());
        let first_session =
            OsKeyringCredentialProvider::new(Arc::clone(&store) as Arc<dyn HostSecretStore>);

        assert_eq!(
            first_session.storage_status("8pQr2mK4nV"),
            CredentialStorageStatus::os_keyring()
        );
        assert!(!first_session
            .has_credentials_with_probe("8pQr2mK4nV", false)
            .expect("no-probe check"));
        assert_eq!(
            store.get_calls.load(Ordering::Relaxed),
            0,
            "unconfigured vault must skip OS keyring probe"
        );

        first_session
            .store(
                "8pQr2mK4nV",
                WebDavAuth::Basic {
                    password: SecretString::new("VaultSecret!42").expect("secret"),
                    username: "alice".to_owned(),
                },
            )
            .expect("store basic secret");
        first_session
            .store(
                "9xYz1aB2cD",
                WebDavAuth::Bearer {
                    token: SecretString::new("tok_live_999").expect("token"),
                },
            )
            .expect("store bearer secret");
        assert_eq!(store.set_calls.load(Ordering::Relaxed), 2);

        // Simulate app restart with a fresh provider pointing to the same OS keyring store.
        let restarted =
            OsKeyringCredentialProvider::new(Arc::clone(&store) as Arc<dyn HostSecretStore>);
        assert!(restarted.has_credentials("8pQr2mK4nV").expect("has basic"));
        assert_eq!(store.get_calls.load(Ordering::Relaxed), 1);
        // Subsequent polls hit in-memory cache without repeating OS IPC.
        assert!(restarted.has_credentials("8pQr2mK4nV").expect("cached has"));
        assert_eq!(store.get_calls.load(Ordering::Relaxed), 1);

        let resolved_basic = restarted
            .resolve("8pQr2mK4nV", Some("alice-updated"))
            .expect("resolve basic")
            .expect("basic auth present");
        assert_eq!(
            resolved_basic,
            WebDavAuth::Basic {
                password: SecretString::new("VaultSecret!42").expect("secret"),
                username: "alice-updated".to_owned(),
            }
        );
        assert_eq!(
            restarted.storage_status("8pQr2mK4nV"),
            CredentialStorageStatus::os_keyring()
        );

        let resolved_bearer = restarted
            .resolve("9xYz1aB2cD", None)
            .expect("resolve bearer")
            .expect("bearer present");
        assert_eq!(
            resolved_bearer,
            WebDavAuth::Bearer {
                token: SecretString::new("tok_live_999").expect("token"),
            }
        );

        // Wipe clears in-memory cache while preserving persisted OS keyring entries.
        restarted.wipe_in_memory_cache();
        assert!(restarted
            .has_credentials("8pQr2mK4nV")
            .expect("re-read from keyring after wipe"));
        assert_eq!(store.get_calls.load(Ordering::Relaxed), 3);

        // Clear removes entry from OS keyring persistently.
        assert!(restarted.clear("8pQr2mK4nV").expect("clear basic"));
        let third_session =
            OsKeyringCredentialProvider::new(Arc::clone(&store) as Arc<dyn HostSecretStore>);
        assert!(!third_session
            .has_credentials("8pQr2mK4nV")
            .expect("deleted persistently"));
    }

    #[test]
    fn os_keyring_provider_degrades_explicitly_to_session_memory_and_recovers_on_store() {
        let store = Arc::new(FakeHostSecretStore::new());
        store.set_fault(FaultMode::Unavailable("Secret Service daemon not running"));
        let provider = OsKeyringCredentialProvider::with_test_options(
            Arc::clone(&store) as Arc<dyn HostSecretStore>,
            Duration::from_secs(60),
            None,
        );

        // Storing while keyring is unavailable must succeed via zero-disk RAM fallback and flag fallback_active.
        provider
            .store(
                "8pQr2mK4nV",
                WebDavAuth::Basic {
                    password: SecretString::new("EmergencyPass!99").expect("secret"),
                    username: "bob".to_owned(),
                },
            )
            .expect("emergency fallback store");
        assert!(provider.has_credentials("8pQr2mK4nV").expect("in RAM"));
        let degraded = provider.storage_status("8pQr2mK4nV");
        assert_eq!(degraded.backend, CredentialStorageBackend::SessionMemory);
        assert!(degraded.fallback_active);
        assert!(!degraded.persistent);
        assert!(
            degraded
                .fallback_reason
                .as_deref()
                .is_some_and(|reason| reason.contains("Secret Service daemon not running")),
            "fallback reason must explain OS keyring unavailability"
        );
        assert_eq!(
            provider
                .resolve("8pQr2mK4nV", None)
                .expect("resolve fallback"),
            Some(WebDavAuth::Basic {
                password: SecretString::new("EmergencyPass!99").expect("secret"),
                username: "bob".to_owned(),
            })
        );

        // Once OS keyring recovers, storing again migrates to persistent OS keyring and clears fallback.
        store.set_fault(FaultMode::None);
        provider
            .store(
                "8pQr2mK4nV",
                WebDavAuth::Basic {
                    password: SecretString::new("PersistentPass!1").expect("secret"),
                    username: "bob".to_owned(),
                },
            )
            .expect("store recovered");
        let recovered = provider.storage_status("8pQr2mK4nV");
        assert_eq!(recovered, CredentialStorageStatus::os_keyring());

        let fresh =
            OsKeyringCredentialProvider::new(Arc::clone(&store) as Arc<dyn HostSecretStore>);
        assert_eq!(
            fresh
                .resolve("8pQr2mK4nV", None)
                .expect("persisted after recovery"),
            Some(WebDavAuth::Basic {
                password: SecretString::new("PersistentPass!1").expect("secret"),
                username: "bob".to_owned(),
            })
        );
    }

    #[test]
    fn os_keyring_provider_handles_size_limit_rejection_per_vault_and_clear_while_locked() {
        let store = Arc::new(FakeHostSecretStore::new());
        let provider = OsKeyringCredentialProvider::with_test_options(
            Arc::clone(&store) as Arc<dyn HostSecretStore>,
            Duration::ZERO,
            Some(WebDavAuth::Bearer {
                token: SecretString::new("env-token-backup").expect("token"),
            }),
        );

        // Vault A hits Windows 2,560-byte cap -> per-vault session fallback only.
        store.set_fault(FaultMode::InvalidInput(
            "Windows Credential Manager 2560-byte limit",
        ));
        provider
            .store(
                "VaultA0001",
                WebDavAuth::Bearer {
                    token: SecretString::new("oversized-token").expect("token"),
                },
            )
            .expect("size fallback store");
        let status_a = provider.storage_status("VaultA0001");
        assert!(status_a.fallback_active);
        assert!(!status_a.persistent);
        assert!(status_a
            .fallback_reason
            .as_deref()
            .is_some_and(|reason| reason.contains("2560-byte limit")));

        // Vault B still uses OS keyring cleanly without global unavailability taint.
        store.set_fault(FaultMode::None);
        provider
            .store(
                "VaultB0002",
                WebDavAuth::Bearer {
                    token: SecretString::new("small-token").expect("token"),
                },
            )
            .expect("store vault B");
        assert_eq!(
            provider.storage_status("VaultB0002"),
            CredentialStorageStatus::os_keyring()
        );

        // Clearing Vault B while keyring is locked clears session/env immediately and warns explicitly.
        store.set_fault(FaultMode::Unavailable("keyring is locked"));
        let _ = provider.clear("VaultB0002").expect("clear while locked");
        assert!(!provider
            .has_credentials("VaultB0002")
            .expect("env suppressed"));
        let locked_status = provider.storage_status("VaultB0002");
        assert!(locked_status.fallback_active);
        assert!(locked_status
            .fallback_reason
            .as_deref()
            .is_some_and(|reason| reason.contains("could not be deleted")));

        // Once unlocked, subsequent lookup completes deferred OS deletion without resurrecting secret.
        store.set_fault(FaultMode::None);
        assert!(
            !provider
                .has_credentials("VaultB0002")
                .expect("deferred delete completes on unlock"),
            "cleared vault must not resurrect old secret after OS keyring unlocks"
        );
        assert_eq!(
            provider.storage_status("VaultB0002"),
            CredentialStorageStatus::os_keyring()
        );
        assert_eq!(
            store
                .get_secret(WEBDAV_SECRET_NAMESPACE, &webdav_account_key("VaultB0002"))
                .expect("verify deleted from backing store"),
            None
        );
    }

    #[test]
    fn os_keyring_provider_rejects_corrupt_keyring_record_without_crashing() {
        let store = Arc::new(FakeHostSecretStore::new());
        store.insert_raw(
            WEBDAV_SECRET_NAMESPACE,
            &webdav_account_key("8pQr2mK4nV"),
            "{not valid json",
        );
        let provider =
            OsKeyringCredentialProvider::new(Arc::clone(&store) as Arc<dyn HostSecretStore>);
        assert_eq!(
            provider
                .resolve("8pQr2mK4nV", None)
                .expect("corrupt returns None"),
            None
        );
        let status = provider.storage_status("8pQr2mK4nV");
        assert!(status.fallback_active);
        assert!(status
            .fallback_reason
            .as_deref()
            .is_some_and(|reason| reason.contains("corrupt")));
    }

    #[test]
    fn os_keyring_provider_respects_retry_cooldown_on_unavailable_probe() {
        let store = Arc::new(FakeHostSecretStore::new());
        store.set_fault(FaultMode::Unavailable("D-Bus session unavailable"));
        let provider = OsKeyringCredentialProvider::with_test_options(
            Arc::clone(&store) as Arc<dyn HostSecretStore>,
            Duration::from_secs(60),
            None,
        );

        assert!(!provider.has_credentials("8pQr2mK4nV").expect("first probe"));
        assert_eq!(store.get_calls.load(Ordering::Relaxed), 1);
        // Repeated polls within cooldown do not hammer OS IPC.
        assert!(!provider
            .has_credentials("8pQr2mK4nV")
            .expect("second probe"));
        assert_eq!(store.get_calls.load(Ordering::Relaxed), 1);
    }

    struct BarrierHostSecretStore {
        armed: AtomicBool,
        delete_unavailable: AtomicBool,
        entered_barrier: Arc<Barrier>,
        entries: Mutex<BTreeMap<(String, String), SecretString>>,
        release_barrier: Arc<Barrier>,
    }

    impl HostSecretStore for BarrierHostSecretStore {
        fn backend_name(&self) -> &'static str {
            "test:barrier_keyring"
        }

        fn delete_secret(
            &self,
            namespace: &str,
            account_key: &str,
        ) -> Result<bool, HostSecretStoreError> {
            if self.delete_unavailable.load(Ordering::Acquire) {
                return Err(HostSecretStoreError::Unavailable {
                    detail: "keyring locked during concurrent clear".to_owned(),
                });
            }
            Ok(self
                .entries
                .lock()
                .expect("lock entries")
                .remove(&(namespace.to_owned(), account_key.to_owned()))
                .is_some())
        }

        fn get_secret(
            &self,
            namespace: &str,
            account_key: &str,
        ) -> Result<Option<SecretString>, HostSecretStoreError> {
            let snapshot = self
                .entries
                .lock()
                .expect("lock entries")
                .get(&(namespace.to_owned(), account_key.to_owned()))
                .cloned();
            if self.armed.swap(false, Ordering::AcqRel) {
                self.entered_barrier.wait();
                self.release_barrier.wait();
            }
            Ok(snapshot)
        }

        fn set_secret(
            &self,
            namespace: &str,
            account_key: &str,
            secret: &SecretString,
        ) -> Result<(), HostSecretStoreError> {
            self.entries.lock().expect("lock entries").insert(
                (namespace.to_owned(), account_key.to_owned()),
                secret.clone(),
            );
            Ok(())
        }
    }

    #[test]
    fn os_keyring_provider_does_not_cache_stale_read_when_clear_races_in_flight_get_secret() {
        for delete_unavailable in [false, true] {
            let entered_barrier = Arc::new(Barrier::new(2));
            let release_barrier = Arc::new(Barrier::new(2));
            let store = Arc::new(BarrierHostSecretStore {
                armed: AtomicBool::new(true),
                delete_unavailable: AtomicBool::new(delete_unavailable),
                entered_barrier: Arc::clone(&entered_barrier),
                entries: Mutex::new(BTreeMap::new()),
                release_barrier: Arc::clone(&release_barrier),
            });
            let vault_key = "8pQr2mK4nV";
            let account_key = webdav_account_key(vault_key);
            let encoded = encode_webdav_record(&WebDavAuth::Bearer {
                token: SecretString::new("stale-token-before-clear").expect("token"),
            })
            .expect("encode record");
            store
                .set_secret(WEBDAV_SECRET_NAMESPACE, &account_key, &encoded)
                .expect("seed keyring");

            let provider = Arc::new(OsKeyringCredentialProvider::with_test_options(
                Arc::clone(&store) as Arc<dyn HostSecretStore>,
                Duration::from_secs(60),
                None,
            ));

            let reader_provider = Arc::clone(&provider);
            let reader_handle = thread::spawn(move || reader_provider.resolve(vault_key, None));

            // Wait until the reader has loaded the old secret and is paused off-lock in get_secret().
            entered_barrier.wait();

            // Run clear() while get_secret() is still in flight.
            let _ = provider
                .clear(vault_key)
                .expect("clear while get_secret in flight");

            // Allow the stale get_secret() call to finish and attempt cache population.
            release_barrier.wait();
            let in_flight_result = reader_handle
                .join()
                .expect("reader thread must not panic")
                .expect("in-flight resolve returns Ok");
            assert_eq!(
                in_flight_result, None,
                "stale in-flight get_secret must not resurrect cleared secret (delete_unavailable={delete_unavailable})"
            );

            // Subsequent resolve() MUST return None (stale read was never cached).
            let post_clear = provider
                .resolve(vault_key, None)
                .expect("post-clear resolve");
            assert_eq!(
                post_clear, None,
                "subsequent resolve() after racing clear() must return None (delete_unavailable={delete_unavailable})"
            );
            assert!(
                !provider
                    .has_credentials(vault_key)
                    .expect("post-clear has_credentials"),
                "has_credentials() must remain false after racing clear()"
            );
        }
    }
}
