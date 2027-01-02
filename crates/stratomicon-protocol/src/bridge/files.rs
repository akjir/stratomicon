// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Vault file discovery, routing, raw/binary file access, and sync rules on [`CoreBridge`].

use std::fs::File;
use std::path::{Path, PathBuf};

use stratomicon_core::{
    if_none_match_matches, parse_single_byte_range, ByteRangeResult, ConditionalFileRead, CoreApi,
    CoreReadSession, LogLevel, LogSubsystem, MediaProbeReport, PerfTraceSpan, ResolvedSyncRules,
    ResolvedVaultFileHandle, SystemFileDispatch, VaultContainmentCheck, VaultFileFilter,
    VaultFileTagFilter, MAX_HTTP_RANGE_CHUNK_BYTES,
};

use crate::bridge::{CoreBridge, CoreBridgeError};
use crate::entities::IndexStatsDto;
use crate::files::{
    BatchUpdateVaultFileTagsResultDto, ConditionalBinaryResponse, FileHandlerPreferenceDto,
    LinkHandlerPreferenceDto, MovedVaultFileDto, OpenedVaultFileDto, RawTextFileDetailDto,
    VaultBinaryFileDto, VaultFileEntryDto, VaultFileFilterDto, VaultFilePageDto,
    VaultFileTagDetailDto, VaultFileTagFilterDto, VaultFileTagsListingDto,
};
use crate::media_probe::MediaProbeReportDto;

impl CoreBridge {
    /// Classifies an out-of-vault desktop file against local `Settings -> File handling` overrides
    /// and the active plugin `file_handler` registry.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError::StateUnavailable`] if the internal state lock is poisoned.
    pub fn classify_system_file(
        &self,
        file_name: &str,
        mime_type: Option<&str>,
        sample: &[u8],
        size_bytes: u64,
    ) -> Result<SystemFileDispatch, CoreBridgeError> {
        self.read_core("classify_system_file", |core| {
            Ok(core.classify_system_file(file_name, mime_type, sample, size_bytes))
        })
    }

