// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Strictly isolated, capability-gated per-plugin secret storage backed by the host
//! [`HostSecretStore`] (OS keyring) with bounded zero-disk RAM emergency fallback.
//!
//! Every secret is addressed exclusively under the `plugin` namespace using an injective
//! colon-delimited key (`v1:plugin:<plugin_id>:<scope>:...`) derived strictly inside core from
//! the verified active `plugin_id`, preventing cross-plugin or `WebDAV` namespace access.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt::{Display, Formatter, Result as FmtResult};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use stratomicon_library::{is_valid_plugin_id, sanitize_single_line_label, sha256_hex};

use crate::error::CoreError;
use crate::secret_store::{
    CredentialStorageStatus, HostSecretStore, HostSecretStoreError, SecretString,
    MAX_CREDENTIAL_FALLBACK_REASON_BYTES, MAX_WEBDAV_SECRET_BYTES, OS_KEYRING_RETRY_COOLDOWN_SECS,
};

/// Maximum cached keyring lookups retained in RAM for plugin secrets.
pub const MAX_CACHED_PLUGIN_SECRETS: usize = 512;

/// Maximum deferred keyring deletions tracked in RAM while the OS keyring is locked.
pub const MAX_PENDING_PLUGIN_SECRET_DELETES: usize = 512;

/// Maximum UTF-8 byte length of a plugin secret key (`[a-z0-9][a-z0-9._-]{0,63}`).
pub const MAX_PLUGIN_SECRET_KEY_BYTES: usize = 64;

/// Maximum UTF-8 byte length of a plugin secret value (`4 KiB`).
pub const MAX_PLUGIN_SECRET_VALUE_BYTES: usize = MAX_WEBDAV_SECRET_BYTES;

/// Maximum in-memory fallback secrets allowed per plugin when OS keyring is unavailable.
pub const MAX_SESSION_SECRETS_PER_PLUGIN: usize = 64;

/// Maximum total in-memory fallback secrets across all plugins when OS keyring is unavailable.
pub const MAX_TOTAL_SESSION_SECRETS: usize = 512;

/// Dedicated [`HostSecretStore`] namespace for plugin-owned secrets (disjoint from `"webdav"`).
pub const PLUGIN_SECRET_NAMESPACE: &str = "plugin";

/// Scope controlling whether a plugin secret is isolated to the active vault or shared device-wide
/// for that same plugin.
#[derive(Clone, Copy, Debug, Default, Eq, Hash, Ord, PartialEq, PartialOrd)]
pub enum PluginSecretScope {
    /// Device-wide secret scoped strictly to this plugin on this device.
    Device,
    /// Vault-specific secret scoped strictly to this plugin and the active vault.
    #[default]
    Vault,
}

impl PluginSecretScope {
    /// Returns the canonical lowercase discriminator (`"device"` or `"vault"`).
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Device => "device",
            Self::Vault => "vault",
        }
    }

    /// Parses a canonical lowercase scope token (`"device"` or `"vault"`).
    #[must_use]
    pub fn from_str_name(raw: &str) -> Option<Self> {
        match raw.trim() {
            "device" => Some(Self::Device),
            "vault" => Some(Self::Vault),
            _ => None,
        }
    }
}

impl Display for PluginSecretScope {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        formatter.write_str(self.as_str())
    }
}

/// Off-lock work plan produced by [`crate::CoreApi::prepare_plugin_secret_delete`].
pub struct PreparedPluginSecretDelete {
    account_key: String,
    expected_vault_epoch: Option<u64>,
    host_store: Option<Arc<dyn HostSecretStore>>,
    plugin_id: String,
    scope: PluginSecretScope,
}

impl PreparedPluginSecretDelete {
    /// Executes any OS keyring deletion IPC off the core lock.
    #[must_use]
    pub fn execute_off_lock(self) -> PluginSecretDeleteOutcome {
        let keyring_result = self
            .host_store
            .map(|store| store.delete_secret(PLUGIN_SECRET_NAMESPACE, &self.account_key));
        PluginSecretDeleteOutcome {
            account_key: self.account_key,
            expected_vault_epoch: self.expected_vault_epoch,
            keyring_result,
            plugin_id: self.plugin_id,
            scope: self.scope,
        }
    }
}

/// Completed off-lock deletion result committed via [`crate::CoreApi::finish_plugin_secret_delete`].
pub struct PluginSecretDeleteOutcome {
    pub(crate) account_key: String,
    pub(crate) expected_vault_epoch: Option<u64>,
    pub(crate) keyring_result: Option<Result<bool, HostSecretStoreError>>,
    pub(crate) plugin_id: String,
    pub(crate) scope: PluginSecretScope,
}

/// Internal off-lock execution strategy chosen during [`crate::CoreApi::prepare_plugin_secret_get`].
enum PreparedSecretGetAction {
    Immediate(Option<SecretString>),
    ProbeKeyring(Arc<dyn HostSecretStore>),
}

/// Off-lock work plan produced by [`crate::CoreApi::prepare_plugin_secret_get`].
pub struct PreparedPluginSecretGet {
    account_key: String,
    action: PreparedSecretGetAction,
    expected_vault_epoch: Option<u64>,
    observed_generation: u64,
    plugin_id: String,
    scope: PluginSecretScope,
}

impl PreparedPluginSecretGet {
    /// Executes any OS keyring lookup IPC off the core lock.
    #[must_use]
    pub fn execute_off_lock(self) -> PluginSecretGetOutcome {
        let action_result = match self.action {
            PreparedSecretGetAction::Immediate(value) => OffLockGetResult::Immediate(value),
            PreparedSecretGetAction::ProbeKeyring(store) => OffLockGetResult::KeyringGet(
                store.get_secret(PLUGIN_SECRET_NAMESPACE, &self.account_key),
            ),
        };
        PluginSecretGetOutcome {
            account_key: self.account_key,
            action_result,
            expected_vault_epoch: self.expected_vault_epoch,
            observed_generation: self.observed_generation,
            plugin_id: self.plugin_id,
            scope: self.scope,
        }
    }
}

/// Internal result kind carried inside [`PluginSecretGetOutcome`].
pub(crate) enum OffLockGetResult {
    Immediate(Option<SecretString>),
    KeyringGet(Result<Option<SecretString>, HostSecretStoreError>),
}

