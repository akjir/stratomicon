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
use std::sync::Arc;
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

/// Cached keyring lookup outcome for one injective plugin secret account key.
#[derive(Clone)]
enum CachedPluginSecret {
    Absent,
    Present(SecretString),
}

/// Internal service isolating per-plugin secrets behind [`HostSecretStore`] + bounded RAM fallback.
pub(crate) struct PluginSecretService {
    host_store: Option<Arc<dyn HostSecretStore>>,
    keyring_cache: BTreeMap<String, CachedPluginSecret>,
    last_unavailable: Option<(Instant, String)>,
    pending_delete_keys: BTreeSet<String>,
    plugin_fallback_reasons: BTreeMap<String, String>,
    retry_cooldown: Duration,
    session_fallback: BTreeMap<String, SecretString>,
    session_keys_by_plugin: BTreeMap<String, BTreeSet<String>>,
}

impl PluginSecretService {
    /// Creates a new plugin secret service without an OS keyring (RAM-only session mode).
    #[must_use]
    pub(crate) const fn new() -> Self {
        Self {
            host_store: None,
            keyring_cache: BTreeMap::new(),
            last_unavailable: None,
            pending_delete_keys: BTreeSet::new(),
            plugin_fallback_reasons: BTreeMap::new(),
            retry_cooldown: Duration::from_secs(OS_KEYRING_RETRY_COOLDOWN_SECS),
            session_fallback: BTreeMap::new(),
            session_keys_by_plugin: BTreeMap::new(),
        }
    }

    /// Installs (or replaces) the host OS keyring backend and clears prior cached state.
    pub(crate) fn set_host_secret_store(&mut self, store: Arc<dyn HostSecretStore>) {
        self.wipe_in_memory_cache();
        self.pending_delete_keys.clear();
        self.plugin_fallback_reasons.clear();
        self.last_unavailable = None;
        self.host_store = Some(store);
    }

    /// Deletes one secret owned by `plugin_id`, returning `true` if an entry was removed.
    pub(crate) fn delete_secret(
        &mut self,
        plugin_id: &str,
        key: &str,
        scope: PluginSecretScope,
        vault_key: Option<&str>,
    ) -> Result<(bool, CredentialStorageStatus), CoreError> {
        let account_key = build_plugin_secret_account_key(plugin_id, key, scope, vault_key)?;
        let removed_session = self.remove_session_entry(plugin_id, &account_key);
        let removed_cached = matches!(
            self.keyring_cache.remove(&account_key),
            Some(CachedPluginSecret::Present(_))
        );

        let Some(store) = self.host_store.clone() else {
            return Ok((
                removed_session || removed_cached,
                CredentialStorageStatus::session_memory(),
            ));
        };

        let removed_keyring = match store.delete_secret(PLUGIN_SECRET_NAMESPACE, &account_key) {
            Ok(deleted) => {
                self.pending_delete_keys.remove(&account_key);
                self.insert_cache_entry(account_key, CachedPluginSecret::Absent);
                self.clear_plugin_fallback_if_clean(plugin_id);
                self.last_unavailable = None;
                deleted
            }
            Err(HostSecretStoreError::NotFound) => {
                self.pending_delete_keys.remove(&account_key);
                self.insert_cache_entry(account_key, CachedPluginSecret::Absent);
                self.clear_plugin_fallback_if_clean(plugin_id);
                self.last_unavailable = None;
                false
            }
            Err(HostSecretStoreError::Unavailable { detail }) => {
                let reason = format_plugin_clear_unavailable_reason(&detail);
                if !self.pending_delete_keys.contains(&account_key)
                    && self.pending_delete_keys.len() >= MAX_PENDING_PLUGIN_SECRET_DELETES
                {
                    return Err(CoreError::PluginSecretLimitExceeded {
                        max_limit: MAX_PENDING_PLUGIN_SECRET_DELETES,
                    });
                }
                self.pending_delete_keys.insert(account_key);
                self.plugin_fallback_reasons
                    .insert(plugin_id.to_owned(), reason.clone());
                self.last_unavailable = Some((Instant::now(), reason));
                false
            }
            Err(HostSecretStoreError::InvalidInput { detail }) => {
                let reason = format_plugin_invalid_input_reason(&detail);
                self.plugin_fallback_reasons
                    .insert(plugin_id.to_owned(), reason);
                false
            }
        };

        let status = self.storage_status(plugin_id);
        Ok((removed_session || removed_cached || removed_keyring, status))
    }

