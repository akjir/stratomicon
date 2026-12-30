// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Thin [`CoreApi`] facade for strictly isolated, host-permission-gated per-plugin secret
//! storage (`secrets:read` / `secrets:write`).

use std::collections::BTreeMap;

use stratomicon_plugin::PluginPermission;

use crate::api::CoreApi;
use crate::error::CoreError;
use crate::logging::{LogLevel, LogSource, LogSubsystem};
use crate::secret_store::{CredentialStorageStatus, SecretString};
use crate::services::PluginSecretScope;

impl CoreApi {
    /// Deletes a secret strictly within `plugin_id`'s isolated namespace, requiring active status
    /// and approved host permission `secrets:write`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::Plugin`] when inactive or lacking approved `secrets:write`,
    /// [`CoreError::PluginSecretInvalidInput`] on invalid key syntax, or [`CoreError::VaultNotOpen`]
    /// when `scope == PluginSecretScope::Vault` without an open vault.
    pub fn plugin_delete_secret(
        &mut self,
        plugin_id: &str,
        key: &str,
        scope: PluginSecretScope,
    ) -> Result<bool, CoreError> {
        self.plugins
            .require_host_permission(plugin_id, PluginPermission::SecretsWrite)?;
        let vault_key = self.resolve_plugin_secret_vault_key(scope)?;
        let (deleted, status) =
            self.plugin_secrets
                .delete_secret(plugin_id, key, scope, vault_key.as_deref())?;
        self.log_plugin_secret_fallback_if_active(plugin_id, scope, &status, "delete");
        self.log_plugin_secret_audit(plugin_id, scope, "plugin.secrets.delete", deleted);
        Ok(deleted)
    }

    /// Reads a secret strictly within `plugin_id`'s isolated namespace, requiring active status
    /// and approved host permission `secrets:read`. Registers returned values with `LogStore`
    /// redaction so plugins cannot accidentally leak secrets into logs.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::Plugin`] when inactive or lacking approved `secrets:read`,
    /// [`CoreError::PluginSecretInvalidInput`] on invalid key syntax, or [`CoreError::VaultNotOpen`]
    /// when `scope == PluginSecretScope::Vault` without an open vault.
    pub fn plugin_get_secret(
        &mut self,
        plugin_id: &str,
        key: &str,
        scope: PluginSecretScope,
    ) -> Result<Option<SecretString>, CoreError> {
        self.plugins
            .require_host_permission(plugin_id, PluginPermission::SecretsRead)?;
        let vault_key = self.resolve_plugin_secret_vault_key(scope)?;
        let (secret, status) =
            self.plugin_secrets
                .get_secret(plugin_id, key, scope, vault_key.as_deref())?;
        if let Some(ref value) = secret {
            self.logging.store_mut().register_secret(value.expose_str());
        }
        self.log_plugin_secret_fallback_if_active(plugin_id, scope, &status, "get");
        Ok(secret)
    }

    /// Checks whether a secret exists strictly within `plugin_id`'s isolated namespace without
    /// returning secret bytes, requiring active status and approved host permission `secrets:read`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::Plugin`] when inactive or lacking approved `secrets:read`,
    /// [`CoreError::PluginSecretInvalidInput`] on invalid key syntax, or [`CoreError::VaultNotOpen`]
    /// when `scope == PluginSecretScope::Vault` without an open vault.
    pub fn plugin_has_secret(
        &mut self,
        plugin_id: &str,
        key: &str,
        scope: PluginSecretScope,
    ) -> Result<bool, CoreError> {
        self.plugins
            .require_host_permission(plugin_id, PluginPermission::SecretsRead)?;
        let vault_key = self.resolve_plugin_secret_vault_key(scope)?;
        let (exists, status) =
            self.plugin_secrets
                .has_secret(plugin_id, key, scope, vault_key.as_deref())?;
        self.log_plugin_secret_fallback_if_active(plugin_id, scope, &status, "has");
        Ok(exists)
    }

