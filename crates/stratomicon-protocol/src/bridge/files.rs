// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Vault file discovery, routing, raw/binary file access, and sync rules on [`CoreBridge`].

use std::path::PathBuf;

use stratomicon_core::{
    if_none_match_matches, parse_single_byte_range, ByteRangeResult, ResolvedSyncRules,
    MAX_HTTP_RANGE_CHUNK_BYTES,
};

use crate::bridge::{CoreBridge, CoreBridgeError};
use crate::entities::IndexStatsDto;
use crate::files::{
    ConditionalBinaryResponse, FileHandlerPreferenceDto, MovedVaultFileDto, OpenedVaultFileDto,
    RawTextFileDetailDto, VaultBinaryFileDto, VaultFileEntryDto,
};

impl CoreBridge {
    /// Copies a `.nom` or non-`.nom` vault file to a new relative path inside the active vault.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, paths are unsafe, targets collide, or I/O fails.
    pub fn copy_vault_file(
        &self,
        source_relative_path: &str,
        target_relative_path: &str,
    ) -> Result<VaultFileEntryDto, CoreBridgeError> {
        let copied = {
            let mut core = self.lock_core()?;
            core.with_mutation_source(self.source, |api| {
                api.copy_vault_file(source_relative_path, target_relative_path)
            })?
        };
        Ok(VaultFileEntryDto::from(copied))
    }

    /// Permanently deletes a `.nom` or non-`.nom` vault file inside the active vault.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, the file is missing or unsafe, or deletion fails.
    pub fn delete_vault_file(&self, relative_path: &str) -> Result<IndexStatsDto, CoreBridgeError> {
        let stats = {
            let mut core = self.lock_core()?;
            core.with_mutation_source(self.source, |api| api.delete_vault_file(relative_path))?
        };
        Ok(IndexStatsDto::from(stats))
    }

    /// Resolves effective declarative sync rules for a relative vault file path.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the path is invalid or state locking fails.
    pub fn get_sync_rules_for(
        &self,
        relative_path: &str,
    ) -> Result<ResolvedSyncRules, CoreBridgeError> {
        let core = self.lock_core()?;
        Ok(core.get_sync_rules_for(relative_path)?)
    }

    /// Lists local file handling preferences for all known non-`.nom` extensions.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError::StateUnavailable`] if the internal state lock is poisoned.
    pub fn list_file_handlers(&self) -> Result<Vec<FileHandlerPreferenceDto>, CoreBridgeError> {
        let entries = {
            let core = self.lock_core()?;
            core.list_file_handlers()
        };
        Ok(entries
            .into_iter()
            .map(FileHandlerPreferenceDto::from)
            .collect())
    }

    /// Lists all non-hidden regular files (`.nom` and non-`.nom`) in the open vault.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open or file discovery fails.
    pub fn list_vault_files(&self) -> Result<Vec<VaultFileEntryDto>, CoreBridgeError> {
        let entries = {
            let core = self.lock_core()?;
            core.list_vault_files()?
        };
        Ok(entries.into_iter().map(VaultFileEntryDto::from).collect())
    }

    /// Moves or renames any file (`.nom` or non-`.nom`) inside the active vault.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, paths are unsafe, targets collide, or I/O fails.
    pub fn move_vault_file(
        &self,
        old_relative_path: &str,
        new_relative_path: &str,
    ) -> Result<MovedVaultFileDto, CoreBridgeError> {
        let moved = {
            let mut core = self.lock_core()?;
            core.with_mutation_source(self.source, |api| {
                api.move_vault_file(old_relative_path, new_relative_path)
            })?
        };
        Ok(MovedVaultFileDto::from(moved))
    }

    /// Classifies and opens any vault file (`.nom`, plugin-handled, raw UTF-8 text, or binary fallback).
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, the path is unsafe or missing, or reading fails.
    pub fn open_vault_file(
        &self,
        relative_path: &str,
        mime_type: Option<&str>,
    ) -> Result<OpenedVaultFileDto, CoreBridgeError> {
        let opened = {
            let core = self.lock_core()?;
            core.open_vault_file(relative_path, mime_type)?
        };
        Ok(OpenedVaultFileDto::from(opened))
    }

