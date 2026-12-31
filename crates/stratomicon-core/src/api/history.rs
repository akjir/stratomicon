// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Thin [`CoreApi`] facade for local device-only document version history (`list_document_history`,
//! `get_history_snapshot`, `restore_document_version`, `purge_document_history`, and
//! `purge_vault_history`).

use stratomicon_library::is_valid_entity_id;

use crate::api::CoreApi;
use crate::error::CoreError;
use crate::history::{
    HistoryDocumentTarget, HistoryListRequest, HistoryListResult, HistoryPurgeResult,
    HistoryRestoreRequest, HistoryRestoreResult, HistorySnapshot, DEFAULT_HISTORY_LIST_LIMIT,
    MAX_HISTORY_LIST_LIMIT,
};
use crate::logging::{LogLevel, LogSource, LogSubsystem};
use crate::mutation::MutationOrigin;
use crate::runtime::RelativeVaultPath;
use crate::services::{DocumentService, EventLogSink};

impl CoreApi {
    /// Reads one captured local version history snapshot by `entry_id`, verifying SHA-256 integrity.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::VaultNotOpen`], [`CoreError::HistoryInvalidInput`],
    /// [`CoreError::HistoryEntryNotFound`], [`CoreError::HistorySnapshotCorrupt`], or [`CoreError::Io`].
    pub fn get_history_snapshot(&self, entry_id: &str) -> Result<HistorySnapshot, CoreError> {
        let open_vault = self.vault_session.open_vault_ref()?;
        let result = open_vault
            .history()
            .get_snapshot_with_exclusions(entry_id, open_vault.files().exclusions());
        if matches!(result, Err(CoreError::HistorySnapshotCorrupt)) {
            let _ = self.logging.record_readonly_lazy(
                LogLevel::Warn,
                LogSubsystem::Core,
                "history.snapshot_corrupt",
                Some("Local version history snapshot failed integrity verification."),
                |fields| {
                    fields.insert("entry_id".to_owned(), entry_id.to_owned());
                },
            );
        }
        result
    }

    /// Lists local version history entries matching optional `entity_id`, `relative_path`, and
    /// `change_group_id` filters, sorted newest-first.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::VaultNotOpen`], [`CoreError::HistoryInvalidInput`],
    /// [`CoreError::InvalidRelativeVaultPath`], or [`CoreError::Io`].
    pub fn list_document_history(
        &self,
        request: &HistoryListRequest,
    ) -> Result<HistoryListResult, CoreError> {
        let open_vault = self.vault_session.open_vault_ref()?;
        let normalized_entity_id = normalize_optional_entity_id(request.entity_id.as_deref())?;
        let normalized_path = match request.relative_path.as_deref() {
            Some(raw) if !raw.trim().is_empty() => {
                let parsed = RelativeVaultPath::parse(raw)?;
                open_vault
                    .files()
                    .ensure_file_not_excluded(parsed.as_str())?;
                Some(parsed.as_str().to_owned())
            }
            _ => None,
        };
        let normalized_group_id =
            normalize_optional_change_group_id(request.change_group_id.as_deref())?;
        let limit = match request.limit {
            Some(0) => return Err(CoreError::HistoryInvalidInput),
            Some(value) if value > MAX_HISTORY_LIST_LIMIT => {
                return Err(CoreError::HistoryInvalidInput);
            }
            Some(value) => value,
            None => DEFAULT_HISTORY_LIST_LIMIT,
        };

        let policy = self.settings.history_retention_policy();
        let (entries, total_count, total_bytes) =
            open_vault.history().list_entries_with_exclusions(
                normalized_entity_id.as_deref(),
                normalized_path.as_deref(),
                normalized_group_id.as_deref(),
                limit,
                open_vault.files().exclusions(),
            )?;
        let truncated = total_count > entries.len();
        Ok(HistoryListResult {
            enabled: policy.enabled,
            entries,
            total_bytes,
            total_count,
            truncated,
        })
    }