    /// Returns non-secret storage backend and fallback metadata for `plugin_id` without performing
    /// OS IPC, requiring active status and either approved `secrets:read` or `secrets:write`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::Plugin`] when inactive or lacking approved `secrets:read`/`secrets:write`,
    /// or [`CoreError::VaultNotOpen`] when `scope == PluginSecretScope::Vault` without an open vault.
    pub fn plugin_secret_storage_status(
        &self,
        plugin_id: &str,
        scope: PluginSecretScope,
    ) -> Result<CredentialStorageStatus, CoreError> {
        let can_read = self
            .plugins
            .require_host_permission(plugin_id, PluginPermission::SecretsRead);
        if can_read.is_err() {
            self.plugins
                .require_host_permission(plugin_id, PluginPermission::SecretsWrite)?;
        }
        let _ = self.resolve_plugin_secret_vault_key(scope)?;
        Ok(self.plugin_secrets.storage_status(plugin_id))
    }

    /// Stores a secret strictly within `plugin_id`'s isolated namespace, requiring active status
    /// and approved host permission `secrets:write`, and registering the value with `LogStore`
    /// redaction before persisting.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::Plugin`] when inactive or lacking approved `secrets:write`,
    /// [`CoreError::PluginSecretInvalidInput`] on invalid key or empty/oversized/control-byte value,
    /// [`CoreError::PluginSecretLimitExceeded`] when RAM fallback capacity is exhausted, or
    /// [`CoreError::VaultNotOpen`] when `scope == PluginSecretScope::Vault` without an open vault.
    pub fn plugin_set_secret(
        &mut self,
        plugin_id: &str,
        key: &str,
        value: &str,
        scope: PluginSecretScope,
    ) -> Result<CredentialStorageStatus, CoreError> {
        self.plugins
            .require_host_permission(plugin_id, PluginPermission::SecretsWrite)?;
        let secret = SecretString::new(value).ok_or_else(|| CoreError::PluginSecretInvalidInput {
            detail: "Plugin secret value must be non-empty, at most 4096 bytes, and contain no NUL/CR/LF bytes.".to_owned(),
        })?;
        self.logging
            .store_mut()
            .register_secret(secret.expose_str());
        let vault_key = self.resolve_plugin_secret_vault_key(scope)?;
        let status =
            self.plugin_secrets
                .set_secret(plugin_id, key, secret, scope, vault_key.as_deref())?;
        self.log_plugin_secret_fallback_if_active(plugin_id, scope, &status, "set");
        self.log_plugin_secret_audit(plugin_id, scope, "plugin.secrets.set", status.persistent);
        Ok(status)
    }

    /// Resolves the vault credential lookup key when `scope == PluginSecretScope::Vault`.
    fn resolve_plugin_secret_vault_key(
        &self,
        scope: PluginSecretScope,
    ) -> Result<Option<String>, CoreError> {
        match scope {
            PluginSecretScope::Device => Ok(None),
            PluginSecretScope::Vault => Ok(Some(self.active_vault_credential_key()?)),
        }
    }

    /// Records a metadata-only audit log entry for plugin secret mutations (never logs values/keys).
    fn log_plugin_secret_audit(
        &mut self,
        plugin_id: &str,
        scope: PluginSecretScope,
        event_name: &str,
        outcome_flag: bool,
    ) {
        let mut fields = BTreeMap::new();
        fields.insert("outcome".to_owned(), outcome_flag.to_string());
        fields.insert("plugin_id".to_owned(), plugin_id.to_owned());
        fields.insert("scope".to_owned(), scope.as_str().to_owned());
        let _ = self.logging.store_mut().record(
            LogLevel::Info,
            &LogSource::CoreSubsystem(LogSubsystem::Plugin),
            event_name,
            &fields,
            None,
        );
    }

    /// Emits a sanitized warning when plugin secret storage degraded to zero-disk RAM fallback.
    fn log_plugin_secret_fallback_if_active(
        &mut self,
        plugin_id: &str,
        scope: PluginSecretScope,
        status: &CredentialStorageStatus,
        operation: &str,
    ) {
        if !status.fallback_active {
            return;
        }
        let mut fields = BTreeMap::new();
        fields.insert("backend".to_owned(), status.backend.as_str().to_owned());
        fields.insert("operation".to_owned(), operation.to_owned());
        fields.insert("plugin_id".to_owned(), plugin_id.to_owned());
        fields.insert("scope".to_owned(), scope.as_str().to_owned());
        let _ = self.logging.store_mut().record(
            LogLevel::Warn,
            &LogSource::CoreSubsystem(LogSubsystem::Plugin),
            "plugin.secrets.keyring_fallback",
            &fields,
            status.fallback_reason.as_deref(),
        );
    }
}