    /// Copies any vault file on behalf of an active plugin holding `file:write`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the plugin lacks `file:write` or copying fails.
    pub fn plugin_copy_vault_file(
        &self,
        plugin_id: &str,
        source_relative_path: &str,
        target_relative_path: &str,
    ) -> Result<VaultFileEntryDto, CoreBridgeError> {
        let copied = {
            let mut core = self.lock_core()?;
            core.with_mutation_source(self.source, |api| {
                api.plugin_copy_vault_file(plugin_id, source_relative_path, target_relative_path)
            })?
        };
        Ok(VaultFileEntryDto::from(copied))
    }

    /// Permanently deletes any vault file on behalf of an active plugin holding `file:write`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the plugin lacks `file:write` or deletion fails.
    pub fn plugin_delete_vault_file(
        &self,
        plugin_id: &str,
        relative_path: &str,
    ) -> Result<IndexStatsDto, CoreBridgeError> {
        let stats = {
            let mut core = self.lock_core()?;
            core.with_mutation_source(self.source, |api| {
                api.plugin_delete_vault_file(plugin_id, relative_path)
            })?
        };
        Ok(IndexStatsDto::from(stats))
    }

    /// Resolves effective declarative sync rules on behalf of `plugin_id` (`sync:rules`).
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the plugin lacks `sync:rules` or `relative_path` is invalid.
    pub fn plugin_get_sync_rules_for(
        &self,
        plugin_id: &str,
        relative_path: &str,
    ) -> Result<ResolvedSyncRules, CoreBridgeError> {
        let core = self.lock_core()?;
        Ok(core.plugin_get_sync_rules_for(plugin_id, relative_path)?)
    }

    /// Moves or renames any vault file on behalf of an active plugin holding `file:write`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the plugin lacks `file:write` or moving fails.
    pub fn plugin_move_vault_file(
        &self,
        plugin_id: &str,
        old_relative_path: &str,
        new_relative_path: &str,
    ) -> Result<MovedVaultFileDto, CoreBridgeError> {
        let moved = {
            let mut core = self.lock_core()?;
            core.with_mutation_source(self.source, |api| {
                api.plugin_move_vault_file(plugin_id, old_relative_path, new_relative_path)
            })?
        };
        Ok(MovedVaultFileDto::from(moved))
    }

    /// Reads a bounded vault file as base64 on behalf of `plugin_id` (`file:read`) off-lock.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the plugin lacks `file:read` or reading fails.
    pub fn plugin_read_vault_file_base64(
        &self,
        plugin_id: &str,
        relative_path: &str,
    ) -> Result<VaultBinaryFileDto, CoreBridgeError> {
        let handle = {
            let core = self.lock_core()?;
            core.plugin_resolve_vault_file_handle(plugin_id, relative_path)?
        };
        let file = handle.read_base64()?;
        Ok(VaultBinaryFileDto::from(file))
    }

    /// Writes a non-`.nom` UTF-8 plain-text file on behalf of `plugin_id` (`file:write`).
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the plugin lacks `file:write` or saving fails.
    pub fn plugin_save_raw_text_file(
        &self,
        plugin_id: &str,
        relative_path: &str,
        content: &str,
    ) -> Result<RawTextFileDetailDto, CoreBridgeError> {
        let saved = {
            let mut core = self.lock_core()?;
            core.with_mutation_source(self.source, |api| {
                api.plugin_save_raw_text_file(plugin_id, relative_path, content)
            })?
        };
        Ok(RawTextFileDetailDto::from(saved))
    }

    /// Reads a bounded vault file encoded as base64 off-lock for plugin previews.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, the file is missing, or size exceeds bounds.
    pub fn read_vault_file_base64(
        &self,
        relative_path: &str,
    ) -> Result<VaultBinaryFileDto, CoreBridgeError> {
        let handle = {
            let core = self.lock_core()?;
            core.resolve_vault_file_handle(relative_path)?
        };
        let file = handle.read_base64()?;
        Ok(VaultBinaryFileDto::from(file))
    }

