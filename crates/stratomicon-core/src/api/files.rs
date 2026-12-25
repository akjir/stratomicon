// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Thin [`CoreApi`] facade delegating vault file reads, dispatch, off-lock handles, and
//! `MutationCoordinator`-backed file mutations to [`DocumentService`] and [`QueryService`].

use std::path::PathBuf;

use stratomicon_plugin::{PluginPermission, ResolvedSyncRules};

use crate::api::CoreApi;
use crate::error::CoreError;
use crate::mutation::MutationOrigin;
use crate::nom::IndexStats;
use crate::revision::Revision;
use crate::runtime::RelativeVaultPath;
use crate::services::{DocumentService, QueryService, ResolvedVaultFileHandle};
use crate::storage::files::{
    MovedVaultFile, OpenedVaultFile, RawTextFileDetail, VaultBinaryFile, VaultFileEntry,
    VaultFileFilter, VaultFilePage,
};

impl CoreApi {
    /// Copies a `.nom` or non-`.nom` vault file to a new path inside the open vault without
    /// overwriting existing targets. Layer-1-valid `.nom` copies receive a fresh Base62 entity ID.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, either path is invalid or cross-kind, the source
    /// is missing or symlinked, the target already exists, or copying fails.
    pub fn copy_vault_file(
        &mut self,
        source_relative_path: &str,
        target_relative_path: &str,
    ) -> Result<VaultFileEntry, CoreError> {
        let tab_width = self.config.editor_format_options().tab_width;
        let origin = MutationOrigin::from_active_source(self.active_source);
        let mut coordinator = self.mutation_coordinator(origin)?;
        DocumentService::copy_vault_file(
            &mut coordinator,
            source_relative_path,
            target_relative_path,
            tab_width,
        )
    }

    /// Creates a new non-`.nom` UTF-8 plain-text file atomically inside the open vault without
    /// overwriting existing targets.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, the path targets `.nom` or is unsafe,
    /// the target already exists, bounds fail, or I/O fails.
    pub fn create_raw_text_file(
        &mut self,
        relative_path: &str,
        content: &str,
    ) -> Result<RawTextFileDetail, CoreError> {
        let validated = RelativeVaultPath::parse(relative_path)?;
        let sync_rules = self.plugins.sync_rules_for(validated.as_str());
        let origin = MutationOrigin::from_active_source(self.active_source);
        let mut coordinator = self.mutation_coordinator(origin)?;
        DocumentService::create_raw_text_file(
            &mut coordinator,
            validated.as_str(),
            content,
            sync_rules,
        )
    }

    /// Permanently deletes a `.nom` or non-`.nom` vault file inside the open vault.
    ///
    /// Indexed `.nom` files delegate to [`Self::delete_entity`] so the `SQLite` index stays in sync.
    /// When `expected_revision` is supplied, deletion fails with [`CoreError::RevisionConflict`] if
    /// the file changed or vanished since it was read.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, `expected_revision` is malformed or stale, the
    /// path is invalid, missing, symlinked, or I/O fails.
    pub fn delete_vault_file(
        &mut self,
        relative_path: &str,
        expected_revision: Option<&str>,
    ) -> Result<IndexStats, CoreError> {
        let parsed_revision = Revision::parse_optional(expected_revision)?;
        let origin = MutationOrigin::from_active_source(self.active_source);
        let mut coordinator = self.mutation_coordinator(origin)?;
        DocumentService::delete_vault_file(
            &mut coordinator,
            relative_path,
            parsed_revision.as_ref(),
        )
    }

    /// Resolves effective declarative sync rules for a validated relative vault file path.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::InvalidRelativeVaultPath`] when `relative_path` fails validation.
    pub fn get_sync_rules_for(&self, relative_path: &str) -> Result<ResolvedSyncRules, CoreError> {
        let validated = RelativeVaultPath::parse(relative_path)?;
        Ok(self.plugins.sync_rules_for(validated.as_str()))
    }

    /// Lists all non-hidden regular files (`.nom` and non-`.nom`) in the open vault.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open or file discovery fails.
    pub fn list_vault_files(&self) -> Result<Vec<VaultFileEntry>, CoreError> {
        let open_vault = self.vault_session.open_vault_ref()?;
        QueryService::new(open_vault).list_vault_files()
    }

    /// Lists a paginated, optionally folder-scoped slice of non-hidden regular vault files.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, `filter` is invalid, or file discovery fails.
    pub fn list_vault_files_page(
        &self,
        filter: &VaultFileFilter,
    ) -> Result<VaultFilePage, CoreError> {
        let open_vault = self.vault_session.open_vault_ref()?;
        QueryService::new(open_vault).list_vault_files_page(filter)
    }