/// Completed off-lock lookup result committed via [`crate::CoreApi::finish_plugin_secret_get`].
pub struct PluginSecretGetOutcome {
    pub(crate) account_key: String,
    pub(crate) action_result: OffLockGetResult,
    pub(crate) expected_vault_epoch: Option<u64>,
    pub(crate) observed_generation: u64,
    pub(crate) plugin_id: String,
    pub(crate) scope: PluginSecretScope,
}

/// Off-lock work plan produced by [`crate::CoreApi::prepare_plugin_secret_has`].
pub struct PreparedPluginSecretHas {
    inner: PreparedPluginSecretGet,
}

impl PreparedPluginSecretHas {
    /// Executes any OS keyring existence probe off the core lock.
    #[must_use]
    pub fn execute_off_lock(self) -> PluginSecretHasOutcome {
        PluginSecretHasOutcome {
            inner: self.inner.execute_off_lock(),
        }
    }
}

/// Completed off-lock existence check committed via [`crate::CoreApi::finish_plugin_secret_has`].
pub struct PluginSecretHasOutcome {
    pub(crate) inner: PluginSecretGetOutcome,
}

/// Off-lock work plan produced by [`crate::CoreApi::prepare_plugin_secret_set`].
pub struct PreparedPluginSecretSet {
    account_key: String,
    expected_vault_epoch: Option<u64>,
    host_store: Option<Arc<dyn HostSecretStore>>,
    plugin_id: String,
    scope: PluginSecretScope,
    secret: SecretString,
}

impl PreparedPluginSecretSet {
    /// Executes any OS keyring write IPC off the core lock.
    #[must_use]
    pub fn execute_off_lock(self) -> PluginSecretSetOutcome {
        let keyring_result = self.host_store.map(|store| {
            store.set_secret(PLUGIN_SECRET_NAMESPACE, &self.account_key, &self.secret)
        });
        PluginSecretSetOutcome {
            account_key: self.account_key,
            expected_vault_epoch: self.expected_vault_epoch,
            keyring_result,
            plugin_id: self.plugin_id,
            scope: self.scope,
            secret: self.secret,
        }
    }
}

/// Completed off-lock write result committed via [`crate::CoreApi::finish_plugin_secret_set`].
pub struct PluginSecretSetOutcome {
    pub(crate) account_key: String,
    pub(crate) expected_vault_epoch: Option<u64>,
    pub(crate) keyring_result: Option<Result<(), HostSecretStoreError>>,
    pub(crate) plugin_id: String,
    pub(crate) scope: PluginSecretScope,
    pub(crate) secret: SecretString,
}

/// Cached keyring lookup outcome for one injective plugin secret account key.
#[derive(Clone)]
enum CachedPluginSecret {
    Absent,
    Present(SecretString),
}

/// Mutable in-memory cache and emergency RAM fallback state protected by an internal [`Mutex`] so
/// read-only exit teardown (`wipe_credential_cache(&self)`) can wipe plugin secret RAM safely.
struct PluginSecretCacheState {
    keyring_cache: BTreeMap<String, CachedPluginSecret>,
    last_unavailable: Option<(Instant, String)>,
    mutation_generation: u64,
    pending_delete_keys: BTreeSet<String>,
    plugin_fallback_reasons: BTreeMap<String, String>,
    session_fallback: BTreeMap<String, SecretString>,
    session_keys_by_plugin: BTreeMap<String, BTreeSet<String>>,
}

impl PluginSecretCacheState {
    #[must_use]
    const fn new() -> Self {
        Self {
            keyring_cache: BTreeMap::new(),
            last_unavailable: None,
            mutation_generation: 0,
            pending_delete_keys: BTreeSet::new(),
            plugin_fallback_reasons: BTreeMap::new(),
            session_fallback: BTreeMap::new(),
            session_keys_by_plugin: BTreeMap::new(),
        }
    }

    fn bump_mutation_generation(&mut self) {
        self.mutation_generation = self.mutation_generation.wrapping_add(1);
    }

    fn can_probe_after_cooldown(&self, retry_cooldown: Duration) -> bool {
        self.last_unavailable
            .as_ref()
            .is_none_or(|(at, _)| retry_cooldown.is_zero() || at.elapsed() >= retry_cooldown)
    }

    fn clear_plugin_fallback_if_clean(&mut self, plugin_id: &str) {
        let has_session = self
            .session_keys_by_plugin
            .get(plugin_id)
            .is_some_and(|keys| !keys.is_empty());
        let plugin_prefix = format!("v1:plugin:{plugin_id}:");
        let has_pending_delete = self
            .pending_delete_keys
            .iter()
            .any(|key| key.starts_with(&plugin_prefix));
        if !has_session && !has_pending_delete {
            self.plugin_fallback_reasons.remove(plugin_id);
        }
    }

    fn insert_cache_entry(&mut self, account_key: String, entry: CachedPluginSecret) {
        if !self.keyring_cache.contains_key(&account_key)
            && self.keyring_cache.len() >= MAX_CACHED_PLUGIN_SECRETS
        {
            let _ = self.keyring_cache.pop_first();
        }
        self.keyring_cache.insert(account_key, entry);
    }

    fn insert_session_entry(
        &mut self,
        plugin_id: &str,
        account_key: String,
        secret: SecretString,
    ) -> Result<(), CoreError> {
        let already_exists = self.session_fallback.contains_key(&account_key);
        if !already_exists {
            let plugin_count = self
                .session_keys_by_plugin
                .get(plugin_id)
                .map_or(0, BTreeSet::len);
            if plugin_count >= MAX_SESSION_SECRETS_PER_PLUGIN {
                return Err(CoreError::PluginSecretLimitExceeded {
                    max_limit: MAX_SESSION_SECRETS_PER_PLUGIN,
                });
            }
            if self.session_fallback.len() >= MAX_TOTAL_SESSION_SECRETS {
                return Err(CoreError::PluginSecretLimitExceeded {
                    max_limit: MAX_TOTAL_SESSION_SECRETS,
                });
            }
        }
        self.session_fallback.insert(account_key.clone(), secret);
        self.session_keys_by_plugin
            .entry(plugin_id.to_owned())
            .or_default()
            .insert(account_key);
        Ok(())
    }

    fn remove_session_entry(&mut self, plugin_id: &str, account_key: &str) -> bool {
        let removed = self.session_fallback.remove(account_key).is_some();
        if let Some(keys) = self.session_keys_by_plugin.get_mut(plugin_id) {
            keys.remove(account_key);
            if keys.is_empty() {
                self.session_keys_by_plugin.remove(plugin_id);
            }
        }
        removed
    }

