// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Thin [`CoreApi`] facade delegating vault file reads, dispatch, off-lock handles, and
//! `MutationCoordinator`-backed file mutations to [`DocumentService`] and [`QueryService`].

use std::fs::File;
use std::io::ErrorKind;
use std::path::PathBuf;

use stratomicon_library::{decode_base64_strict, Base64DecodeError, MediaProbeReport};
use stratomicon_plugin::{
    has_nom_extension, PluginError, PluginPermission, ResolvedSyncRules, SyncRuleSpec, SyncStrategy,
};

use crate::api::CoreApi;
use crate::error::CoreError;
use crate::logging::{LogLevel, LogSubsystem, PerfTraceSpan};
use crate::mutation::MutationOrigin;
use crate::nom::IndexStats;
use crate::revision::Revision;
use crate::runtime::RelativeVaultPath;
use crate::services::{DocumentService, QueryService, ResolvedVaultFileHandle};
use crate::storage::files::{
    MovedVaultFile, OpenedVaultFile, RawTextFileDetail, VaultBinaryFile, VaultFileEntry,
    VaultFileFilter, VaultFilePage, MAX_VAULT_BINARY_BYTES, MAX_VAULT_STREAM_IMPORT_BYTES,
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
        let tab_width = self.settings.editor_format_options().tab_width;
        let origin = MutationOrigin::from_active_source(self.active_source);
        let mut coordinator = self.mutation_coordinator(origin)?;
        DocumentService::copy_vault_file(
            &mut coordinator,
            source_relative_path,
            target_relative_path,
            tab_width,
        )
    }

    /// Creates a new non-`.nom` binary file atomically inside the open vault from strict RFC 4648
    /// base64 bytes without overwriting existing targets.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, the path targets `.nom` or is unsafe,
    /// base64 decoding fails, size exceeds [`MAX_VAULT_BINARY_BYTES`], the target exists, or I/O fails.
    pub fn create_binary_vault_file(
        &mut self,
        relative_path: &str,
        bytes_base64: &str,
    ) -> Result<VaultFileEntry, CoreError> {
        let _ = self.preflight_binary_vault_file(relative_path)?;
        let bytes = Self::decode_vault_binary_base64(bytes_base64)?;
        self.create_binary_vault_file_bytes(relative_path, &bytes)
    }

    /// Creates a new non-`.nom` binary file atomically from raw bytes inside the open vault.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, the path targets `.nom` or is unsafe,
    /// size exceeds [`MAX_VAULT_BINARY_BYTES`], the target exists, or I/O fails.
    pub fn create_binary_vault_file_bytes(
        &mut self,
        relative_path: &str,
        bytes: &[u8],
    ) -> Result<VaultFileEntry, CoreError> {
        let origin = MutationOrigin::from_active_source(self.active_source);
        let mut coordinator = self.mutation_coordinator(origin)?;
        DocumentService::create_binary_vault_file(&mut coordinator, relative_path, bytes)
    }

    /// Creates a new non-`.nom` binary file atomically from raw bytes only when the active vault
    /// epoch still equals `expected_vault_epoch`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::StaleVaultEpoch`] if the vault closed or switched after preflight, or
    /// any [`CoreError`] from binary creation.
    pub fn create_binary_vault_file_bytes_for_epoch(
        &mut self,
        expected_vault_epoch: u64,
        relative_path: &str,
        bytes: &[u8],
    ) -> Result<VaultFileEntry, CoreError> {
        if self.vault_epoch() != expected_vault_epoch {
            return Err(CoreError::StaleVaultEpoch);
        }
        self.create_binary_vault_file_bytes(relative_path, bytes)
    }

    /// Decodes strict RFC 4648 base64 binary vault payloads while enforcing [`MAX_VAULT_BINARY_BYTES`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::BinaryFileTooLarge`] when decoded length exceeds [`MAX_VAULT_BINARY_BYTES`]
    /// or [`CoreError::InvalidBinaryContent`] when base64 input is malformed.
    pub fn decode_vault_binary_base64(bytes_base64: &str) -> Result<Vec<u8>, CoreError> {
        decode_vault_binary_base64(bytes_base64)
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
        let is_excluded = self.vault_session.open_vault_ref().map_or_else(
            |_| {
                self.settings
                    .vault_exclusion_rules()
                    .is_file_excluded(validated.as_str())
            },
            |open_vault| {
                open_vault
                    .files()
                    .exclusions()
                    .is_file_excluded(validated.as_str())
            },
        );
        if is_excluded {
            return Ok(ResolvedSyncRules {
                plugin_id: None,
                rules: SyncRuleSpec {
                    strategy: SyncStrategy::Ignore,
                    ..SyncRuleSpec::default_binary()
                },
            });
        }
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
            &self.settings,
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
        if let Err(error) = self
            .plugins
            .require_permission(plugin_id, PluginPermission::FileWrite)
        {
            self.log_plugin_permission_denied(
                plugin_id,
                PluginPermission::FileWrite,
                "plugin_copy_vault_file",
                &error,
            );
            return Err(error);
        }
        let tab_width = self.settings.editor_format_options().tab_width;
        let origin = MutationOrigin::plugin(self.active_source);
        let mut coordinator = self.mutation_coordinator(origin)?;
        DocumentService::copy_vault_file(
            &mut coordinator,
            source_relative_path,
            target_relative_path,
            tab_width,
        )
    }

    /// Creates a new non-`.nom` binary file on behalf of `plugin_id` from strict RFC 4648 base64
    /// bytes after enforcing `file:write`, without overwriting existing targets.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the plugin is missing, disabled, lacks `file:write`,
    /// base64 decoding or bounds fail, the path is invalid or exists, or creation fails.
    pub fn plugin_create_binary_vault_file(
        &mut self,
        plugin_id: &str,
        relative_path: &str,
        bytes_base64: &str,
    ) -> Result<VaultFileEntry, CoreError> {
        let _ = self.preflight_plugin_binary_vault_file(plugin_id, relative_path, false)?;
        let bytes = Self::decode_vault_binary_base64(bytes_base64)?;
        self.plugin_create_binary_vault_file_bytes(plugin_id, relative_path, &bytes)
    }

    /// Creates a new non-`.nom` binary file from raw bytes on behalf of `plugin_id` after enforcing
    /// `file:write`, without overwriting existing targets.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the plugin is missing, disabled, lacks `file:write`,
    /// size exceeds bounds, the path is invalid or exists, or creation fails.
    pub fn plugin_create_binary_vault_file_bytes(
        &mut self,
        plugin_id: &str,
        relative_path: &str,
        bytes: &[u8],
    ) -> Result<VaultFileEntry, CoreError> {
        if let Err(error) = self
            .plugins
            .require_permission(plugin_id, PluginPermission::FileWrite)
        {
            self.log_plugin_permission_denied(
                plugin_id,
                PluginPermission::FileWrite,
                "plugin_create_binary_vault_file_bytes",
                &error,
            );
            return Err(error);
        }
        let origin = MutationOrigin::plugin(self.active_source);
        let mut coordinator = self.mutation_coordinator(origin)?;
        DocumentService::create_binary_vault_file(&mut coordinator, relative_path, bytes)
    }

    /// Creates a new non-`.nom` binary file from raw bytes on behalf of `plugin_id` only when the
    /// active vault epoch still matches `expected_vault_epoch`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::StaleVaultEpoch`] when the vault closed or switched after preflight,
    /// [`CoreError::Plugin`] when permission or Core-origin checks fail, or creation errors.
    pub fn plugin_create_binary_vault_file_bytes_for_epoch(
        &mut self,
        expected_vault_epoch: u64,
        plugin_id: &str,
        require_core_origin: bool,
        relative_path: &str,
        bytes: &[u8],
    ) -> Result<VaultFileEntry, CoreError> {
        if self.vault_epoch() != expected_vault_epoch {
            return Err(CoreError::StaleVaultEpoch);
        }
        let perm_result = if require_core_origin {
            self.require_core_plugin_permission(plugin_id, PluginPermission::FileWrite)
        } else {
            self.plugins
                .require_permission(plugin_id, PluginPermission::FileWrite)
        };
        if let Err(error) = perm_result {
            self.log_plugin_permission_denied(
                plugin_id,
                PluginPermission::FileWrite,
                "plugin_create_binary_vault_file_bytes_for_epoch",
                &error,
            );
            return Err(error);
        }
        let origin = MutationOrigin::plugin(self.active_source);
        let mut coordinator = self.mutation_coordinator(origin)?;
        DocumentService::create_binary_vault_file(&mut coordinator, relative_path, bytes)
    }

    /// Streams an already-opened regular file directly into a staged vault file in bounded chunks
    /// on behalf of `plugin_id` without buffering the full file in RAM, verifying `expected_vault_epoch`,
    /// `file:write` (and optional verified Core origin), `max_bytes`, path exclusions, atomic commit,
    /// `SQLite`/XMP tag sync, and event/log emission.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::StaleVaultEpoch`], [`CoreError::Plugin`], [`CoreError::BinaryFileTooLarge`],
    /// [`CoreError::PathExcluded`], [`CoreError::TargetPathExists`], or I/O errors.
    pub fn plugin_import_regular_file_for_epoch(
        &mut self,
        expected_vault_epoch: u64,
        plugin_id: &str,
        require_core_origin: bool,
        relative_path: &str,
        source_file: &mut File,
        max_bytes: u64,
    ) -> Result<VaultFileEntry, CoreError> {
        if self.vault_epoch() != expected_vault_epoch {
            return Err(CoreError::StaleVaultEpoch);
        }
        let perm_result = if require_core_origin {
            self.require_core_plugin_permission(plugin_id, PluginPermission::FileWrite)
        } else {
            self.plugins
                .require_permission(plugin_id, PluginPermission::FileWrite)
        };
        if let Err(error) = perm_result {
            self.log_plugin_permission_denied(
                plugin_id,
                PluginPermission::FileWrite,
                "plugin_import_regular_file_for_epoch",
                &error,
            );
            return Err(error);
        }
        let source_metadata = source_file.metadata()?;
        if !source_metadata.file_type().is_file() {
            return Err(CoreError::Io(std::io::Error::new(
                ErrorKind::InvalidInput,
                "Stream import source must be a regular file.",
            )));
        }
        let effective_max = max_bytes.min(MAX_VAULT_STREAM_IMPORT_BYTES);
        if source_metadata.len() > effective_max {
            return Err(CoreError::BinaryFileTooLarge {
                length: usize::try_from(source_metadata.len()).unwrap_or(usize::MAX),
                max_length: usize::try_from(effective_max).unwrap_or(usize::MAX),
            });
        }
        let origin = MutationOrigin::plugin(self.active_source);
        let mut coordinator = self.mutation_coordinator(origin)?;
        DocumentService::import_regular_file_streamed(
            &mut coordinator,
            relative_path,
            source_file,
            max_bytes,
        )
    }

    /// Validates that a vault is open and `relative_path` is a safe non-`.nom` binary target,
    /// returning the current `vault_epoch` for off-lock decode/import staging.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::VaultNotOpen`] or [`CoreError::InvalidRelativeVaultPath`].
    pub fn preflight_binary_vault_file(&self, relative_path: &str) -> Result<u64, CoreError> {
        let open_vault = self.vault_session.open_vault_ref()?;
        let validated = RelativeVaultPath::parse(relative_path)?;
        if has_nom_extension(validated.as_str()) {
            return Err(CoreError::InvalidRelativeVaultPath);
        }
        open_vault
            .files()
            .ensure_file_not_excluded(validated.as_str())?;
        let canonical_parent_target = open_vault
            .files()
            .canonicalize_existing_target_parent_path(validated.as_str());
        open_vault
            .files()
            .ensure_file_not_excluded(&canonical_parent_target)?;
        Ok(self.vault_epoch())
    }

    /// Validates plugin `file:write` (and optional verified Core origin), open vault state, and a
    /// safe non-`.nom` target path, returning the current `vault_epoch` before off-lock work.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::Plugin`], [`CoreError::VaultNotOpen`], or
    /// [`CoreError::InvalidRelativeVaultPath`].
    pub fn preflight_plugin_binary_vault_file(
        &self,
        plugin_id: &str,
        relative_path: &str,
        require_core_origin: bool,
    ) -> Result<u64, CoreError> {
        if require_core_origin {
            self.require_core_plugin_permission(plugin_id, PluginPermission::FileWrite)?;
        } else {
            self.plugins
                .require_permission(plugin_id, PluginPermission::FileWrite)?;
        }
        self.preflight_binary_vault_file(relative_path)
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
        if let Err(error) = self
            .plugins
            .require_permission(plugin_id, PluginPermission::FileWrite)
        {
            self.log_plugin_permission_denied(
                plugin_id,
                PluginPermission::FileWrite,
                "plugin_create_raw_text_file",
                &error,
            );
            return Err(error);
        }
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
        if let Err(error) = self
            .plugins
            .require_permission(plugin_id, PluginPermission::FileWrite)
        {
            self.log_plugin_permission_denied(
                plugin_id,
                PluginPermission::FileWrite,
                "plugin_delete_vault_file",
                &error,
            );
            return Err(error);
        }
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
        if let Err(error) = self
            .plugins
            .require_permission(plugin_id, PluginPermission::FileWrite)
        {
            self.log_plugin_permission_denied(
                plugin_id,
                PluginPermission::FileWrite,
                "plugin_move_vault_file",
                &error,
            );
            return Err(error);
        }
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

    /// Probes container, codec, and image header metadata on behalf of `plugin_id` after enforcing
    /// `file:read`, without buffering full media payloads in memory.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the plugin is missing, disabled, lacks `file:read`, or probing fails.
    pub fn plugin_probe_vault_media(
        &self,
        plugin_id: &str,
        relative_path: &str,
    ) -> Result<MediaProbeReport, CoreError> {
        let trace_span = self.logging.start_trace_span();
        let handle = self.plugin_resolve_vault_file_handle(plugin_id, relative_path)?;
        let outcome = handle.probe_media();
        self.record_media_probe_diagnostics("vault", &outcome, trace_span);
        outcome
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
        if let Err(error) = self
            .plugins
            .require_permission(plugin_id, PluginPermission::FileRead)
        {
            self.log_plugin_permission_denied_readonly(
                plugin_id,
                PluginPermission::FileRead,
                "plugin_resolve_vault_file_handle",
                &error,
            );
            return Err(error);
        }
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
        if let Err(error) = self
            .plugins
            .require_permission(plugin_id, PluginPermission::FileWrite)
        {
            self.log_plugin_permission_denied(
                plugin_id,
                PluginPermission::FileWrite,
                "plugin_save_raw_text_file",
                &error,
            );
            return Err(error);
        }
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

    /// Probes container, codec, and image header metadata for a contained vault file in bounded
    /// `O(1)` memory without reading full media payloads.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, the path is invalid, excluded, missing,
    /// symlinked, or reading header bytes fails.
    pub fn probe_vault_media(&self, relative_path: &str) -> Result<MediaProbeReport, CoreError> {
        let trace_span = self.logging.start_trace_span();
        let handle = match self.resolve_vault_file_handle(relative_path) {
            Ok(resolved) => resolved,
            Err(error) => {
                self.record_media_probe_error("vault", &error);
                return Err(error);
            }
        };
        let outcome = handle.probe_media();
        self.record_media_probe_diagnostics("vault", &outcome, trace_span);
        outcome
    }

    /// Emits zero-alloc-when-disabled `Trace` timing and privacy-safe `Warn` diagnostics for
    /// container integrity/security issues or probe I/O failures without logging paths or content.
    fn record_media_probe_diagnostics(
        &self,
        source_kind: &str,
        outcome: &Result<MediaProbeReport, CoreError>,
        trace_span: PerfTraceSpan,
    ) {
        match outcome {
            Ok(report) => {
                trace_span.finish_with(|_, duration_ms| {
                    let _ = self.logging.record_readonly_lazy(
                        LogLevel::Trace,
                        LogSubsystem::Core,
                        "media.probe",
                        None,
                        |fields| {
                            fields.insert(
                                "audio_tracks".to_owned(),
                                report.audio_tracks.len().to_string(),
                            );
                            fields.insert("container".to_owned(), report.container.clone());
                            fields.insert("duration_ms".to_owned(), duration_ms);
                            fields.insert("extension".to_owned(), report.extension.clone());
                            fields
                                .insert("issue_count".to_owned(), report.issues.len().to_string());
                            fields.insert(
                                "media_kind".to_owned(),
                                report.media_kind.as_str().to_owned(),
                            );
                            fields.insert("source_kind".to_owned(), source_kind.to_owned());
                            fields.insert(
                                "video_tracks".to_owned(),
                                report.video_tracks.len().to_string(),
                            );
                        },
                    );
                });
                if report.has_security_or_integrity_issue() {
                    let _ = self.logging.record_readonly_lazy(
                        LogLevel::Warn,
                        LogSubsystem::Core,
                        "media.probe_issue",
                        Some("Media header probe detected container mismatch or integrity issue."),
                        |fields| {
                            fields.insert("container".to_owned(), report.container.clone());
                            fields.insert("extension".to_owned(), report.extension.clone());
                            fields.insert(
                                "extension_mismatch".to_owned(),
                                report.extension_mismatch.to_string(),
                            );
                            fields.insert("issues".to_owned(), report.issues.join(","));
                            fields.insert("source_kind".to_owned(), source_kind.to_owned());
                        },
                    );
                }
            }
            Err(error) => self.record_media_probe_error(source_kind, error),
        }
    }

    /// Emits a privacy-safe `Warn` diagnostic when a media header probe fails.
    fn record_media_probe_error(&self, source_kind: &str, error: &CoreError) {
        let _ = self.logging.record_readonly_lazy(
            LogLevel::Warn,
            LogSubsystem::Core,
            "media.probe_failed",
            Some(error.public_message()),
            |fields| {
                fields.insert("error_code".to_owned(), error.code().to_owned());
                fields.insert("source_kind".to_owned(), source_kind.to_owned());
            },
        );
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

    /// Enforces that `plugin_id` is an active verified Core plugin declaring `permission`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::Plugin`] when the plugin is missing, disabled, lacks `permission`,
    /// or does not have verified `core` origin.
    pub fn require_core_plugin_permission(
        &self,
        plugin_id: &str,
        permission: PluginPermission,
    ) -> Result<(), CoreError> {
        self.plugins.require_permission(plugin_id, permission)?;
        if !self.plugins.registry().is_core_plugin(plugin_id) {
            return Err(CoreError::Plugin(PluginError::OriginMismatch));
        }
        Ok(())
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

/// Decodes strict RFC 4648 base64 binary vault payloads while enforcing [`MAX_VAULT_BINARY_BYTES`].
fn decode_vault_binary_base64(bytes_base64: &str) -> Result<Vec<u8>, CoreError> {
    decode_base64_strict(bytes_base64, MAX_VAULT_BINARY_BYTES).map_err(|error| match error {
        Base64DecodeError::OutputTooLarge => {
            let padding = bytes_base64
                .as_bytes()
                .iter()
                .rev()
                .take(2)
                .filter(|&&byte| byte == b'=')
                .count();
            let decoded_len = (bytes_base64.len() / 4)
                .saturating_mul(3)
                .saturating_sub(padding);
            CoreError::BinaryFileTooLarge {
                length: decoded_len,
                max_length: MAX_VAULT_BINARY_BYTES,
            }
        }
        Base64DecodeError::InvalidCharacter
        | Base64DecodeError::InvalidLength
        | Base64DecodeError::InvalidPadding
        | Base64DecodeError::NonCanonicalPadding => CoreError::InvalidBinaryContent,
    })
}