    /// Permanently erases all local version history entries and unreferenced snapshot blobs for
    /// one document identified by `entity_id` and/or `relative_path`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::VaultNotOpen`], [`CoreError::HistoryInvalidInput`],
    /// [`CoreError::InvalidRelativeVaultPath`], or [`CoreError::Io`].
    pub fn purge_document_history(
        &mut self,
        target: &HistoryDocumentTarget,
    ) -> Result<HistoryPurgeResult, CoreError> {
        let normalized_entity_id = normalize_optional_entity_id(target.entity_id.as_deref())?;
        let normalized_path = match target.relative_path.as_deref() {
            Some(raw) if !raw.trim().is_empty() => {
                Some(RelativeVaultPath::parse(raw)?.as_str().to_owned())
            }
            _ => None,
        };
        if normalized_entity_id.is_none() && normalized_path.is_none() {
            return Err(CoreError::HistoryInvalidInput);
        }

        let vault_epoch = self.vault_session.vault_epoch();
        let active_source = self.active_source;
        let (result, logged_path) = {
            let open_vault = self.vault_session.open_vault_mut()?;
            if let Some(path) = normalized_path.as_deref() {
                open_vault.files().ensure_file_not_excluded(path)?;
            }
            let exclusions = open_vault.files().exclusions().clone();
            // If only entity_id was given and the entity is currently indexed, also include its
            // current path so legacy or unindexed entries at that path are purged cleanly.
            let expanded_path = match (&normalized_path, &normalized_entity_id) {
                (Some(path), _) => Some(path.clone()),
                (None, Some(entity_id)) => open_vault
                    .index()
                    .require_relative_path(entity_id)
                    .ok()
                    .map(|path| path.as_str().to_owned()),
                (None, None) => None,
            };
            let purged = open_vault.history_mut().purge_document_with_exclusions(
                normalized_entity_id.as_deref(),
                expanded_path.as_deref(),
                &exclusions,
            )?;
            (purged, expanded_path)
        };
        let mut sink = EventLogSink::new(
            &mut self.events,
            self.logging.store_mut(),
            vault_epoch,
            active_source,
        );
        sink.record_log_lazy(
            LogLevel::Info,
            &LogSource::CoreSubsystem(LogSubsystem::Core),
            "history.purge_document",
            None,
            |fields| {
                if let Some(entity_id) = &normalized_entity_id {
                    fields.insert("entity_id".to_owned(), entity_id.clone());
                }
                if let Some(path) = &logged_path {
                    fields.insert("path".to_owned(), path.clone());
                }
                fields.insert(
                    "deleted_entries".to_owned(),
                    result.deleted_entries.to_string(),
                );
                fields.insert("deleted_blobs".to_owned(), result.deleted_blobs.to_string());
                fields.insert(
                    "reclaimed_bytes".to_owned(),
                    result.reclaimed_bytes.to_string(),
                );
            },
        );
        Ok(result)
    }

    /// Permanently erases the entire local version history store under
    /// `<vault_root>/.stratomicon/history/` without touching vault `.nom` files or the index.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::VaultNotOpen`] or [`CoreError::Io`].
    pub fn purge_vault_history(&mut self) -> Result<HistoryPurgeResult, CoreError> {
        let vault_epoch = self.vault_session.vault_epoch();
        let active_source = self.active_source;
        let result = {
            let open_vault = self.vault_session.open_vault_mut()?;
            open_vault.history_mut().purge_vault()?
        };
        let mut sink = EventLogSink::new(
            &mut self.events,
            self.logging.store_mut(),
            vault_epoch,
            active_source,
        );
        sink.record_log_lazy(
            LogLevel::Info,
            &LogSource::CoreSubsystem(LogSubsystem::Core),
            "history.purge_vault",
            None,
            |fields| {
                fields.insert(
                    "deleted_entries".to_owned(),
                    result.deleted_entries.to_string(),
                );
                fields.insert("deleted_blobs".to_owned(), result.deleted_blobs.to_string());
                fields.insert(
                    "reclaimed_bytes".to_owned(),
                    result.reclaimed_bytes.to_string(),
                );
            },
        );
        Ok(result)
    }

    /// Restores a previously captured local version history snapshot through `MutationCoordinator`
    /// with mandatory OCC protection when the target exists and reversible pre-restore capture.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, the snapshot is missing/corrupt,
    /// `expected_revision` is invalid or stale ([`CoreError::RevisionConflict`]), validation fails,
    /// or disk persistence fails.
    pub fn restore_document_version(
        &mut self,
        request: &HistoryRestoreRequest,
    ) -> Result<HistoryRestoreResult, CoreError> {
        let origin = MutationOrigin::restore(self.active_source);
        let mut coordinator = self.mutation_coordinator(origin)?;
        DocumentService::restore_document_version(&mut coordinator, request)
    }
}

/// Validates an optional change group identifier (`cg-...`, safe ASCII, <= 64 bytes).
fn normalize_optional_change_group_id(raw: Option<&str>) -> Result<Option<String>, CoreError> {
    let Some(value) = raw else {
        return Ok(None);
    };
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.len() > 64
        || !trimmed
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    {
        return Err(CoreError::HistoryInvalidInput);
    }
    Ok(Some(trimmed.to_owned()))
}

/// Validates an optional 10-character Base62 `.nom` entity identifier.
fn normalize_optional_entity_id(raw: Option<&str>) -> Result<Option<String>, CoreError> {
    let Some(value) = raw else {
        return Ok(None);
    };
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if !is_valid_entity_id(trimmed) {
        return Err(CoreError::HistoryInvalidInput);
    }
    Ok(Some(trimmed.to_owned()))
}