    fn storage_status(&self, has_host_store: bool, plugin_id: &str) -> CredentialStorageStatus {
        if !has_host_store {
            return CredentialStorageStatus::session_memory();
        }
        let has_session_fallback = self
            .session_keys_by_plugin
            .get(plugin_id)
            .is_some_and(|keys| !keys.is_empty());
        let plugin_reason = self.plugin_fallback_reasons.get(plugin_id).cloned();
        let global_reason = self
            .last_unavailable
            .as_ref()
            .map(|(_, reason)| reason.clone());
        let active_reason = plugin_reason.or(global_reason);

        if has_session_fallback {
            return CredentialStorageStatus::session_fallback(
                active_reason.as_deref().unwrap_or(
                    "OS keyring is unavailable or locked. Plugin secrets are kept in memory for this session only.",
                ),
            );
        }
        if let Some(reason) = active_reason {
            return CredentialStorageStatus::session_fallback(&reason);
        }
        CredentialStorageStatus::os_keyring()
    }
}

/// Internal service isolating per-plugin secrets behind [`HostSecretStore`] + bounded RAM fallback.
pub(crate) struct PluginSecretService {
    host_store: Option<Arc<dyn HostSecretStore>>,
    retry_cooldown: Duration,
    state: Mutex<PluginSecretCacheState>,
}

impl PluginSecretService {
    /// Creates a new plugin secret service without an OS keyring (RAM-only session mode).
    #[must_use]
    pub(crate) const fn new() -> Self {
        Self {
            host_store: None,
            retry_cooldown: Duration::from_secs(OS_KEYRING_RETRY_COOLDOWN_SECS),
            state: Mutex::new(PluginSecretCacheState::new()),
        }
    }

    /// Installs (or replaces) the host OS keyring backend and clears prior cached state.
    pub(crate) fn set_host_secret_store(&mut self, store: Arc<dyn HostSecretStore>) {
        let state = self.state.get_mut().unwrap_or_else(PoisonError::into_inner);
        state.bump_mutation_generation();
        state.session_fallback.clear();
        state.session_keys_by_plugin.clear();
        state.keyring_cache.clear();
        state.pending_delete_keys.clear();
        state.plugin_fallback_reasons.clear();
        state.last_unavailable = None;
        self.host_store = Some(store);
    }

    /// Prepares an off-lock plugin secret deletion plan.
    pub(crate) fn prepare_delete(
        &self,
        plugin_id: &str,
        key: &str,
        scope: PluginSecretScope,
        vault_key: Option<&str>,
        expected_vault_epoch: Option<u64>,
    ) -> Result<PreparedPluginSecretDelete, CoreError> {
        let account_key = build_plugin_secret_account_key(plugin_id, key, scope, vault_key)?;
        Ok(PreparedPluginSecretDelete {
            account_key,
            expected_vault_epoch,
            host_store: self.host_store.clone(),
            plugin_id: plugin_id.to_owned(),
            scope,
        })
    }

    /// Commits an off-lock plugin secret deletion outcome into RAM cache and fallback state.
    pub(crate) fn finish_delete(
        &mut self,
        outcome: PluginSecretDeleteOutcome,
    ) -> Result<(bool, CredentialStorageStatus), CoreError> {
        let has_host_store = self.host_store.is_some();
        let state = self.state.get_mut().unwrap_or_else(PoisonError::into_inner);
        state.bump_mutation_generation();
        let removed_session = state.remove_session_entry(&outcome.plugin_id, &outcome.account_key);
        let removed_cached = matches!(
            state.keyring_cache.remove(&outcome.account_key),
            Some(CachedPluginSecret::Present(_))
        );

        let Some(keyring_result) = outcome.keyring_result else {
            return Ok((
                removed_session || removed_cached,
                CredentialStorageStatus::session_memory(),
            ));
        };

        let removed_keyring = match keyring_result {
            Ok(deleted) => {
                state.pending_delete_keys.remove(&outcome.account_key);
                state.insert_cache_entry(outcome.account_key, CachedPluginSecret::Absent);
                state.clear_plugin_fallback_if_clean(&outcome.plugin_id);
                state.last_unavailable = None;
                deleted
            }
            Err(HostSecretStoreError::NotFound) => {
                state.pending_delete_keys.remove(&outcome.account_key);
                state.insert_cache_entry(outcome.account_key, CachedPluginSecret::Absent);
                state.clear_plugin_fallback_if_clean(&outcome.plugin_id);
                state.last_unavailable = None;
                false
            }
            Err(HostSecretStoreError::Unavailable { detail }) => {
                let reason = format_plugin_clear_unavailable_reason(&detail);
                if !state.pending_delete_keys.contains(&outcome.account_key)
                    && state.pending_delete_keys.len() >= MAX_PENDING_PLUGIN_SECRET_DELETES
                {
                    return Err(CoreError::PluginSecretLimitExceeded {
                        max_limit: MAX_PENDING_PLUGIN_SECRET_DELETES,
                    });
                }
                state.pending_delete_keys.insert(outcome.account_key);
                state
                    .plugin_fallback_reasons
                    .insert(outcome.plugin_id.clone(), reason.clone());
                state.last_unavailable = Some((Instant::now(), reason));
                false
            }
            Err(HostSecretStoreError::InvalidInput { detail }) => {
                let reason = format_plugin_invalid_input_reason(&detail);
                state
                    .plugin_fallback_reasons
                    .insert(outcome.plugin_id.clone(), reason);
                false
            }
        };

        let status = state.storage_status(has_host_store, &outcome.plugin_id);
        Ok((removed_session || removed_cached || removed_keyring, status))
    }

    /// Prepares an off-lock plugin secret lookup plan, short-circuiting RAM, pending-delete,
    /// and cache hits without performing destructive keyring deletes from read calls.
    pub(crate) fn prepare_get(
        &self,
        plugin_id: &str,
        key: &str,
        scope: PluginSecretScope,
        vault_key: Option<&str>,
        expected_vault_epoch: Option<u64>,
    ) -> Result<PreparedPluginSecretGet, CoreError> {
        let account_key = build_plugin_secret_account_key(plugin_id, key, scope, vault_key)?;
        let state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        let observed_generation = state.mutation_generation;
        let action = if let Some(session_secret) = state.session_fallback.get(&account_key).cloned()
        {
            PreparedSecretGetAction::Immediate(Some(session_secret))
        } else if let Some(store) = self.host_store.clone() {
            if state.pending_delete_keys.contains(&account_key) {
                PreparedSecretGetAction::Immediate(None)
            } else if let Some(cached) = state.keyring_cache.get(&account_key) {
                let value = match cached {
                    CachedPluginSecret::Absent => None,
                    CachedPluginSecret::Present(secret) => Some(secret.clone()),
                };
                PreparedSecretGetAction::Immediate(value)
            } else if !state.can_probe_after_cooldown(self.retry_cooldown) {
                PreparedSecretGetAction::Immediate(None)
            } else {
                PreparedSecretGetAction::ProbeKeyring(store)
            }
        } else {
            PreparedSecretGetAction::Immediate(None)
        };
        Ok(PreparedPluginSecretGet {
            account_key,
            action,
            expected_vault_epoch,
            observed_generation,
            plugin_id: plugin_id.to_owned(),
            scope,
        })
    }

