// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Off-lock central thumbnail resolution, cache management, and Tier B structured file previews
//! on [`CoreBridge`].

use std::time::Instant;

use stratomicon_core::{
    if_none_match_matches, CoreError, LogLevel, LogSubsystem, ThumbnailResolution,
};

use crate::bridge::{CoreBridge, CoreBridgeError};
use crate::thumbnails::{
    parse_thumbnail_bucket, ConditionalThumbnailResponse, FilePreviewDto, SystemThumbnailContext,
    ThumbnailCacheStatsDto, ThumbnailClearReportDto, ThumbnailResolutionDto,
};

impl CoreBridge {
    /// Clears every cached thumbnail file across both `vault/` and `system/` partitions on disk.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when locking fails or the cache root is symlinked.
    pub fn clear_thumbnail_cache(&self) -> Result<ThumbnailClearReportDto, CoreBridgeError> {
        let runtime = self.read_core("clear_thumbnail_cache_runtime", |core| {
            Ok(core.thumbnail_runtime())
        })?;
        let report = runtime.clear_all()?;
        let _ = self.log_event_lazy(
            LogLevel::Info,
            LogSubsystem::Core,
            "thumbnail.cache.cleared",
            None,
            |fields| {
                fields.insert(
                    "deleted_files".to_owned(),
                    report.removed_entries.to_string(),
                );
                fields.insert(
                    "reclaimed_bytes".to_owned(),
                    report.removed_bytes.to_string(),
                );
                fields.insert("scope".to_owned(), "all".to_owned());
            },
        );
        Ok(ThumbnailClearReportDto::from(report))
    }

    /// Returns live disk usage statistics across both `vault/` and `system/` thumbnail cache partitions.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError::StateUnavailable`] when the internal core lock is poisoned.
    pub fn get_thumbnail_cache_stats(&self) -> Result<ThumbnailCacheStatsDto, CoreBridgeError> {
        let (runtime, config) = self.read_core("get_thumbnail_cache_stats", |core| {
            Ok((core.thumbnail_runtime(), core.thumbnail_config()))
        })?;
        Ok(ThumbnailCacheStatsDto::from(runtime.stats(config)))
    }

    /// Resolves a vault thumbnail off the [`stratomicon_core::CoreApi`] mutex lock, returning
    /// base64-encoded sanitized PNG bytes and metadata or a clean `unsupported` status.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] on invalid bucket, missing/excluded file, stale vault epoch,
    /// strict OS backend failure, WASM provider failure, timeout, or invalid output.
    pub fn get_vault_thumbnail(
        &self,
        relative_path: &str,
        bucket_name: &str,
    ) -> Result<ThumbnailResolutionDto, CoreBridgeError> {
        self.execute_vault_thumbnail_resolution(relative_path, bucket_name, None)
            .map(ThumbnailResolutionDto::from)
    }

    /// Builds a pure-data Tier B [`FilePreviewDto`] for a vault file, `.nom` entity, or vault folder.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, the path is invalid/excluded, or I/O fails.
    pub fn inspect_vault_file_preview(
        &self,
        relative_path: &str,
    ) -> Result<FilePreviewDto, CoreBridgeError> {
        self.read_core("inspect_vault_file_preview", |core| {
            core.inspect_vault_file_preview(relative_path, None)
        })
        .map(FilePreviewDto::from)
    }

    /// Resolves a vault thumbnail on behalf of `plugin_id`, enforcing `file:read` and executing
    /// thumbnail generation strictly off the [`stratomicon_core::CoreApi`] mutex lock.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] on permission denial, invalid bucket, exclusion, stale epoch,
    /// or strict thumbnail generation failure.
    pub fn plugin_get_vault_thumbnail(
        &self,
        plugin_id: &str,
        relative_path: &str,
        bucket_name: &str,
    ) -> Result<ThumbnailResolutionDto, CoreBridgeError> {
        self.execute_vault_thumbnail_resolution(relative_path, bucket_name, Some(plugin_id))
            .map(ThumbnailResolutionDto::from)
    }

    /// Builds a pure-data Tier B [`FilePreviewDto`] on behalf of `plugin_id`, enforcing `file:read`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when `file:read` is denied, no vault is open, or the path fails.
    pub fn plugin_inspect_vault_file_preview(
        &self,
        plugin_id: &str,
        relative_path: &str,
    ) -> Result<FilePreviewDto, CoreBridgeError> {
        self.read_core("plugin_inspect_vault_file_preview", |core| {
            core.inspect_vault_file_preview(relative_path, Some(plugin_id))
        })
        .map(FilePreviewDto::from)
    }

