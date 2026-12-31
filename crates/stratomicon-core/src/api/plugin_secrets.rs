// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Thin [`CoreApi`] facade for strictly isolated, host-permission-gated per-plugin secret
//! storage (`secrets:read` / `secrets:write`), supporting both synchronous calls and off-lock
//! `prepare_* -> execute_off_lock -> finish_*` OS keyring execution.

use stratomicon_plugin::PluginPermission;

use crate::api::CoreApi;
use crate::error::CoreError;
use crate::logging::{LogLevel, LogSource, LogSubsystem};
use crate::secret_store::{CredentialStorageStatus, SecretString};
use crate::services::{
    EventLogSink, PluginSecretDeleteOutcome, PluginSecretGetOutcome, PluginSecretHasOutcome,
    PluginSecretScope, PluginSecretSetOutcome, PreparedPluginSecretDelete, PreparedPluginSecretGet,
    PreparedPluginSecretHas, PreparedPluginSecretSet,
};

impl CoreApi {
    /// Commits an off-lock plugin secret deletion after re-verifying `secrets:write` and
    /// `vault_epoch` (for `Vault` scope), updating RAM cache/fallback and emitting lazy audit logs.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::Plugin`] when permission was revoked mid-flight,
    /// [`CoreError::StaleVaultEpoch`] when the active vault changed mid-flight, or
    /// [`CoreError::PluginSecretLimitExceeded`] when deferred delete tracking is full.
    pub fn finish_plugin_secret_delete(
        &mut self,
        outcome: PluginSecretDeleteOutcome,
    ) -> Result<bool, CoreError> {
        let plugin_id = outcome.plugin_id.clone();
        let scope = outcome.scope;
        self.require_secret_host_permission(&plugin_id, PluginPermission::SecretsWrite, "delete")?;
        self.verify_plugin_secret_epoch(scope, outcome.expected_vault_epoch)?;
        let (deleted, status) = self.plugin_secrets.finish_delete(outcome)?;
        self.log_plugin_secret_fallback_if_active(&plugin_id, scope, &status, "delete");
        self.log_plugin_secret_audit(&plugin_id, scope, "plugin.secrets.delete", deleted);
        Ok(deleted)
    }

    /// Commits an off-lock plugin secret lookup after re-verifying `secrets:read` and
    /// `vault_epoch` (for `Vault` scope), registering returned secrets for redaction and emitting
    /// lazy fallback diagnostics.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::Plugin`] when permission was revoked mid-flight or
    /// [`CoreError::StaleVaultEpoch`] when the active vault changed mid-flight.
    pub fn finish_plugin_secret_get(
        &mut self,
        outcome: PluginSecretGetOutcome,
    ) -> Result<Option<SecretString>, CoreError> {
        let plugin_id = outcome.plugin_id.clone();
        let scope = outcome.scope;
        self.require_secret_host_permission(&plugin_id, PluginPermission::SecretsRead, "get")?;
        self.verify_plugin_secret_epoch(scope, outcome.expected_vault_epoch)?;
        let (secret, status) = self.plugin_secrets.finish_get(outcome);
        if let Some(ref value) = secret {
            self.logging.register_secret(value.expose_str());
        }
        self.log_plugin_secret_fallback_if_active(&plugin_id, scope, &status, "get");
        Ok(secret)
    }

    /// Commits an off-lock plugin secret existence check after re-verifying `secrets:read` and
    /// `vault_epoch` (for `Vault` scope).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::Plugin`] when permission was revoked mid-flight or
    /// [`CoreError::StaleVaultEpoch`] when the active vault changed mid-flight.
    pub fn finish_plugin_secret_has(
        &mut self,
        outcome: PluginSecretHasOutcome,
    ) -> Result<bool, CoreError> {
        let plugin_id = outcome.inner.plugin_id.clone();
        let scope = outcome.inner.scope;
        self.require_secret_host_permission(&plugin_id, PluginPermission::SecretsRead, "has")?;
        self.verify_plugin_secret_epoch(scope, outcome.inner.expected_vault_epoch)?;
        let (secret, status) = self.plugin_secrets.finish_get(outcome.inner);
        if let Some(ref value) = secret {
            self.logging.register_secret(value.expose_str());
        }
        self.log_plugin_secret_fallback_if_active(&plugin_id, scope, &status, "has");
        Ok(secret.is_some())
    }