    /// Reads raw bytes and MIME content type of a bounded vault file off-lock for protocol delivery.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, the file is missing, or size exceeds bounds.
    pub fn read_vault_file_bytes(
        &self,
        relative_path: &str,
    ) -> Result<(Vec<u8>, &'static str), CoreBridgeError> {
        let handle = {
            let core = self.lock_core()?;
            core.resolve_vault_file_handle(relative_path)?
        };
        let bytes = handle.read_bounded_bytes()?;
        Ok((bytes, handle.content_type()))
    }

    /// Reads a contained vault file off-lock with zero-read `304 Not Modified` and bounded HTTP
    /// `Range` (`206 Partial Content` / `416 Range Not Satisfiable`) support.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, the path is unsafe or missing, or I/O fails.
    pub fn read_vault_file_conditional(
        &self,
        relative_path: &str,
        if_none_match: Option<&str>,
        range_header: Option<&str>,
    ) -> Result<ConditionalBinaryResponse, CoreBridgeError> {
        let handle = {
            let core = self.lock_core()?;
            core.resolve_vault_file_handle(relative_path)?
        };
        let (etag, total_size) = handle.stat_etag()?;
        if if_none_match_matches(if_none_match, &etag) {
            return Ok(ConditionalBinaryResponse::NotModified { etag });
        }

        if let Some(raw_range) = range_header {
            let max_chunk = u64::try_from(MAX_HTTP_RANGE_CHUNK_BYTES).unwrap_or(2 * 1024 * 1024);
            match parse_single_byte_range(raw_range, total_size, max_chunk) {
                ByteRangeResult::Ignore => {}
                ByteRangeResult::Unsatisfiable => {
                    return Ok(ConditionalBinaryResponse::RangeNotSatisfiable { total_size });
                }
                ByteRangeResult::Satisfied { end, start } => {
                    let expected_len = usize::try_from(end.saturating_sub(start).saturating_add(1))
                        .unwrap_or(MAX_HTTP_RANGE_CHUNK_BYTES);
                    let body = handle.read_range(start, expected_len)?;
                    if body.is_empty() {
                        return Ok(ConditionalBinaryResponse::RangeNotSatisfiable { total_size });
                    }
                    let actual_end = start
                        .saturating_add(u64::try_from(body.len()).unwrap_or(1).saturating_sub(1));
                    return Ok(ConditionalBinaryResponse::Partial {
                        body,
                        content_type: handle.content_type(),
                        end: actual_end,
                        etag,
                        start,
                        total_size,
                    });
                }
            }
        }

        let body = handle.read_bounded_bytes()?;
        Ok(ConditionalBinaryResponse::Full {
            body,
            content_type: handle.content_type(),
            etag,
            supports_ranges: true,
        })
    }

    /// Resolves and verifies the canonical filesystem path of an existing vault file.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, the path is unsafe, or the file does not exist.
    pub fn resolve_vault_file_path(&self, relative_path: &str) -> Result<PathBuf, CoreBridgeError> {
        let core = self.lock_core()?;
        Ok(core.resolve_vault_file_path(relative_path)?)
    }

    /// Saves an unmodified plain-text non-`.nom` vault file atomically.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, path targets `.nom`, or disk persistence fails.
    pub fn save_raw_text_file(
        &self,
        relative_path: &str,
        content: &str,
    ) -> Result<RawTextFileDetailDto, CoreBridgeError> {
        let saved = {
            let mut core = self.lock_core()?;
            core.with_mutation_source(self.source, |api| {
                api.save_raw_text_file(relative_path, content)
            })?
        };
        Ok(RawTextFileDetailDto::from(saved))
    }

    /// Persists a local file handling override (`"external"`, `"none"`, `"plugin:<id>"`, or `"auto"`).
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when validation, persistence, or state locking fails.
    pub fn set_file_handler(
        &self,
        extension: &str,
        handler: &str,
    ) -> Result<Vec<FileHandlerPreferenceDto>, CoreBridgeError> {
        let entries = {
            let mut core = self.lock_core()?;
            core.with_mutation_source(self.source, |api| api.set_file_handler(extension, handler))?
        };
        Ok(entries
            .into_iter()
            .map(FileHandlerPreferenceDto::from)
            .collect())
    }
}