    /// Commits an off-lock plugin secret lookup outcome into RAM cache and fallback state,
    /// skipping cache mutations if an intervening secret mutation bumped `mutation_generation`.
    pub(crate) fn finish_get(
        &mut self,
        outcome: PluginSecretGetOutcome,
    ) -> (Option<SecretString>, CredentialStorageStatus) {
        let has_host_store = self.host_store.is_some();
        let state = self.state.get_mut().unwrap_or_else(PoisonError::into_inner);
        let can_update_cache = state.mutation_generation == outcome.observed_generation;
        let value = match outcome.action_result {
            OffLockGetResult::Immediate(secret) => secret,
            OffLockGetResult::KeyringGet(get_result) => match get_result {
                Ok(Some(raw_secret)) => {
                    if let Some(validated) = SecretString::new(raw_secret.expose_str()) {
                        if can_update_cache {
                            state.insert_cache_entry(
                                outcome.account_key,
                                CachedPluginSecret::Present(validated.clone()),
                            );
                            state.clear_plugin_fallback_if_clean(&outcome.plugin_id);
                            state.last_unavailable = None;
                        }
                        Some(validated)
                    } else {
                        if can_update_cache {
                            state.insert_cache_entry(
                                outcome.account_key,
                                CachedPluginSecret::Absent,
                            );
                            state.plugin_fallback_reasons.insert(
                                outcome.plugin_id.clone(),
                                "Stored OS keyring plugin secret is invalid or oversized."
                                    .to_owned(),
                            );
                        }
                        None
                    }
                }
                Ok(None) | Err(HostSecretStoreError::NotFound) => {
                    if can_update_cache {
                        state.insert_cache_entry(outcome.account_key, CachedPluginSecret::Absent);
                        state.clear_plugin_fallback_if_clean(&outcome.plugin_id);
                        state.last_unavailable = None;
                    }
                    None
                }
                Err(HostSecretStoreError::Unavailable { detail }) => {
                    if can_update_cache {
                        let reason = format_plugin_unavailable_reason(&detail);
                        state
                            .plugin_fallback_reasons
                            .insert(outcome.plugin_id.clone(), reason.clone());
                        state.last_unavailable = Some((Instant::now(), reason));
                    }
                    None
                }
                Err(HostSecretStoreError::InvalidInput { detail }) => {
                    if can_update_cache {
                        let reason = format_plugin_invalid_input_reason(&detail);
                        state
                            .plugin_fallback_reasons
                            .insert(outcome.plugin_id.clone(), reason);
                    }
                    None
                }
            },
        };
        let status = state.storage_status(has_host_store, &outcome.plugin_id);
        (value, status)
    }

    /// Prepares an off-lock plugin secret existence probe.
    pub(crate) fn prepare_has(
        &self,
        plugin_id: &str,
        key: &str,
        scope: PluginSecretScope,
        vault_key: Option<&str>,
        expected_vault_epoch: Option<u64>,
    ) -> Result<PreparedPluginSecretHas, CoreError> {
        let inner = self.prepare_get(plugin_id, key, scope, vault_key, expected_vault_epoch)?;
        Ok(PreparedPluginSecretHas { inner })
    }

    /// Prepares an off-lock plugin secret write plan.
    pub(crate) fn prepare_set(
        &self,
        plugin_id: &str,
        key: &str,
        secret: SecretString,
        scope: PluginSecretScope,
        vault_key: Option<&str>,
        expected_vault_epoch: Option<u64>,
    ) -> Result<PreparedPluginSecretSet, CoreError> {
        let account_key = build_plugin_secret_account_key(plugin_id, key, scope, vault_key)?;
        Ok(PreparedPluginSecretSet {
            account_key,
            expected_vault_epoch,
            host_store: self.host_store.clone(),
            plugin_id: plugin_id.to_owned(),
            scope,
            secret,
        })
    }

    /// Commits an off-lock plugin secret write outcome into RAM cache or zero-disk RAM fallback.
    pub(crate) fn finish_set(
        &mut self,
        outcome: PluginSecretSetOutcome,
    ) -> Result<CredentialStorageStatus, CoreError> {
        let state = self.state.get_mut().unwrap_or_else(PoisonError::into_inner);
        state.bump_mutation_generation();
        let Some(keyring_result) = outcome.keyring_result else {
            state.insert_session_entry(&outcome.plugin_id, outcome.account_key, outcome.secret)?;
            return Ok(CredentialStorageStatus::session_memory());
        };

        match keyring_result {
            Ok(()) => {
                let _ = state.remove_session_entry(&outcome.plugin_id, &outcome.account_key);
                state.pending_delete_keys.remove(&outcome.account_key);
                state.insert_cache_entry(
                    outcome.account_key,
                    CachedPluginSecret::Present(outcome.secret),
                );
                state.clear_plugin_fallback_if_clean(&outcome.plugin_id);
                state.last_unavailable = None;
                Ok(CredentialStorageStatus::os_keyring())
            }
            Err(HostSecretStoreError::InvalidInput { detail }) => {
                let reason = format_plugin_invalid_input_reason(&detail);
                state.insert_session_entry(
                    &outcome.plugin_id,
                    outcome.account_key.clone(),
                    outcome.secret,
                )?;
                state.pending_delete_keys.remove(&outcome.account_key);
                state.keyring_cache.remove(&outcome.account_key);
                state
                    .plugin_fallback_reasons
                    .insert(outcome.plugin_id, reason.clone());
                Ok(CredentialStorageStatus::session_fallback(&reason))
            }
            Err(HostSecretStoreError::Unavailable { detail }) => {
                let reason = format_plugin_unavailable_reason(&detail);
                state.insert_session_entry(
                    &outcome.plugin_id,
                    outcome.account_key.clone(),
                    outcome.secret,
                )?;
                state.pending_delete_keys.remove(&outcome.account_key);
                state.keyring_cache.remove(&outcome.account_key);
                state
                    .plugin_fallback_reasons
                    .insert(outcome.plugin_id, reason.clone());
                state.last_unavailable = Some((Instant::now(), reason.clone()));
                Ok(CredentialStorageStatus::session_fallback(&reason))
            }
            Err(HostSecretStoreError::NotFound) => {
                let reason = format_plugin_unavailable_reason("keyring collection was not found");
                state.insert_session_entry(
                    &outcome.plugin_id,
                    outcome.account_key.clone(),
                    outcome.secret,
                )?;
                state.pending_delete_keys.remove(&outcome.account_key);
                state.keyring_cache.remove(&outcome.account_key);
                state
                    .plugin_fallback_reasons
                    .insert(outcome.plugin_id, reason.clone());
                state.last_unavailable = Some((Instant::now(), reason.clone()));
                Ok(CredentialStorageStatus::session_fallback(&reason))
            }
        }
    }