    /// Moves or renames any `.nom` or non-`.nom` vault file inside the open vault.
    ///
    /// Canonical `.nom` files preserve their stable entity ID and update the `SQLite` index via
    /// [`Self::move_entity`]. Cross-kind moves between `.nom` and non-`.nom` extensions are rejected.
    /// When `expected_revision` is supplied, moving fails with [`CoreError::RevisionConflict`] if
    /// the source file changed or vanished since it was read.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, `expected_revision` is malformed or stale,
    /// either path is unsafe or cross-kind, the source is missing or symlinked, the target already
    /// exists, or the filesystem move fails.
    pub fn move_vault_file(
        &mut self,
        source_relative_path: &str,
        target_relative_path: &str,
        expected_revision: Option<&str>,
    ) -> Result<MovedVaultFile, CoreError> {
        let parsed_revision = Revision::parse_optional(expected_revision)?;
        let origin = MutationOrigin::from_active_source(self.active_source);
        let mut coordinator = self.mutation_coordinator(origin)?;
        DocumentService::move_vault_file(
            &mut coordinator,
            source_relative_path,
            target_relative_path,
            parsed_revision.as_ref(),
        )
    }

    /// Classifies and opens any vault file applying native `.nom` routing, local `file-handling`
    /// preferences for known extensions, registered plugin dispatch, raw UTF-8 text, and binary fallback.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, the path is unsafe or missing, or reading fails.
    pub fn open_vault_file(
        &self,
        relative_path: &str,
        mime_type: Option<&str>,
    ) -> Result<OpenedVaultFile, CoreError> {
        let open_vault = self.vault_session.open_vault_ref()?;
        DocumentService::open_vault_file(
            open_vault,
            relative_path,
            mime_type,
            self.plugins.registry(),
            self.plugins.ruleset_registry(),
            &self.config,
        )
    }

    /// Copies any vault file on behalf of `plugin_id` after enforcing `file:write`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the plugin is missing, disabled, lacks `file:write`, or copying fails.
    pub fn plugin_copy_vault_file(
        &mut self,
        plugin_id: &str,
        source_relative_path: &str,
        target_relative_path: &str,
    ) -> Result<VaultFileEntry, CoreError> {
        self.plugins
            .require_permission(plugin_id, PluginPermission::FileWrite)?;
        let tab_width = self.config.editor_format_options().tab_width;
        let origin = MutationOrigin::plugin(self.active_source);
        let mut coordinator = self.mutation_coordinator(origin)?;
        DocumentService::copy_vault_file(
            &mut coordinator,
            source_relative_path,
            target_relative_path,
            tab_width,
        )
    }

    /// Creates a new non-`.nom` UTF-8 plain-text file on behalf of `plugin_id` after enforcing
    /// `file:write` without overwriting existing targets.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the plugin is missing, disabled, lacks `file:write`,
    /// the path is invalid or already exists, or creation fails.
    pub fn plugin_create_raw_text_file(
        &mut self,
        plugin_id: &str,
        relative_path: &str,
        content: &str,
    ) -> Result<RawTextFileDetail, CoreError> {
        self.plugins
            .require_permission(plugin_id, PluginPermission::FileWrite)?;
        let validated = RelativeVaultPath::parse(relative_path)?;
        let sync_rules = self.plugins.sync_rules_for(validated.as_str());
        let origin = MutationOrigin::plugin(self.active_source);
        let mut coordinator = self.mutation_coordinator(origin)?;
        DocumentService::create_raw_text_file(
            &mut coordinator,
            validated.as_str(),
            content,
            sync_rules,
        )
    }

    /// Permanently deletes any vault file on behalf of `plugin_id` after enforcing `file:write`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the plugin is missing, disabled, lacks `file:write`,
    /// `expected_revision` is invalid or stale, or deletion fails.
    pub fn plugin_delete_vault_file(
        &mut self,
        plugin_id: &str,
        relative_path: &str,
        expected_revision: Option<&str>,
    ) -> Result<IndexStats, CoreError> {
        self.plugins
            .require_permission(plugin_id, PluginPermission::FileWrite)?;
        let parsed_revision = Revision::parse_optional(expected_revision)?;
        let origin = MutationOrigin::plugin(self.active_source);
        let mut coordinator = self.mutation_coordinator(origin)?;
        DocumentService::delete_vault_file(
            &mut coordinator,
            relative_path,
            parsed_revision.as_ref(),
        )
    }

    /// Resolves declarative sync rules on behalf of `plugin_id` after enforcing `sync:rules`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the plugin is missing, disabled, lacks `sync:rules`, or path validation fails.
    pub fn plugin_get_sync_rules_for(
        &self,
        plugin_id: &str,
        relative_path: &str,
    ) -> Result<ResolvedSyncRules, CoreError> {
        self.plugins
            .require_permission(plugin_id, PluginPermission::SyncRules)?;
        self.get_sync_rules_for(relative_path)
    }

    /// Moves or renames any vault file on behalf of `plugin_id` after enforcing `file:write`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the plugin is missing, disabled, lacks `file:write`,
    /// `expected_revision` is invalid or stale, or moving fails.
    pub fn plugin_move_vault_file(
        &mut self,
        plugin_id: &str,
        source_relative_path: &str,
        target_relative_path: &str,
        expected_revision: Option<&str>,
    ) -> Result<MovedVaultFile, CoreError> {
        self.plugins
            .require_permission(plugin_id, PluginPermission::FileWrite)?;
        let parsed_revision = Revision::parse_optional(expected_revision)?;
        let origin = MutationOrigin::plugin(self.active_source);
        let mut coordinator = self.mutation_coordinator(origin)?;
        DocumentService::move_vault_file(
            &mut coordinator,
            source_relative_path,
            target_relative_path,
            parsed_revision.as_ref(),
        )
    }