    /// Commits an off-lock plugin secret write after re-verifying `secrets:write` and
    /// `vault_epoch` (for `Vault` scope), registering the secret for redaction, updating RAM
    /// cache/fallback, and emitting lazy audit and fallback logs.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::Plugin`] when permission was revoked mid-flight,
    /// [`CoreError::StaleVaultEpoch`] when the active vault changed mid-flight, or
    /// [`CoreError::PluginSecretLimitExceeded`] when RAM fallback capacity is exhausted.
    pub fn finish_plugin_secret_set(
        &mut self,
        outcome: PluginSecretSetOutcome,
    ) -> Result<(), CoreError> {
        let plugin_id = outcome.plugin_id.clone();
        let scope = outcome.scope;
        self.require_secret_host_permission(&plugin_id, PluginPermission::SecretsWrite, "set")?;
        self.verify_plugin_secret_epoch(scope, outcome.expected_vault_epoch)?;
        self.logging.register_secret(outcome.secret.expose_str());
        let status = self.plugin_secrets.finish_set(outcome)?;
        self.log_plugin_secret_fallback_if_active(&plugin_id, scope, &status, "set");
        self.log_plugin_secret_audit(&plugin_id, scope, "plugin.secrets.set", status.persistent);
        Ok(())
    }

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
        let prepared = self.prepare_plugin_secret_delete(plugin_id, key, scope)?;
        let outcome = prepared.execute_off_lock();
        self.finish_plugin_secret_delete(outcome)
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
        let prepared = self.prepare_plugin_secret_get(plugin_id, key, scope)?;
        let outcome = prepared.execute_off_lock();
        self.finish_plugin_secret_get(outcome)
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
        let prepared = self.prepare_plugin_secret_has(plugin_id, key, scope)?;
        let outcome = prepared.execute_off_lock();
        self.finish_plugin_secret_has(outcome)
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
            if let Err(error) = self
                .plugins
                .require_host_permission(plugin_id, PluginPermission::SecretsWrite)
            {
                let _ = self.logging.record_readonly_lazy(
                    LogLevel::Warn,
                    LogSubsystem::Plugin,
                    "plugin.secrets.permission_denied",
                    Some(error.public_message()),
                    |fields| {
                        fields.insert("error_code".to_owned(), error.code().to_owned());
                        fields.insert("operation".to_owned(), "status".to_owned());
                        fields.insert(
                            "permission".to_owned(),
                            PluginPermission::SecretsWrite.as_str().to_owned(),
                        );
                        fields.insert("plugin_id".to_owned(), plugin_id.to_owned());
                    },
                );
                return Err(error);
            }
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
        self.require_secret_host_permission(plugin_id, PluginPermission::SecretsWrite, "set")?;
        let secret = SecretString::new(value).ok_or_else(|| CoreError::PluginSecretInvalidInput {
            detail: "Plugin secret value must be non-empty, at most 4096 bytes, and contain no NUL/CR/LF bytes.".to_owned(),
        })?;
        let prepared = self.prepare_plugin_secret_set(plugin_id, key, &secret, scope)?;
        let outcome = prepared.execute_off_lock();
        self.finish_plugin_secret_set(outcome)?;
        Ok(self.plugin_secrets.storage_status(plugin_id))
    }

    /// Validates `secrets:write` permission, key syntax, and vault scope to prepare an off-lock
    /// OS keyring deletion handle.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::Plugin`], [`CoreError::PluginSecretInvalidInput`], or
    /// [`CoreError::VaultNotOpen`].
    pub fn prepare_plugin_secret_delete(
        &mut self,
        plugin_id: &str,
        key: &str,
        scope: PluginSecretScope,
    ) -> Result<PreparedPluginSecretDelete, CoreError> {
        self.require_secret_host_permission(plugin_id, PluginPermission::SecretsWrite, "delete")?;
        let vault_key = self.resolve_plugin_secret_vault_key(scope)?;
        let expected_epoch = (scope == PluginSecretScope::Vault).then(|| self.vault_epoch());
        self.plugin_secrets.prepare_delete(
            plugin_id,
            key,
            scope,
            vault_key.as_deref(),
            expected_epoch,
        )
    }

    /// Validates `secrets:read` permission, key syntax, and vault scope to prepare an off-lock
    /// OS keyring lookup handle.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::Plugin`], [`CoreError::PluginSecretInvalidInput`], or
    /// [`CoreError::VaultNotOpen`].
    pub fn prepare_plugin_secret_get(
        &mut self,
        plugin_id: &str,
        key: &str,
        scope: PluginSecretScope,
    ) -> Result<PreparedPluginSecretGet, CoreError> {
        self.require_secret_host_permission(plugin_id, PluginPermission::SecretsRead, "get")?;
        let vault_key = self.resolve_plugin_secret_vault_key(scope)?;
        let expected_epoch = (scope == PluginSecretScope::Vault).then(|| self.vault_epoch());
        self.plugin_secrets
            .prepare_get(plugin_id, key, scope, vault_key.as_deref(), expected_epoch)
    }

    /// Validates `secrets:read` permission, key syntax, and vault scope to prepare an off-lock
    /// OS keyring existence probe handle.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::Plugin`], [`CoreError::PluginSecretInvalidInput`], or
    /// [`CoreError::VaultNotOpen`].
    pub fn prepare_plugin_secret_has(
        &mut self,
        plugin_id: &str,
        key: &str,
        scope: PluginSecretScope,
    ) -> Result<PreparedPluginSecretHas, CoreError> {
        self.require_secret_host_permission(plugin_id, PluginPermission::SecretsRead, "has")?;
        let vault_key = self.resolve_plugin_secret_vault_key(scope)?;
        let expected_epoch = (scope == PluginSecretScope::Vault).then(|| self.vault_epoch());
        self.plugin_secrets
            .prepare_has(plugin_id, key, scope, vault_key.as_deref(), expected_epoch)
    }

    /// Validates `secrets:write` permission, key syntax, and vault scope, registers `value` with
    /// `LogStore` redaction, and returns an off-lock OS keyring write handle.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::Plugin`], [`CoreError::PluginSecretInvalidInput`], or
    /// [`CoreError::VaultNotOpen`].
    pub fn prepare_plugin_secret_set(
        &mut self,
        plugin_id: &str,
        key: &str,
        value: &SecretString,
        scope: PluginSecretScope,
    ) -> Result<PreparedPluginSecretSet, CoreError> {
        self.require_secret_host_permission(plugin_id, PluginPermission::SecretsWrite, "set")?;
        self.logging.register_secret(value.expose_str());
        let vault_key = self.resolve_plugin_secret_vault_key(scope)?;
        let expected_epoch = (scope == PluginSecretScope::Vault).then(|| self.vault_epoch());
        self.plugin_secrets.prepare_set(
            plugin_id,
            key,
            value.clone(),
            scope,
            vault_key.as_deref(),
            expected_epoch,
        )
    }

    /// Verifies `permission` for `plugin_id` and records a lazy `WARN plugin.secrets.permission_denied`
    /// entry broadcasting `CoreEvent::LogsUpdated` on denial.
    fn require_secret_host_permission(
        &mut self,
        plugin_id: &str,
        permission: PluginPermission,
        operation: &str,
    ) -> Result<(), CoreError> {
        match self.plugins.require_host_permission(plugin_id, permission) {
            Ok(()) => Ok(()),
            Err(error) => {
                let vault_epoch = self.vault_session.vault_epoch();
                let mut sink = EventLogSink::new(
                    &mut self.events,
                    self.logging.store_mut(),
                    vault_epoch,
                    self.active_source,
                );
                sink.record_log_lazy(
                    LogLevel::Warn,
                    &LogSource::CoreSubsystem(LogSubsystem::Plugin),
                    "plugin.secrets.permission_denied",
                    Some(error.public_message()),
                    |fields| {
                        fields.insert("error_code".to_owned(), error.code().to_owned());
                        fields.insert("operation".to_owned(), operation.to_owned());
                        fields.insert("permission".to_owned(), permission.as_str().to_owned());
                        fields.insert("plugin_id".to_owned(), plugin_id.to_owned());
                    },
                );
                Err(error)
            }
        }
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

    /// Verifies that `Vault`-scoped off-lock secret operations still belong to the active vault epoch.
    fn verify_plugin_secret_epoch(
        &self,
        scope: PluginSecretScope,
        expected_vault_epoch: Option<u64>,
    ) -> Result<(), CoreError> {
        if scope == PluginSecretScope::Vault && expected_vault_epoch != Some(self.vault_epoch()) {
            return Err(CoreError::StaleVaultEpoch);
        }
        Ok(())
    }

    /// Records a metadata-only lazy audit log entry for plugin secret mutations (never logs
    /// values or keys) and broadcasts [`crate::CoreEvent::LogsUpdated`].
    fn log_plugin_secret_audit(
        &mut self,
        plugin_id: &str,
        scope: PluginSecretScope,
        event_name: &str,
        outcome_flag: bool,
    ) {
        let vault_epoch = self.vault_session.vault_epoch();
        let mut sink = EventLogSink::new(
            &mut self.events,
            self.logging.store_mut(),
            vault_epoch,
            self.active_source,
        );
        sink.record_log_lazy(
            LogLevel::Info,
            &LogSource::CoreSubsystem(LogSubsystem::Plugin),
            event_name,
            None,
            |fields| {
                fields.insert("outcome".to_owned(), outcome_flag.to_string());
                fields.insert("plugin_id".to_owned(), plugin_id.to_owned());
                fields.insert("scope".to_owned(), scope.as_str().to_owned());
            },
        );
    }

    /// Emits a lazy sanitized warning when plugin secret storage degraded to zero-disk RAM
    /// fallback and broadcasts [`crate::CoreEvent::LogsUpdated`].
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
        let vault_epoch = self.vault_session.vault_epoch();
        let mut sink = EventLogSink::new(
            &mut self.events,
            self.logging.store_mut(),
            vault_epoch,
            self.active_source,
        );
        sink.record_log_lazy(
            LogLevel::Warn,
            &LogSource::CoreSubsystem(LogSubsystem::Plugin),
            "plugin.secrets.keyring_fallback",
            status.fallback_reason.as_deref(),
            |fields| {
                fields.insert("backend".to_owned(), status.backend.as_str().to_owned());
                fields.insert("operation".to_owned(), operation.to_owned());
                fields.insert("plugin_id".to_owned(), plugin_id.to_owned());
                fields.insert("scope".to_owned(), scope.as_str().to_owned());
            },
        );
    }
}