    /// Deletes one secret owned by `plugin_id`, returning `true` if an entry was removed.
    #[cfg(test)]
    pub(crate) fn delete_secret(
        &mut self,
        plugin_id: &str,
        key: &str,
        scope: PluginSecretScope,
        vault_key: Option<&str>,
    ) -> Result<(bool, CredentialStorageStatus), CoreError> {
        let prepared = self.prepare_delete(plugin_id, key, scope, vault_key, None)?;
        let outcome = prepared.execute_off_lock();
        self.finish_delete(outcome)
    }

    /// Stores one validated secret strictly inside `plugin_id`'s isolated namespace.
    #[cfg(test)]
    pub(crate) fn set_secret(
        &mut self,
        plugin_id: &str,
        key: &str,
        secret: SecretString,
        scope: PluginSecretScope,
        vault_key: Option<&str>,
    ) -> Result<CredentialStorageStatus, CoreError> {
        let prepared = self.prepare_set(plugin_id, key, secret, scope, vault_key, None)?;
        let outcome = prepared.execute_off_lock();
        self.finish_set(outcome)
    }

    /// Returns non-secret storage backend metadata for `plugin_id` without performing OS IPC.
    #[must_use]
    pub(crate) fn storage_status(&self, plugin_id: &str) -> CredentialStorageStatus {
        let state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        state.storage_status(self.host_store.is_some(), plugin_id)
    }

    /// Clears and zeroes all in-memory plugin secret caches and RAM fallback entries.
    pub(crate) fn wipe_in_memory_cache(&self) {
        let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        state.bump_mutation_generation();
        state.session_fallback.clear();
        state.session_keys_by_plugin.clear();
        state.keyring_cache.clear();
        state.pending_delete_keys.clear();
    }

    /// Wipes all cached keyring lookups, RAM fallback entries, pending deletes, and fallback
    /// diagnostics belonging to `plugin_id`.
    pub(crate) fn wipe_plugin_cache(&mut self, plugin_id: &str) {
        let plugin_prefix = format!("v1:plugin:{plugin_id}:");
        let state = self.state.get_mut().unwrap_or_else(PoisonError::into_inner);
        state.bump_mutation_generation();
        if let Some(keys) = state.session_keys_by_plugin.remove(plugin_id) {
            for key in keys {
                let _ = state.session_fallback.remove(&key);
            }
        }
        state
            .session_fallback
            .retain(|key, _| !key.starts_with(&plugin_prefix));
        state
            .keyring_cache
            .retain(|key, _| !key.starts_with(&plugin_prefix));
        state
            .pending_delete_keys
            .retain(|key| !key.starts_with(&plugin_prefix));
        let _ = state.plugin_fallback_reasons.remove(plugin_id);
    }

    /// Wipes all vault-scoped cached keyring lookups, RAM fallback entries, and pending deletes
    /// belonging to `vault_key`.
    pub(crate) fn wipe_vault_cache(&mut self, vault_key: &str) {
        let vault_token = encode_vault_scope_token(vault_key);
        let vault_segment = format!(":vault:{vault_token}:");
        let state = self.state.get_mut().unwrap_or_else(PoisonError::into_inner);
        state.bump_mutation_generation();
        state
            .session_fallback
            .retain(|key, _| !key.contains(&vault_segment));
        let mut affected_plugins = Vec::new();
        state.session_keys_by_plugin.retain(|plugin_id, keys| {
            let before = keys.len();
            keys.retain(|key| !key.contains(&vault_segment));
            if keys.len() != before {
                affected_plugins.push(plugin_id.clone());
            }
            !keys.is_empty()
        });
        state
            .keyring_cache
            .retain(|key, _| !key.contains(&vault_segment));
        state
            .pending_delete_keys
            .retain(|key| !key.contains(&vault_segment));
        for plugin_id in affected_plugins {
            state.clear_plugin_fallback_if_clean(&plugin_id);
        }
    }
}

/// Derives an injective, collision-free OS keyring account key strictly scoped to `plugin_id`.
///
/// Format:
/// - Device scope: `v1:plugin:<plugin_id>:device:<key>`
/// - Vault scope: `v1:plugin:<plugin_id>:vault:<vault_token>:<key>`
///
/// Because `<plugin_id>` contains only `[a-z0-9-]`, `<vault_token>` contains no `:`, and `<key>`
/// contains only `[a-z0-9._-]` (no `:` or `..`), no plugin can craft a key colliding with another
/// plugin or with host `v1:webdav:*` credentials.
///
/// # Errors
///
/// Returns [`CoreError::PluginSecretInvalidInput`] for invalid `plugin_id` or `key`, or
/// [`CoreError::VaultNotOpen`] when `scope == PluginSecretScope::Vault` without an active vault.
pub fn build_plugin_secret_account_key(
    plugin_id: &str,
    key: &str,
    scope: PluginSecretScope,
    vault_key: Option<&str>,
) -> Result<String, CoreError> {
    if !is_valid_plugin_id(plugin_id) {
        return Err(CoreError::PluginSecretInvalidInput {
            detail: "Plugin identifier is invalid for secret storage.".to_owned(),
        });
    }
    validate_plugin_secret_key(key)?;
    match scope {
        PluginSecretScope::Device => Ok(format!("v1:plugin:{plugin_id}:device:{key}")),
        PluginSecretScope::Vault => {
            let active_vault = vault_key.ok_or(CoreError::VaultNotOpen)?;
            let vault_token = encode_vault_scope_token(active_vault);
            Ok(format!("v1:plugin:{plugin_id}:vault:{vault_token}:{key}"))
        }
    }
}