    /// Checks whether a validated desktop absolute path resides inside the active vault root.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when an in-vault, non-excluded file is missing or I/O fails.
    pub fn inspect_system_path_in_vault(
        &self,
        absolute_path: &Path,
    ) -> Result<VaultContainmentCheck, CoreBridgeError> {
        self.read_core("inspect_system_path_in_vault", |core| {
            core.inspect_system_path_in_vault(absolute_path)
        })
    }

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
        self.mutate_core("copy_vault_file", |api| {
            api.copy_vault_file(source_relative_path, target_relative_path)
        })
        .map(VaultFileEntryDto::from)
    }

    /// Creates a brand-new non-`.nom` binary vault file from strict RFC 4648 base64 bytes
    /// without overwriting existing targets, decoding base64 off the `CoreApi` mutex lock.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, path targets `.nom` or collides,
    /// base64 or bounds fail, the vault switches mid-flight, or I/O fails.
    pub fn create_binary_vault_file(
        &self,
        relative_path: &str,
        bytes_base64: &str,
    ) -> Result<VaultFileEntryDto, CoreBridgeError> {
        let expected_epoch = self.read_core("create_binary_vault_file_preflight", |api| {
            api.preflight_binary_vault_file(relative_path)
        })?;
        let bytes = CoreApi::decode_vault_binary_base64(bytes_base64)?;
        self.mutate_core("create_binary_vault_file", |api| {
            api.create_binary_vault_file_bytes_for_epoch(expected_epoch, relative_path, &bytes)
        })
        .map(VaultFileEntryDto::from)
    }

    /// Creates a brand-new non-`.nom` plain-text vault file without overwriting existing targets.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, path targets `.nom` or collides, or I/O fails.
    pub fn create_raw_text_file(
        &self,
        relative_path: &str,
        content: &str,
    ) -> Result<RawTextFileDetailDto, CoreBridgeError> {
        self.mutate_core("create_raw_text_file", |api| {
            api.create_raw_text_file(relative_path, content)
        })
        .map(RawTextFileDetailDto::from)
    }

    /// Permanently deletes a `.nom` or non-`.nom` vault file inside the active vault.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, `expected_revision` is invalid or stale,
    /// the file is missing or unsafe, or deletion fails.
    pub fn delete_vault_file(
        &self,
        relative_path: &str,
        expected_revision: Option<&str>,
    ) -> Result<IndexStatsDto, CoreBridgeError> {
        self.mutate_core("delete_vault_file", |api| {
            api.delete_vault_file(relative_path, expected_revision)
        })
        .map(IndexStatsDto::from)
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
        self.read_core("get_sync_rules_for", |core| {
            core.get_sync_rules_for(relative_path)
        })
    }

    /// Resolves vault file metadata off-lock for `HEAD` requests with zero body reads, supporting
    /// `304 Not Modified`, `206 Partial Content`, and `416 Range Not Satisfiable`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, the path is unsafe or missing, or `stat` fails.
    pub fn head_vault_file_conditional(
        &self,
        relative_path: &str,
        if_none_match: Option<&str>,
        range_header: Option<&str>,
    ) -> Result<ConditionalBinaryResponse, CoreBridgeError> {
        let handle = self.read_parallel(
            "resolve_vault_file_handle",
            |read| read.resolve_vault_file_handle(relative_path),
            |core| core.resolve_vault_file_handle(relative_path),
        )?;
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
                    return Ok(ConditionalBinaryResponse::PartialHead {
                        content_type: handle.content_type(),
                        end,
                        etag,
                        start,
                        total_size,
                    });
                }
            }
        }

        Ok(ConditionalBinaryResponse::Head {
            content_type: handle.content_type(),
            etag,
            supports_ranges: true,
            total_size,
        })
    }

    /// Lists local file handling preferences for all known non-`.nom` extensions.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError::StateUnavailable`] if the internal state lock is poisoned.
    pub fn list_file_handlers(&self) -> Result<Vec<FileHandlerPreferenceDto>, CoreBridgeError> {
        let entries = self.read_core("list_file_handlers", |core| Ok(core.list_file_handlers()))?;
        Ok(entries
            .into_iter()
            .map(FileHandlerPreferenceDto::from)
            .collect())
    }

    /// Lists local link handling preferences for all supported external link targets (`url`, `local_path`).
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError::StateUnavailable`] if the internal state lock is poisoned.
    pub fn list_link_handlers(&self) -> Result<Vec<LinkHandlerPreferenceDto>, CoreBridgeError> {
        let entries = self.read_core("list_link_handlers", |core| Ok(core.list_link_handlers()))?;
        Ok(entries
            .into_iter()
            .map(LinkHandlerPreferenceDto::from)
            .collect())
    }

    /// Lists all non-hidden regular files (`.nom` and non-`.nom`) in the open vault.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open or file discovery fails.
    pub fn list_vault_files(&self) -> Result<Vec<VaultFileEntryDto>, CoreBridgeError> {
        let entries = self.read_parallel(
            "list_vault_files",
            CoreReadSession::list_vault_files,
            CoreApi::list_vault_files,
        )?;
        Ok(entries.into_iter().map(VaultFileEntryDto::from).collect())
    }

    /// Lists a paginated, optionally folder-scoped slice of non-hidden regular files in the open vault.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, filter/cursor validation fails, or I/O fails.
    pub fn list_vault_files_page(
        &self,
        filter_dto: VaultFileFilterDto,
    ) -> Result<VaultFilePageDto, CoreBridgeError> {
        let filter = VaultFileFilter::from(filter_dto);
        self.read_parallel(
            "list_vault_files_page",
            |read| read.list_vault_files_page(&filter),
            |core| core.list_vault_files_page(&filter),
        )
        .map(VaultFilePageDto::from)
    }

    /// Moves or renames any file (`.nom` or non-`.nom`) inside the active vault.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, `expected_revision` is invalid or stale,
    /// paths are unsafe, targets collide, or I/O fails.
    pub fn move_vault_file(
        &self,
        old_relative_path: &str,
        new_relative_path: &str,
        expected_revision: Option<&str>,
    ) -> Result<MovedVaultFileDto, CoreBridgeError> {
        self.mutate_core("move_vault_file", |api| {
            api.move_vault_file(old_relative_path, new_relative_path, expected_revision)
        })
        .map(MovedVaultFileDto::from)
    }

    /// Classifies and opens any vault file (`.nom`, plugin-handled, raw UTF-8 text, or binary fallback).
    ///
    /// Native `.nom` files execute in parallel over [`CoreReadSession`] without blocking on the
    /// single-writer mutex; non-`.nom` files consult plugin and file-handler configuration under
    /// the synchronized read path.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, the path is unsafe or missing, or reading fails.
    pub fn open_vault_file(
        &self,
        relative_path: &str,
        mime_type: Option<&str>,
    ) -> Result<OpenedVaultFileDto, CoreBridgeError> {
        if has_nom_file_suffix(relative_path) {
            return self
                .read_parallel(
                    "open_vault_file",
                    |read| read.open_native_nom_file(relative_path),
                    |core| core.open_vault_file(relative_path, mime_type),
                )
                .map(OpenedVaultFileDto::from);
        }
        self.read_core("open_vault_file", |core| {
            core.open_vault_file(relative_path, mime_type)
        })
        .map(OpenedVaultFileDto::from)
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
        self.mutate_core("plugin_copy_vault_file", |api| {
            api.plugin_copy_vault_file(plugin_id, source_relative_path, target_relative_path)
        })
        .map(VaultFileEntryDto::from)
    }

    /// Creates a new non-`.nom` binary vault file from strict RFC 4648 base64 bytes on behalf of
    /// an active plugin holding `file:write`, decoding base64 off the `CoreApi` mutex lock.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the plugin lacks `file:write`, base64 or bounds fail,
    /// path collides, the vault switches mid-flight, or I/O fails.
    pub fn plugin_create_binary_vault_file(
        &self,
        plugin_id: &str,
        relative_path: &str,
        bytes_base64: &str,
    ) -> Result<VaultFileEntryDto, CoreBridgeError> {
        let expected_epoch = self
            .read_core("plugin_create_binary_vault_file_preflight", |api| {
                api.preflight_plugin_binary_vault_file(plugin_id, relative_path, false)
            })?;
        let bytes = CoreApi::decode_vault_binary_base64(bytes_base64)?;
        self.mutate_core("plugin_create_binary_vault_file", |api| {
            api.plugin_create_binary_vault_file_bytes_for_epoch(
                expected_epoch,
                plugin_id,
                false,
                relative_path,
                &bytes,
            )
        })
        .map(VaultFileEntryDto::from)
    }

    /// Creates a new non-`.nom` binary vault file from raw bytes on behalf of an active plugin
    /// holding `file:write`, enforcing an unchanged `expected_vault_epoch`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the plugin lacks permission, the vault switched, size
    /// exceeds bounds, path collides, or I/O fails.
    pub fn plugin_create_binary_vault_file_bytes_for_epoch(
        &self,
        expected_vault_epoch: u64,
        plugin_id: &str,
        require_core_origin: bool,
        relative_path: &str,
        bytes: &[u8],
    ) -> Result<VaultFileEntryDto, CoreBridgeError> {
        self.mutate_core("plugin_create_binary_vault_file_bytes", |api| {
            api.plugin_create_binary_vault_file_bytes_for_epoch(
                expected_vault_epoch,
                plugin_id,
                require_core_origin,
                relative_path,
                bytes,
            )
        })
        .map(VaultFileEntryDto::from)
    }

    /// Validates verified Core `file:write` permission, open vault state, and a safe non-`.nom`
    /// binary target path before an off-lock host OS file read, returning the captured `vault_epoch`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when origin/permission checks fail, no vault is open, or
    /// `target_relative_path` is unsafe or targets `.nom`.
    pub fn preflight_core_plugin_binary_import(
        &self,
        plugin_id: &str,
        target_relative_path: &str,
    ) -> Result<u64, CoreBridgeError> {
        self.read_core("preflight_core_plugin_binary_import", |api| {
            api.preflight_plugin_binary_vault_file(plugin_id, target_relative_path, true)
        })
    }

    /// Creates a new non-`.nom` plain-text vault file on behalf of an active plugin holding `file:write`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the plugin lacks `file:write`, path collides, or I/O fails.
    pub fn plugin_create_raw_text_file(
        &self,
        plugin_id: &str,
        relative_path: &str,
        content: &str,
    ) -> Result<RawTextFileDetailDto, CoreBridgeError> {
        self.mutate_core("plugin_create_raw_text_file", |api| {
            api.plugin_create_raw_text_file(plugin_id, relative_path, content)
        })
        .map(RawTextFileDetailDto::from)
    }

    /// Permanently deletes any vault file on behalf of an active plugin holding `file:write`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the plugin lacks `file:write`, `expected_revision` is
    /// invalid or stale, or deletion fails.
    pub fn plugin_delete_vault_file(
        &self,
        plugin_id: &str,
        relative_path: &str,
        expected_revision: Option<&str>,
    ) -> Result<IndexStatsDto, CoreBridgeError> {
        self.mutate_core("plugin_delete_vault_file", |api| {
            api.plugin_delete_vault_file(plugin_id, relative_path, expected_revision)
        })
        .map(IndexStatsDto::from)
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
        self.read_core("plugin_get_sync_rules_for", |core| {
            core.plugin_get_sync_rules_for(plugin_id, relative_path)
        })
    }

    /// Streams a verified regular host file handle into a new non-`.nom` vault file on behalf of
    /// an active plugin holding `file:write`, enforcing an unchanged `expected_vault_epoch` and
    /// bounded copy limit `max_bytes`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the plugin lacks permission, the vault switched, size
    /// exceeds bounds, path collides, or I/O fails.
    pub fn plugin_import_regular_file_for_epoch(
        &self,
        expected_vault_epoch: u64,
        plugin_id: &str,
        require_core_origin: bool,
        relative_path: &str,
        source_file: &mut File,
        max_bytes: u64,
    ) -> Result<VaultFileEntryDto, CoreBridgeError> {
        self.mutate_core("plugin_import_regular_file", |api| {
            api.plugin_import_regular_file_for_epoch(
                expected_vault_epoch,
                plugin_id,
                require_core_origin,
                relative_path,
                source_file,
                max_bytes,
            )
        })
        .map(VaultFileEntryDto::from)
    }

    /// Moves or renames any vault file on behalf of an active plugin holding `file:write`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the plugin lacks `file:write`, `expected_revision` is
    /// invalid or stale, or moving fails.
    pub fn plugin_move_vault_file(
        &self,
        plugin_id: &str,
        old_relative_path: &str,
        new_relative_path: &str,
        expected_revision: Option<&str>,
    ) -> Result<MovedVaultFileDto, CoreBridgeError> {
        self.mutate_core("plugin_move_vault_file", |api| {
            api.plugin_move_vault_file(
                plugin_id,
                old_relative_path,
                new_relative_path,
                expected_revision,
            )
        })
        .map(MovedVaultFileDto::from)
    }

    /// Probes container, video/audio codec, and image header metadata on behalf of `plugin_id`
    /// (`file:read`) off-lock in bounded `O(1)` memory.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the plugin lacks `file:read`, the path is invalid or
    /// excluded, the file is missing, or header I/O fails.
    pub fn plugin_probe_vault_media(
        &self,
        plugin_id: &str,
        relative_path: &str,
    ) -> Result<MediaProbeReportDto, CoreBridgeError> {
        let trace_span = PerfTraceSpan::start_if(self.is_trace_enabled());
        let handle = self.read_core("plugin_resolve_vault_file_handle", |core| {
            core.plugin_resolve_vault_file_handle(plugin_id, relative_path)
        })?;
        let outcome = handle.probe_media().map_err(CoreBridgeError::from);
        self.record_media_probe_diagnostics("vault", &outcome, trace_span);
        outcome.map(MediaProbeReportDto::from)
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
        let handle = self.read_core("plugin_resolve_vault_file_handle", |core| {
            core.plugin_resolve_vault_file_handle(plugin_id, relative_path)
        })?;
        Ok(VaultBinaryFileDto::from(handle.read_base64()?))
    }

    /// Writes a non-`.nom` UTF-8 plain-text file on behalf of `plugin_id` (`file:write`), enforcing
    /// `expected_revision` under optimistic concurrency control.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the plugin lacks `file:write`, `expected_revision` is
    /// invalid or stale, or saving fails.
    pub fn plugin_save_raw_text_file(
        &self,
        plugin_id: &str,
        relative_path: &str,
        content: &str,
        expected_revision: &str,
    ) -> Result<RawTextFileDetailDto, CoreBridgeError> {
        self.mutate_core("plugin_save_raw_text_file", |api| {
            api.plugin_save_raw_text_file(plugin_id, relative_path, content, expected_revision)
        })
        .map(RawTextFileDetailDto::from)
    }

    /// Probes container, video/audio codec, and image header metadata for a vault file off-lock
    /// in bounded `O(1)` memory.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, the path is invalid or excluded, the
    /// file is missing, or header I/O fails.
    pub fn probe_vault_media(
        &self,
        relative_path: &str,
    ) -> Result<MediaProbeReportDto, CoreBridgeError> {
        let trace_span = PerfTraceSpan::start_if(self.is_trace_enabled());
        let handle = match self.read_parallel(
            "resolve_vault_file_handle",
            |read| read.resolve_vault_file_handle(relative_path),
            |core| core.resolve_vault_file_handle(relative_path),
        ) {
            Ok(resolved) => resolved,
            Err(error) => {
                self.record_media_probe_error("vault", &error);
                return Err(error);
            }
        };
        let outcome = handle.probe_media().map_err(CoreBridgeError::from);
        self.record_media_probe_diagnostics("vault", &outcome, trace_span);
        outcome.map(MediaProbeReportDto::from)
    }

    /// Emits privacy-safe `Trace` timing and `Warn` integrity/failure diagnostics for off-lock
    /// media probes without logging file paths, filenames, or user content.
    fn record_media_probe_diagnostics(
        &self,
        source_kind: &str,
        outcome: &Result<MediaProbeReport, CoreBridgeError>,
        trace_span: PerfTraceSpan,
    ) {
        match outcome {
            Ok(report) => {
                trace_span.finish_with(|_, duration_ms| {
                    let _ = self.log_event_lazy(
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
                    let _ = self.log_event_lazy(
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

    /// Emits a privacy-safe `Warn` diagnostic when an off-lock media probe fails.
    fn record_media_probe_error(&self, source_kind: &str, error: &CoreBridgeError) {
        let _ = self.log_event_lazy(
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

    /// Reads a bounded vault file encoded as base64 off-lock for plugin previews.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, the file is missing, or size exceeds bounds.
    pub fn read_vault_file_base64(
        &self,
        relative_path: &str,
    ) -> Result<VaultBinaryFileDto, CoreBridgeError> {
        let handle = self.read_parallel(
            "resolve_vault_file_handle",
            |read| read.resolve_vault_file_handle(relative_path),
            |core| core.resolve_vault_file_handle(relative_path),
        )?;
        Ok(VaultBinaryFileDto::from(handle.read_base64()?))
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
        let handle = self.read_parallel(
            "resolve_vault_file_handle",
            |read| read.resolve_vault_file_handle(relative_path),
            |core| core.resolve_vault_file_handle(relative_path),
        )?;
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
        let handle = self.read_parallel(
            "resolve_vault_file_handle",
            |read| read.resolve_vault_file_handle(relative_path),
            |core| core.resolve_vault_file_handle(relative_path),
        )?;
        let content_type = handle.content_type();
        match handle.read_conditional(if_none_match, range_header)? {
            ConditionalFileRead::Full { body, etag } => Ok(ConditionalBinaryResponse::Full {
                body,
                content_type,
                etag,
                supports_ranges: true,
            }),
            ConditionalFileRead::NotModified { etag } => {
                Ok(ConditionalBinaryResponse::NotModified { etag })
            }
            ConditionalFileRead::Partial {
                body,
                end,
                etag,
                start,
                total_size,
            } => Ok(ConditionalBinaryResponse::Partial {
                body,
                content_type,
                end,
                etag,
                start,
                total_size,
            }),
            ConditionalFileRead::RangeNotSatisfiable { total_size } => {
                Ok(ConditionalBinaryResponse::RangeNotSatisfiable { total_size })
            }
        }
    }

    /// Resolves and verifies a self-contained off-lock handle to an existing contained vault file.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, the path is unsafe or excluded, or the
    /// file does not exist.
    pub fn resolve_vault_file_handle(
        &self,
        relative_path: &str,
    ) -> Result<ResolvedVaultFileHandle, CoreBridgeError> {
        self.read_parallel(
            "resolve_vault_file_handle",
            |read| read.resolve_vault_file_handle(relative_path),
            |core| core.resolve_vault_file_handle(relative_path),
        )
    }

    /// Resolves and verifies the canonical filesystem path of an existing vault file.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, the path is unsafe, or the file does not exist.
    pub fn resolve_vault_file_path(&self, relative_path: &str) -> Result<PathBuf, CoreBridgeError> {
        self.read_parallel(
            "resolve_vault_file_path",
            |read| {
                read.resolve_vault_file_handle(relative_path)
                    .map(|handle| handle.canonical_path().to_path_buf())
            },
            |core| core.resolve_vault_file_path(relative_path),
        )
    }

    /// Saves an unmodified plain-text non-`.nom` vault file atomically after verifying
    /// `expected_revision`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, `expected_revision` is invalid or stale,
    /// path targets `.nom`, or disk persistence fails.
    pub fn save_raw_text_file(
        &self,
        relative_path: &str,
        content: &str,
        expected_revision: &str,
    ) -> Result<RawTextFileDetailDto, CoreBridgeError> {
        self.mutate_core("save_raw_text_file", |api| {
            api.save_raw_text_file(relative_path, content, expected_revision)
        })
        .map(RawTextFileDetailDto::from)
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
        let entries = self.mutate_core("set_file_handler", |api| {
            api.set_file_handler(extension, handler)
        })?;
        Ok(entries
            .into_iter()
            .map(FileHandlerPreferenceDto::from)
            .collect())
    }

    /// Persists a local link handling override (`"external"`, `"none"`, `"plugin:<id>"`, or `"auto"`).
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when validation, persistence, or state locking fails.
    pub fn set_link_handler(
        &self,
        target: &str,
        handler: &str,
    ) -> Result<Vec<LinkHandlerPreferenceDto>, CoreBridgeError> {
        let entries = self.mutate_core("set_link_handler", |api| {
            api.set_link_handler(target, handler)
        })?;
        Ok(entries
            .into_iter()
            .map(LinkHandlerPreferenceDto::from)
            .collect())
    }

    /// Reads hierarchical XMP tags for one vault image off the writer mutex via WAL parallel reads.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, the path is invalid/excluded/missing, or I/O fails.
    pub fn get_vault_file_tags(
        &self,
        relative_path: &str,
    ) -> Result<VaultFileTagDetailDto, CoreBridgeError> {
        self.read_parallel(
            "get_vault_file_tags",
            |read| read.get_vault_file_tags(relative_path),
            |core| core.get_vault_file_tags(relative_path),
        )
        .map(VaultFileTagDetailDto::from)
    }

    /// Lists indexed image tag summaries and rolled-up counts off the writer mutex via WAL parallel reads.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, `filter` is invalid, or the index is degraded.
    pub fn list_vault_file_tags(
        &self,
        filter: &VaultFileTagFilterDto,
    ) -> Result<VaultFileTagsListingDto, CoreBridgeError> {
        let core_filter = VaultFileTagFilter::from(filter);
        self.read_parallel(
            "list_vault_file_tags",
            |read| read.list_vault_file_tags(&core_filter),
            |core| core.list_vault_file_tags(&core_filter),
        )
        .map(VaultFileTagsListingDto::from)
    }

    /// Replaces hierarchical XMP tags on one vault image through `MutationCoordinator`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, path/tags are invalid, or persistence fails.
    pub fn set_vault_file_tags(
        &self,
        relative_path: &str,
        tags: &[String],
    ) -> Result<VaultFileTagDetailDto, CoreBridgeError> {
        self.mutate_core("set_vault_file_tags", |api| {
            api.set_vault_file_tags(relative_path, tags)
        })
        .map(VaultFileTagDetailDto::from)
    }

    /// Applies bounded tag additions and removals across multiple vault images.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, batch limits are exceeded, or tags fail validation.
    pub fn batch_update_vault_file_tags(
        &self,
        relative_paths: &[String],
        add_tags: &[String],
        remove_tags: &[String],
    ) -> Result<BatchUpdateVaultFileTagsResultDto, CoreBridgeError> {
        self.mutate_core("batch_update_vault_file_tags", |api| {
            api.batch_update_vault_file_tags(relative_paths, add_tags, remove_tags)
        })
        .map(BatchUpdateVaultFileTagsResultDto::from)
    }

    /// Reads hierarchical XMP tags for one vault image on behalf of `plugin_id` (`file:read`).
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the plugin lacks `file:read` or reading fails.
    pub fn plugin_get_vault_file_tags(
        &self,
        plugin_id: &str,
        relative_path: &str,
    ) -> Result<VaultFileTagDetailDto, CoreBridgeError> {
        self.read_core("plugin_get_vault_file_tags", |api| {
            api.plugin_get_vault_file_tags(plugin_id, relative_path)
        })
        .map(VaultFileTagDetailDto::from)
    }

    /// Lists indexed image tags and rolled-up counts on behalf of `plugin_id` (`file:read`).
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the plugin lacks `file:read` or querying fails.
    pub fn plugin_list_vault_file_tags(
        &self,
        plugin_id: &str,
        filter: &VaultFileTagFilterDto,
    ) -> Result<VaultFileTagsListingDto, CoreBridgeError> {
        let core_filter = VaultFileTagFilter::from(filter);
        self.read_core("plugin_list_vault_file_tags", |api| {
            api.plugin_list_vault_file_tags(plugin_id, &core_filter)
        })
        .map(VaultFileTagsListingDto::from)
    }

    /// Replaces hierarchical XMP tags for one vault image on behalf of `plugin_id` (`file:write`).
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the plugin lacks `file:write` or persistence fails.
    pub fn plugin_set_vault_file_tags(
        &self,
        plugin_id: &str,
        relative_path: &str,
        tags: &[String],
    ) -> Result<VaultFileTagDetailDto, CoreBridgeError> {
        self.mutate_core("plugin_set_vault_file_tags", |api| {
            api.plugin_set_vault_file_tags(plugin_id, relative_path, tags)
        })
        .map(VaultFileTagDetailDto::from)
    }

    /// Applies bounded tag additions and removals across multiple vault images on behalf of
    /// `plugin_id` (`file:write`).
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the plugin lacks `file:write`, batch limits fail, or tags are invalid.
    pub fn plugin_batch_update_vault_file_tags(
        &self,
        plugin_id: &str,
        relative_paths: &[String],
        add_tags: &[String],
        remove_tags: &[String],
    ) -> Result<BatchUpdateVaultFileTagsResultDto, CoreBridgeError> {
        self.mutate_core("plugin_batch_update_vault_file_tags", |api| {
            api.plugin_batch_update_vault_file_tags(
                plugin_id,
                relative_paths,
                add_tags,
                remove_tags,
            )
        })
        .map(BatchUpdateVaultFileTagsResultDto::from)
    }
}

/// Returns true when `raw_path` targets a `.nom` filename (case-insensitive ASCII suffix).
fn has_nom_file_suffix(raw_path: &str) -> bool {
    let trimmed = raw_path.trim();
    trimmed.len() > 4
        && trimmed
            .as_bytes()
            .last_chunk::<4>()
            .is_some_and(|suffix| suffix.eq_ignore_ascii_case(b".nom"))
}