    /// Reads one secret owned by `plugin_id`, returning `Ok(None)` when absent.
    pub(crate) fn get_secret(
        &mut self,
        plugin_id: &str,
        key: &str,
        scope: PluginSecretScope,
        vault_key: Option<&str>,
    ) -> Result<(Option<SecretString>, CredentialStorageStatus), CoreError> {
        let account_key = build_plugin_secret_account_key(plugin_id, key, scope, vault_key)?;
        if let Some(session_secret) = self.session_fallback.get(&account_key).cloned() {
            let status = self.storage_status(plugin_id);
            return Ok((Some(session_secret), status));
        }

        let Some(store) = self.host_store.clone() else {
            return Ok((None, CredentialStorageStatus::session_memory()));
        };

        if self.pending_delete_keys.contains(&account_key) {
            if self.can_probe_after_cooldown() {
                match store.delete_secret(PLUGIN_SECRET_NAMESPACE, &account_key) {
                    Ok(_) | Err(HostSecretStoreError::NotFound) => {
                        self.pending_delete_keys.remove(&account_key);
                        self.insert_cache_entry(account_key, CachedPluginSecret::Absent);
                        self.clear_plugin_fallback_if_clean(plugin_id);
                        self.last_unavailable = None;
                    }
                    Err(HostSecretStoreError::Unavailable { detail }) => {
                        let reason = format_plugin_clear_unavailable_reason(&detail);
                        self.plugin_fallback_reasons
                            .insert(plugin_id.to_owned(), reason.clone());
                        self.last_unavailable = Some((Instant::now(), reason));
                    }
                    Err(HostSecretStoreError::InvalidInput { detail }) => {
                        let reason = format_plugin_invalid_input_reason(&detail);
                        self.plugin_fallback_reasons
                            .insert(plugin_id.to_owned(), reason);
                    }
                }
            }
            let status = self.storage_status(plugin_id);
            return Ok((None, status));
        }

        if let Some(cached) = self.keyring_cache.get(&account_key) {
            let value = match cached {
                CachedPluginSecret::Absent => None,
                CachedPluginSecret::Present(secret) => Some(secret.clone()),
            };
            let status = self.storage_status(plugin_id);
            return Ok((value, status));
        }

        if !self.can_probe_after_cooldown() {
            let status = self.storage_status(plugin_id);
            return Ok((None, status));
        }

        let value = match store.get_secret(PLUGIN_SECRET_NAMESPACE, &account_key) {
            Ok(Some(raw_secret)) => {
                if let Some(validated) = SecretString::new(raw_secret.expose_str()) {
                    self.insert_cache_entry(
                        account_key,
                        CachedPluginSecret::Present(validated.clone()),
                    );
                    self.clear_plugin_fallback_if_clean(plugin_id);
                    self.last_unavailable = None;
                    Some(validated)
                } else {
                    self.insert_cache_entry(account_key, CachedPluginSecret::Absent);
                    self.plugin_fallback_reasons.insert(
                        plugin_id.to_owned(),
                        "Stored OS keyring plugin secret is invalid or oversized.".to_owned(),
                    );
                    None
                }
            }
            Ok(None) | Err(HostSecretStoreError::NotFound) => {
                self.insert_cache_entry(account_key, CachedPluginSecret::Absent);
                self.clear_plugin_fallback_if_clean(plugin_id);
                self.last_unavailable = None;
                None
            }
            Err(HostSecretStoreError::Unavailable { detail }) => {
                let reason = format_plugin_unavailable_reason(&detail);
                self.plugin_fallback_reasons
                    .insert(plugin_id.to_owned(), reason.clone());
                self.last_unavailable = Some((Instant::now(), reason));
                None
            }
            Err(HostSecretStoreError::InvalidInput { detail }) => {
                let reason = format_plugin_invalid_input_reason(&detail);
                self.plugin_fallback_reasons
                    .insert(plugin_id.to_owned(), reason);
                None
            }
        };

        let status = self.storage_status(plugin_id);
        Ok((value, status))
    }

    /// Checks whether a secret exists for `plugin_id` without exposing its value.
    pub(crate) fn has_secret(
        &mut self,
        plugin_id: &str,
        key: &str,
        scope: PluginSecretScope,
        vault_key: Option<&str>,
    ) -> Result<(bool, CredentialStorageStatus), CoreError> {
        let (secret, status) = self.get_secret(plugin_id, key, scope, vault_key)?;
        Ok((secret.is_some(), status))
    }