/// Validates a plugin secret key (`1..=64` ASCII `[a-z0-9][a-z0-9._-]*`, zero `..`, `:`, `/`).
///
/// # Errors
///
/// Returns [`CoreError::PluginSecretInvalidInput`] if `key` violates identifier bounds or charset.
pub fn validate_plugin_secret_key(key: &str) -> Result<(), CoreError> {
    let bytes = key.as_bytes();
    if bytes.is_empty() || bytes.len() > MAX_PLUGIN_SECRET_KEY_BYTES {
        return Err(CoreError::PluginSecretInvalidInput {
            detail: format!(
                "Plugin secret key must be between 1 and {MAX_PLUGIN_SECRET_KEY_BYTES} ASCII characters."
            ),
        });
    }
    let first = bytes[0];
    if !(first.is_ascii_lowercase() || first.is_ascii_digit()) {
        return Err(CoreError::PluginSecretInvalidInput {
            detail: "Plugin secret key must start with a lowercase ASCII letter or digit."
                .to_owned(),
        });
    }
    if key.contains("..")
        || !bytes.iter().all(|byte| {
            byte.is_ascii_lowercase()
                || byte.is_ascii_digit()
                || matches!(*byte, b'.' | b'_' | b'-')
        })
    {
        return Err(CoreError::PluginSecretInvalidInput {
            detail: "Plugin secret key may only contain lowercase ASCII letters, digits, dots, underscores, and hyphens (no '..').".to_owned(),
        });
    }
    Ok(())
}

/// Encodes a vault key into a colon-free token (`id_<10-char-base62>` or `path_<32-hex>`).
fn encode_vault_scope_token(vault_key: &str) -> String {
    if vault_key.len() == 10 && vault_key.bytes().all(|byte| byte.is_ascii_alphanumeric()) {
        format!("id_{vault_key}")
    } else {
        let digest = sha256_hex(vault_key.as_bytes());
        let short = digest.get(..32).unwrap_or(digest.as_str());
        format!("path_{short}")
    }
}

/// Formats a sanitized warning when plugin secret deletion failed against a locked keyring.
fn format_plugin_clear_unavailable_reason(detail: &str) -> String {
    let cleaned = sanitize_single_line_label(detail, 120);
    let text = if cleaned.is_empty() {
        "OS keyring is unavailable or locked; stored OS plugin secret could not be deleted. Session cache was cleared.".to_owned()
    } else {
        format!(
            "OS keyring is unavailable or locked ({cleaned}); stored OS plugin secret could not be deleted. Session cache was cleared."
        )
    };
    sanitize_single_line_label(&text, MAX_CREDENTIAL_FALLBACK_REASON_BYTES)
}

/// Formats a sanitized warning when the OS keyring rejected a plugin secret's size or format.
fn format_plugin_invalid_input_reason(detail: &str) -> String {
    let cleaned = sanitize_single_line_label(detail, 120);
    let text = if cleaned.is_empty() {
        "Plugin secret exceeds OS keyring storage limits. Kept in memory for this session only."
            .to_owned()
    } else {
        format!(
            "Plugin secret exceeds OS keyring storage limits ({cleaned}). Kept in memory for this session only."
        )
    };
    sanitize_single_line_label(&text, MAX_CREDENTIAL_FALLBACK_REASON_BYTES)
}