    /// Reads a bounded vault file as base64 on behalf of `plugin_id` after enforcing `file:read`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the plugin is missing, disabled, lacks `file:read`, or reading fails.
    pub fn plugin_read_vault_file_base64(
        &self,
        plugin_id: &str,
        relative_path: &str,
    ) -> Result<VaultBinaryFile, CoreError> {
        let handle = self.plugin_resolve_vault_file_handle(plugin_id, relative_path)?;
        handle.read_base64()
    }

    /// Resolves a validated off-lock vault file handle on behalf of `plugin_id` after enforcing `file:read`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the plugin is missing, disabled, lacks `file:read`, or path resolution fails.
    pub fn plugin_resolve_vault_file_handle(
        &self,
        plugin_id: &str,
        relative_path: &str,
    ) -> Result<ResolvedVaultFileHandle, CoreError> {
        self.plugins
            .require_permission(plugin_id, PluginPermission::FileRead)?;
        self.resolve_vault_file_handle(relative_path)
    }

    /// Writes a non-`.nom` UTF-8 plain-text file on behalf of `plugin_id` after enforcing
    /// `file:write` and optimistic concurrency verification against `expected_revision`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the plugin is missing, disabled, lacks `file:write`,
    /// `expected_revision` is malformed or stale, or saving fails.
    pub fn plugin_save_raw_text_file(
        &mut self,
        plugin_id: &str,
        relative_path: &str,
        content: &str,
        expected_revision: &str,
    ) -> Result<RawTextFileDetail, CoreError> {
        self.plugins
            .require_permission(plugin_id, PluginPermission::FileWrite)?;
        let parsed_revision = Revision::parse(expected_revision)?;
        let validated = RelativeVaultPath::parse(relative_path)?;
        let sync_rules = self.plugins.sync_rules_for(validated.as_str());
        let origin = MutationOrigin::plugin(self.active_source);
        let mut coordinator = self.mutation_coordinator(origin)?;
        DocumentService::save_raw_text_file(
            &mut coordinator,
            validated.as_str(),
            content,
            &parsed_revision,
            sync_rules,
        )
    }

    /// Reads a bounded vault file as base64 for transport-agnostic plugin previews.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, the path is invalid/missing, or size exceeds bounds.
    pub fn read_vault_file_base64(
        &self,
        relative_path: &str,
    ) -> Result<VaultBinaryFile, CoreError> {
        let handle = self.resolve_vault_file_handle(relative_path)?;
        handle.read_base64()
    }

    /// Reads raw bytes and inferred MIME type of a bounded file contained inside the open vault.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, the path is invalid/missing, or size exceeds bounds.
    pub fn read_vault_file_bytes(
        &self,
        relative_path: &str,
    ) -> Result<(Vec<u8>, &'static str), CoreError> {
        let handle = self.resolve_vault_file_handle(relative_path)?;
        let bytes = handle.read_bounded_bytes()?;
        Ok((bytes, handle.content_type()))
    }

    /// Resolves and verifies a self-contained handle to an existing contained vault file for off-lock I/O.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, the path is unsafe, or the file does not exist.
    pub fn resolve_vault_file_handle(
        &self,
        relative_path: &str,
    ) -> Result<ResolvedVaultFileHandle, CoreError> {
        let open_vault = self.vault_session.open_vault_ref()?;
        DocumentService::resolve_vault_file_handle(open_vault, relative_path)
    }

    /// Resolves and verifies the canonical on-disk path of an existing vault file for OS external open.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, the path is unsafe, or the file does not exist.
    pub fn resolve_vault_file_path(&self, relative_path: &str) -> Result<PathBuf, CoreError> {
        self.resolve_vault_file_handle(relative_path)
            .map(|handle| handle.canonical_path().to_path_buf())
    }

    /// Writes an unmodified non-`.nom` UTF-8 plain-text file atomically inside the open vault
    /// while enforcing optimistic concurrency verification against `expected_revision`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, `expected_revision` is malformed or stale,
    /// the path targets `.nom`, bounds fail, or I/O fails.
    pub fn save_raw_text_file(
        &mut self,
        relative_path: &str,
        content: &str,
        expected_revision: &str,
    ) -> Result<RawTextFileDetail, CoreError> {
        let parsed_revision = Revision::parse(expected_revision)?;
        let validated = RelativeVaultPath::parse(relative_path)?;
        let sync_rules = self.plugins.sync_rules_for(validated.as_str());
        let origin = MutationOrigin::from_active_source(self.active_source);
        let mut coordinator = self.mutation_coordinator(origin)?;
        DocumentService::save_raw_text_file(
            &mut coordinator,
            validated.as_str(),
            content,
            &parsed_revision,
            sync_rules,
        )
    }
}