    /// Stores one validated secret strictly inside `plugin_id`'s isolated namespace, degrading
    /// explicitly to bounded zero-disk RAM fallback when the OS keyring is unavailable or rejects size.
    pub(crate) fn set_secret(
        &mut self,
        plugin_id: &str,
        key: &str,
        secret: SecretString,
        scope: PluginSecretScope,
        vault_key: Option<&str>,
    ) -> Result<CredentialStorageStatus, CoreError> {
        let account_key = build_plugin_secret_account_key(plugin_id, key, scope, vault_key)?;
        let Some(store) = self.host_store.clone() else {
            self.insert_session_entry(plugin_id, account_key, secret)?;
            return Ok(CredentialStorageStatus::session_memory());
        };

        match store.set_secret(PLUGIN_SECRET_NAMESPACE, &account_key, &secret) {
            Ok(()) => {
                let _ = self.remove_session_entry(plugin_id, &account_key);
                self.pending_delete_keys.remove(&account_key);
                self.insert_cache_entry(account_key, CachedPluginSecret::Present(secret));
                self.clear_plugin_fallback_if_clean(plugin_id);
                self.last_unavailable = None;
                Ok(CredentialStorageStatus::os_keyring())
            }
            Err(HostSecretStoreError::InvalidInput { detail }) => {
                let reason = format_plugin_invalid_input_reason(&detail);
                self.insert_session_entry(plugin_id, account_key.clone(), secret)?;
                self.pending_delete_keys.remove(&account_key);
                self.keyring_cache.remove(&account_key);
                self.plugin_fallback_reasons
                    .insert(plugin_id.to_owned(), reason.clone());
                Ok(CredentialStorageStatus::session_fallback(&reason))
            }
            Err(HostSecretStoreError::Unavailable { detail }) => {
                let reason = format_plugin_unavailable_reason(&detail);
                self.insert_session_entry(plugin_id, account_key.clone(), secret)?;
                self.pending_delete_keys.remove(&account_key);
                self.keyring_cache.remove(&account_key);
                self.plugin_fallback_reasons
                    .insert(plugin_id.to_owned(), reason.clone());
                self.last_unavailable = Some((Instant::now(), reason.clone()));
                Ok(CredentialStorageStatus::session_fallback(&reason))
            }
            Err(HostSecretStoreError::NotFound) => {
                let reason = format_plugin_unavailable_reason("keyring collection was not found");
                self.insert_session_entry(plugin_id, account_key.clone(), secret)?;
                self.pending_delete_keys.remove(&account_key);
                self.keyring_cache.remove(&account_key);
                self.plugin_fallback_reasons
                    .insert(plugin_id.to_owned(), reason.clone());
                self.last_unavailable = Some((Instant::now(), reason.clone()));
                Ok(CredentialStorageStatus::session_fallback(&reason))
            }
        }
    }

    /// Returns non-secret storage backend metadata for `plugin_id` without performing OS IPC.
    #[must_use]
    pub(crate) fn storage_status(&self, plugin_id: &str) -> CredentialStorageStatus {
        if self.host_store.is_none() {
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

    /// Clears and zeroes all in-memory plugin secret caches and RAM fallback entries.
    pub(crate) fn wipe_in_memory_cache(&mut self) {
        self.session_fallback.clear();
        self.session_keys_by_plugin.clear();
        self.keyring_cache.clear();
        self.pending_delete_keys.clear();
    }

    /// Returns `true` when enough time elapsed since the last global OS keyring failure.
    fn can_probe_after_cooldown(&self) -> bool {
        self.last_unavailable.as_ref().is_none_or(|(at, _)| {
            self.retry_cooldown.is_zero() || at.elapsed() >= self.retry_cooldown
        })
    }

    /// Clears `plugin_fallback_reasons` for `plugin_id` once it holds no active RAM fallback entries
    /// and no pending OS deletes.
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

    /// Inserts one bounded cache entry, evicting the oldest lexicographic entry if at capacity.
    fn insert_cache_entry(&mut self, account_key: String, entry: CachedPluginSecret) {
        if !self.keyring_cache.contains_key(&account_key)
            && self.keyring_cache.len() >= MAX_CACHED_PLUGIN_SECRETS
        {
            let _ = self.keyring_cache.pop_first();
        }
        self.keyring_cache.insert(account_key, entry);
    }

    /// Stores one entry in bounded RAM fallback, enforcing per-plugin and global limits.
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

    /// Removes one entry from RAM fallback and prunes empty per-plugin tracking sets.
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
}