/// Formats a sanitized warning when the OS keyring is unavailable or locked for plugin secrets.
fn format_plugin_unavailable_reason(detail: &str) -> String {
    let cleaned = sanitize_single_line_label(detail, 120);
    let text = if cleaned.is_empty() {
        "OS keyring is unavailable or locked. Plugin secrets are kept in memory for this session only."
            .to_owned()
    } else {
        format!(
            "OS keyring is unavailable or locked ({cleaned}). Plugin secrets are kept in memory for this session only."
        )
    };
    sanitize_single_line_label(&text, MAX_CREDENTIAL_FALLBACK_REASON_BYTES)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plugin_secret_key_validation_rejects_traversal_colons_uppercase_and_control_bytes() {
        for valid in ["api_key", "oauth.refresh-token", "0token", "a"] {
            assert!(
                validate_plugin_secret_key(valid).is_ok(),
                "expected valid key `{valid}`"
            );
        }
        for invalid in [
            "",
            ".leading-dot",
            "-leading-dash",
            "_leading_underscore",
            "UpperCase",
            "other:plugin",
            "../other-plugin",
            "a..b",
            "a/b",
            "a\\b",
            "has space",
            "has\0null",
            "has\nnewline",
            &"a".repeat(MAX_PLUGIN_SECRET_KEY_BYTES + 1),
        ] {
            assert!(
                matches!(
                    validate_plugin_secret_key(invalid),
                    Err(CoreError::PluginSecretInvalidInput { .. })
                ),
                "expected key `{invalid:?}` to be rejected"
            );
        }
    }

    #[test]
    fn plugin_secret_account_key_is_injective_and_disjoint_across_plugins_scopes_and_webdav() {
        let key_a = build_plugin_secret_account_key(
            "plugin-a",
            "api_token",
            PluginSecretScope::Vault,
            Some("8pQr2mK4nV"),
        )
        .expect("plugin-a vault key");
        let key_b = build_plugin_secret_account_key(
            "plugin-b",
            "api_token",
            PluginSecretScope::Vault,
            Some("8pQr2mK4nV"),
        )
        .expect("plugin-b vault key");
        let key_device = build_plugin_secret_account_key(
            "plugin-a",
            "api_token",
            PluginSecretScope::Device,
            None,
        )
        .expect("plugin-a device key");

        assert_eq!(key_a, "v1:plugin:plugin-a:vault:id_8pQr2mK4nV:api_token");
        assert_eq!(key_b, "v1:plugin:plugin-b:vault:id_8pQr2mK4nV:api_token");
        assert_eq!(key_device, "v1:plugin:plugin-a:device:api_token");
        assert_ne!(key_a, key_b);
        assert_ne!(key_a, key_device);
        assert!(!key_a.starts_with("v1:webdav:"));
    }

    #[test]
    fn session_fallback_enforces_per_plugin_secret_limit() {
        let mut service = PluginSecretService::new();
        for index in 0..MAX_SESSION_SECRETS_PER_PLUGIN {
            let key = format!("secret-{index}");
            let secret = SecretString::new(format!("val-{index}")).expect("secret");
            let status = service
                .set_secret("alpha", &key, secret, PluginSecretScope::Device, None)
                .expect("store within limit");
            assert!(!status.persistent);
        }
        let overflow = service.set_secret(
            "alpha",
            "secret-overflow",
            SecretString::new("val-overflow").expect("secret"),
            PluginSecretScope::Device,
            None,
        );
        assert!(matches!(
            overflow,
            Err(CoreError::PluginSecretLimitExceeded {
                max_limit: MAX_SESSION_SECRETS_PER_PLUGIN
            })
        ));
        // Updating an existing key still succeeds at capacity.
        service
            .set_secret(
                "alpha",
                "secret-0",
                SecretString::new("updated").expect("secret"),
                PluginSecretScope::Device,
                None,
            )
            .expect("updating existing key must succeed");
    }

    #[test]
    fn locked_keyring_pending_deletes_enforce_bounded_capacity() {
        struct AlwaysLockedStore;
        impl HostSecretStore for AlwaysLockedStore {
            fn backend_name(&self) -> &'static str {
                "os:test:always_locked"
            }

            fn delete_secret(
                &self,
                _namespace: &str,
                _account_key: &str,
            ) -> Result<bool, HostSecretStoreError> {
                Err(HostSecretStoreError::Unavailable {
                    detail: "locked".to_owned(),
                })
            }

            fn get_secret(
                &self,
                _namespace: &str,
                _account_key: &str,
            ) -> Result<Option<SecretString>, HostSecretStoreError> {
                Err(HostSecretStoreError::Unavailable {
                    detail: "locked".to_owned(),
                })
            }

            fn set_secret(
                &self,
                _namespace: &str,
                _account_key: &str,
                _secret: &SecretString,
            ) -> Result<(), HostSecretStoreError> {
                Err(HostSecretStoreError::Unavailable {
                    detail: "locked".to_owned(),
                })
            }
        }

        let mut service = PluginSecretService::new();
        service.set_host_secret_store(Arc::new(AlwaysLockedStore));

        for index in 0..MAX_PENDING_PLUGIN_SECRET_DELETES {
            let key = format!("pending-{index}");
            service
                .delete_secret("alpha", &key, PluginSecretScope::Device, None)
                .expect("track pending delete within capacity");
        }
        // Re-deleting an already tracked key remains idempotent at capacity.
        service
            .delete_secret("alpha", "pending-0", PluginSecretScope::Device, None)
            .expect("duplicate pending delete stays idempotent");

        let overflow =
            service.delete_secret("alpha", "pending-overflow", PluginSecretScope::Device, None);
        assert!(matches!(
            overflow,
            Err(CoreError::PluginSecretLimitExceeded {
                max_limit: MAX_PENDING_PLUGIN_SECRET_DELETES
            })
        ));
    }

    #[test]
    fn off_lock_get_and_has_never_resurrect_stale_secret_after_concurrent_set_or_delete() {
        use std::sync::atomic::{AtomicBool, Ordering};

        struct InMemoryHostStore {
            entries: Mutex<BTreeMap<(String, String), SecretString>>,
            locked: AtomicBool,
        }

        impl InMemoryHostStore {
            fn new() -> Self {
                Self {
                    entries: Mutex::new(BTreeMap::new()),
                    locked: AtomicBool::new(false),
                }
            }

            fn seed(&self, account_key: &str, value: &str) {
                let mut guard = self.entries.lock().expect("entries lock");
                guard.insert(
                    (PLUGIN_SECRET_NAMESPACE.to_owned(), account_key.to_owned()),
                    SecretString::new(value).expect("valid secret"),
                );
            }
        }

        impl HostSecretStore for InMemoryHostStore {
            fn backend_name(&self) -> &'static str {
                "os:test:in_memory"
            }

            fn delete_secret(
                &self,
                namespace: &str,
                account_key: &str,
            ) -> Result<bool, HostSecretStoreError> {
                if self.locked.load(Ordering::SeqCst) {
                    return Err(HostSecretStoreError::Unavailable {
                        detail: "locked".to_owned(),
                    });
                }
                let mut guard = self.entries.lock().expect("entries lock");
                Ok(guard
                    .remove(&(namespace.to_owned(), account_key.to_owned()))
                    .is_some())
            }

            fn get_secret(
                &self,
                namespace: &str,
                account_key: &str,
            ) -> Result<Option<SecretString>, HostSecretStoreError> {
                if self.locked.load(Ordering::SeqCst) {
                    return Err(HostSecretStoreError::Unavailable {
                        detail: "locked".to_owned(),
                    });
                }
                let guard = self.entries.lock().expect("entries lock");
                Ok(guard
                    .get(&(namespace.to_owned(), account_key.to_owned()))
                    .cloned())
            }

            fn set_secret(
                &self,
                namespace: &str,
                account_key: &str,
                secret: &SecretString,
            ) -> Result<(), HostSecretStoreError> {
                if self.locked.load(Ordering::SeqCst) {
                    return Err(HostSecretStoreError::Unavailable {
                        detail: "locked".to_owned(),
                    });
                }
                let mut guard = self.entries.lock().expect("entries lock");
                guard.insert(
                    (namespace.to_owned(), account_key.to_owned()),
                    secret.clone(),
                );
                Ok(())
            }
        }

        let account_key =
            build_plugin_secret_account_key("alpha", "api_token", PluginSecretScope::Device, None)
                .expect("account key");

        // Case 1: prepare_get reads "OLD" off-lock while set_secret("NEW") commits concurrently.
        let store = Arc::new(InMemoryHostStore::new());
        store.seed(&account_key, "OLD");
        let mut service = PluginSecretService::new();
        service.set_host_secret_store(Arc::clone(&store) as Arc<dyn HostSecretStore>);

        let prepared_get = service
            .prepare_get("alpha", "api_token", PluginSecretScope::Device, None, None)
            .expect("prepare get");
        let prepared_has = service
            .prepare_has("alpha", "api_token", PluginSecretScope::Device, None, None)
            .expect("prepare has");
        let stale_get_outcome = prepared_get.execute_off_lock();
        let stale_has_outcome = prepared_has.execute_off_lock();

        let _ = service
            .set_secret(
                "alpha",
                "api_token",
                SecretString::new("NEW").expect("valid secret"),
                PluginSecretScope::Device,
                None,
            )
            .expect("concurrent set_secret(NEW)");

        let _ = service.finish_get(stale_get_outcome);
        let _ = service.finish_get(stale_has_outcome.inner);

        let fresh_prepared = service
            .prepare_get("alpha", "api_token", PluginSecretScope::Device, None, None)
            .expect("prepare fresh get");
        let (cached_after_set, _) = service.finish_get(fresh_prepared.execute_off_lock());
        assert_eq!(
            cached_after_set.as_ref().map(SecretString::expose_str),
            Some("NEW"),
            "stale finish_get/finish_has must never overwrite keyring_cache with OLD"
        );

        // Case 2: prepare_get reads "OLD" off-lock while delete_secret commits concurrently.
        service.wipe_in_memory_cache();
        store.seed(&account_key, "OLD");
        let prepared_before_delete = service
            .prepare_get("alpha", "api_token", PluginSecretScope::Device, None, None)
            .expect("prepare get before delete");
        let stale_delete_outcome = prepared_before_delete.execute_off_lock();

        let (deleted, _) = service
            .delete_secret("alpha", "api_token", PluginSecretScope::Device, None)
            .expect("concurrent delete_secret");
        assert!(deleted);

        let _ = service.finish_get(stale_delete_outcome);

        let after_delete = service
            .prepare_get("alpha", "api_token", PluginSecretScope::Device, None, None)
            .expect("prepare get after delete");
        let (cached_after_delete, _) = service.finish_get(after_delete.execute_off_lock());
        assert_eq!(
            cached_after_delete, None,
            "stale finish_get must never resurrect a deleted secret in keyring_cache"
        );
    }

    #[test]
    fn pending_delete_read_never_deletes_concurrent_set_secret_from_os_keyring() {
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

        struct TrackingHostStore {
            delete_calls: AtomicUsize,
            entries: Mutex<BTreeMap<(String, String), SecretString>>,
            locked: AtomicBool,
        }

        impl TrackingHostStore {
            fn new() -> Self {
                Self {
                    delete_calls: AtomicUsize::new(0),
                    entries: Mutex::new(BTreeMap::new()),
                    locked: AtomicBool::new(false),
                }
            }
        }

        impl HostSecretStore for TrackingHostStore {
            fn backend_name(&self) -> &'static str {
                "os:test:tracking"
            }

            fn delete_secret(
                &self,
                namespace: &str,
                account_key: &str,
            ) -> Result<bool, HostSecretStoreError> {
                self.delete_calls.fetch_add(1, Ordering::SeqCst);
                if self.locked.load(Ordering::SeqCst) {
                    return Err(HostSecretStoreError::Unavailable {
                        detail: "locked".to_owned(),
                    });
                }
                let mut guard = self.entries.lock().expect("entries lock");
                Ok(guard
                    .remove(&(namespace.to_owned(), account_key.to_owned()))
                    .is_some())
            }

            fn get_secret(
                &self,
                namespace: &str,
                account_key: &str,
            ) -> Result<Option<SecretString>, HostSecretStoreError> {
                if self.locked.load(Ordering::SeqCst) {
                    return Err(HostSecretStoreError::Unavailable {
                        detail: "locked".to_owned(),
                    });
                }
                let guard = self.entries.lock().expect("entries lock");
                Ok(guard
                    .get(&(namespace.to_owned(), account_key.to_owned()))
                    .cloned())
            }

            fn set_secret(
                &self,
                namespace: &str,
                account_key: &str,
                secret: &SecretString,
            ) -> Result<(), HostSecretStoreError> {
                if self.locked.load(Ordering::SeqCst) {
                    return Err(HostSecretStoreError::Unavailable {
                        detail: "locked".to_owned(),
                    });
                }
                let mut guard = self.entries.lock().expect("entries lock");
                guard.insert(
                    (namespace.to_owned(), account_key.to_owned()),
                    secret.clone(),
                );
                Ok(())
            }
        }

        let store = Arc::new(TrackingHostStore::new());
        let mut service = PluginSecretService::new();
        service.retry_cooldown = Duration::ZERO;
        service.set_host_secret_store(Arc::clone(&store) as Arc<dyn HostSecretStore>);

        let _ = service
            .set_secret(
                "alpha",
                "api_token",
                SecretString::new("OLD").expect("valid secret"),
                PluginSecretScope::Device,
                None,
            )
            .expect("store OLD");

        // Lock keyring and delete -> records pending_delete_keys entry.
        store.locked.store(true, Ordering::SeqCst);
        let _ = service
            .delete_secret("alpha", "api_token", PluginSecretScope::Device, None)
            .expect("record pending delete");
        let deletes_before_reads = store.delete_calls.load(Ordering::SeqCst);

        // Unlock keyring (with zero cooldown). Read calls must return Immediate(None/false)
        // without issuing destructive OS keyring deletes.
        store.locked.store(false, Ordering::SeqCst);
        let prepared_get = service
            .prepare_get("alpha", "api_token", PluginSecretScope::Device, None, None)
            .expect("prepare get while pending delete");
        let prepared_has = service
            .prepare_has("alpha", "api_token", PluginSecretScope::Device, None, None)
            .expect("prepare has while pending delete");

        // Concurrent set_secret("NEW") commits before off-lock read handles execute.
        let _ = service
            .set_secret(
                "alpha",
                "api_token",
                SecretString::new("NEW").expect("valid secret"),
                PluginSecretScope::Device,
                None,
            )
            .expect("concurrent set_secret(NEW)");

        let get_outcome = prepared_get.execute_off_lock();
        let has_outcome = prepared_has.execute_off_lock();
        let (get_val, _) = service.finish_get(get_outcome);
        let (has_val, _) = service.finish_get(has_outcome.inner);
        assert_eq!(get_val, None);
        assert_eq!(has_val, None);
        assert_eq!(
            store.delete_calls.load(Ordering::SeqCst),
            deletes_before_reads,
            "read-only prepare_get/prepare_has must never invoke OS keyring delete_secret"
        );

        let account_key =
            build_plugin_secret_account_key("alpha", "api_token", PluginSecretScope::Device, None)
                .expect("account key");
        let stored_in_keyring = store
            .get_secret(PLUGIN_SECRET_NAMESPACE, &account_key)
            .expect("read OS keyring");
        assert_eq!(
            stored_in_keyring.as_ref().map(SecretString::expose_str),
            Some("NEW"),
            "OS keyring must retain NEW secret untouched by concurrent read"
        );

        let final_get = service
            .prepare_get("alpha", "api_token", PluginSecretScope::Device, None, None)
            .expect("prepare final get");
        let (final_val, _) = service.finish_get(final_get.execute_off_lock());
        assert_eq!(
            final_val.as_ref().map(SecretString::expose_str),
            Some("NEW")
        );
    }
}