    /// Prepares shared thumbnail runtime handles and optional `supports_system_files` WASM provider
    /// for desktop `stratomicon-app` `system_fs` thumbnails under one short read lock.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when locking fails or a matched plugin WASM provider fails preparation.
    pub fn prepare_system_thumbnail_context(
        &self,
        file_name: &str,
        mime_type: Option<&str>,
    ) -> Result<SystemThumbnailContext, CoreBridgeError> {
        self.read_core("prepare_system_thumbnail_context", |core| {
            let plugin_provider = core.prepare_system_thumbnail_provider(file_name, mime_type)?;
            Ok(SystemThumbnailContext {
                config: core.thumbnail_config(),
                plugin_provider,
                runtime: core.thumbnail_runtime(),
                vault_epoch: core.vault_epoch(),
            })
        })
    }

    /// Resolves a vault thumbnail off-lock with HTTP/protocol conditional `If-None-Match` (`304`)
    /// handling for `GET /api/thumbnails/vault/{bucket}/{*relative_path}` and `stratomicon-plugin://`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] on invalid bucket, exclusion, missing file, stale vault epoch,
    /// or strict thumbnail generation failure.
    pub fn resolve_vault_thumbnail_conditional(
        &self,
        relative_path: &str,
        bucket_name: &str,
        if_none_match: Option<&str>,
    ) -> Result<ConditionalThumbnailResponse, CoreBridgeError> {
        match self.execute_vault_thumbnail_resolution(relative_path, bucket_name, None)? {
            ThumbnailResolution::Ready(artifact) => {
                if if_none_match_matches(if_none_match, &artifact.etag) {
                    Ok(ConditionalThumbnailResponse::NotModified {
                        etag: artifact.etag,
                    })
                } else {
                    Ok(ConditionalThumbnailResponse::Ready(artifact))
                }
            }
            ThumbnailResolution::Unsupported {
                animated,
                mime_type,
            } => Ok(ConditionalThumbnailResponse::Unsupported {
                animated,
                mime_type,
            }),
        }
    }

    /// Shuts down any idle OS thumbnailer helper workers cleanly without blocking if core is poisoned.
    pub fn shutdown_thumbnail_workers(&self) {
        if let Ok(runtime) = self.read_core("shutdown_thumbnail_workers", |core| {
            Ok(core.thumbnail_runtime())
        }) {
            runtime.shutdown_idle_workers();
        }
    }

    /// Locks [`stratomicon_core::CoreApi`] strictly to prepare a vault thumbnail job, executes the
    /// job off-lock on [`ThumbnailRuntime`], and verifies that `vault_epoch` did not advance mid-flight.
    fn execute_vault_thumbnail_resolution(
        &self,
        relative_path: &str,
        bucket_name: &str,
        caller_plugin_id: Option<&str>,
    ) -> Result<ThumbnailResolution, CoreBridgeError> {
        let started = Instant::now();
        let outcome = (|| -> Result<ThumbnailResolution, CoreBridgeError> {
            let bucket = parse_thumbnail_bucket(bucket_name)?;
            let (job, runtime) = self.read_core("prepare_vault_thumbnail", |core| {
                let prepared =
                    core.prepare_vault_thumbnail(relative_path, bucket, caller_plugin_id)?;
                Ok((prepared, core.thumbnail_runtime()))
            })?;
            let resolution = runtime.execute_job(&job)?;
            let current_epoch =
                self.read_core(
                    "verify_thumbnail_vault_epoch",
                    |core| Ok(core.vault_epoch()),
                )?;
            if current_epoch != job.vault_epoch {
                return Err(CoreBridgeError::Core(CoreError::StaleVaultEpoch));
            }
            Ok(resolution)
        })();
        if let Err(ref error) = outcome {
            let duration_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
            let _ = self.log_event_lazy(
                LogLevel::Warn,
                LogSubsystem::Core,
                "thumbnail.failed",
                Some(error.public_message()),
                |fields| {
                    fields.insert("domain".to_owned(), "vault".to_owned());
                    fields.insert("bucket".to_owned(), bucket_name.to_owned());
                    fields.insert("error_code".to_owned(), error.code().to_owned());
                    fields.insert("duration_ms".to_owned(), duration_ms.to_string());
                    if let Some(plugin_id) = caller_plugin_id {
                        fields.insert("plugin_id".to_owned(), plugin_id.to_owned());
                    }
                },
            );
        }
        outcome
    }
}
