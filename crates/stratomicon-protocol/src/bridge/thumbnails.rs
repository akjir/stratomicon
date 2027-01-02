// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Off-lock central thumbnail resolution, cache management, and Tier B structured file previews
//! on [`CoreBridge`].

use std::fs;
#[cfg(windows)]
use std::os::windows::fs::MetadataExt;
use std::path::{Component, Path};
use std::time::{Instant, UNIX_EPOCH};

use stratomicon_core::{
    build_nom_entity_preview, build_regular_file_preview, if_none_match_matches, CoreError,
    CoreReadSession, FilePreview, LogLevel, LogSubsystem, OpenedVaultFile, PreparedThumbnailJob,
    Revision, ThumbnailHeadResolution, ThumbnailResolution, ThumbnailRuntime,
    CONTENT_REVISION_PREFIX,
};

use crate::bridge::{CoreBridge, CoreBridgeError};
use crate::telemetry::LockAccessKind;
use crate::thumbnails::{
    parse_thumbnail_bucket, ConditionalThumbnailResponse, FilePreviewDto, SystemThumbnailContext,
    ThumbnailCacheStatsDto, ThumbnailClearReportDto, ThumbnailResolutionDto,
};

/// Windows `FILE_ATTRIBUTE_REPARSE_POINT` bit identifying symlinks and junctions.
#[cfg(windows)]
const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;

/// Domain separation prefix matching `stratomicon_library::compute_thumbnail_cache_key`.
const THUMBNAIL_CACHE_KEY_DOMAIN: &[u8] = b"stratomicon-thumbnail-cache-v1";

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

    /// Resolves bodyless vault thumbnail `HEAD` metadata off-lock with conditional `If-None-Match`
    /// (`304`) handling, validating only cached PNG header/trailer bytes on disk cache hits.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] on invalid bucket, exclusion, missing file, stale vault epoch,
    /// or strict thumbnail generation failure.
    pub fn head_vault_thumbnail_conditional(
        &self,
        relative_path: &str,
        bucket_name: &str,
        if_none_match: Option<&str>,
    ) -> Result<ConditionalThumbnailResponse, CoreBridgeError> {
        let started = Instant::now();
        let outcome = self.resolve_vault_thumbnail_conditional_inner(
            relative_path,
            bucket_name,
            if_none_match,
            true,
        );
        if let Err(ref error) = outcome {
            self.log_vault_thumbnail_failure(bucket_name, None, error, started);
        }
        outcome
    }

    /// Builds a pure-data Tier B [`FilePreviewDto`] for a vault file, `.nom` entity, or vault
    /// folder, executing regular-file and `.nom` preview disk/index I/O off the single-writer
    /// mutex via [`stratomicon_core::CoreReadHandle`] whenever possible.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, the path is invalid/excluded, or I/O fails.
    pub fn inspect_vault_file_preview(
        &self,
        relative_path: &str,
    ) -> Result<FilePreviewDto, CoreBridgeError> {
        if self.core.is_poisoned() {
            return Err(CoreBridgeError::StateUnavailable);
        }
        let trimmed = relative_path.trim().trim_end_matches('/');
        if !trimmed.is_empty() {
            if let Some(handle) = self.read_handle_nonblocking() {
                let session = handle.begin_read();
                match try_inspect_vault_file_preview_parallel(&session, trimmed) {
                    Ok(Some(preview)) => {
                        let wait_ns = session.sync_wait_ns();
                        self.telemetry.record(
                            "inspect_vault_file_preview",
                            LockAccessKind::ParallelRead,
                            wait_ns,
                            0,
                        );
                        return Ok(FilePreviewDto::from(preview));
                    }
                    Ok(None) => {}
                    Err(error) => {
                        let wait_ns = session.sync_wait_ns();
                        self.telemetry.record(
                            "inspect_vault_file_preview",
                            LockAccessKind::ParallelRead,
                            wait_ns,
                            0,
                        );
                        return Err(CoreBridgeError::Core(error));
                    }
                }
            }
        }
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
    /// Checks `If-None-Match` against the deterministic cache `ETag` before reading cached PNG
    /// bytes or invoking thumbnail generation whenever the client supplies a non-wildcard validator
    /// and the target remains a bounded regular non-symlink file inside the vault root.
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
        let started = Instant::now();
        let outcome = self.resolve_vault_thumbnail_conditional_inner(
            relative_path,
            bucket_name,
            if_none_match,
            false,
        );
        if let Err(ref error) = outcome {
            self.log_vault_thumbnail_failure(bucket_name, None, error, started);
        }
        outcome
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
            let prepared = self.read_core("prepare_vault_thumbnail", |core| {
                match core.prepare_vault_thumbnail(relative_path, bucket, caller_plugin_id) {
                    Ok(job) => Ok(Some((job, core.thumbnail_runtime()))),
                    Err(CoreError::ThumbnailUnsupportedType) => Ok(None),
                    Err(error) => Err(error),
                }
            })?;
            let Some((job, runtime)) = prepared else {
                return Ok(ThumbnailResolution::Unsupported {
                    animated: false,
                    mime_type: unsupported_thumbnail_mime_for_path(relative_path),
                });
            };
            let resolution = runtime.execute_job(&job)?;
            self.verify_thumbnail_vault_epoch(job.vault_epoch)?;
            Ok(resolution)
        })();
        if let Err(ref error) = outcome {
            self.log_vault_thumbnail_failure(bucket_name, caller_plugin_id, error, started);
        }
        outcome
    }

    /// Records a sanitized `thumbnail.failed` warning for operational vault thumbnail failures,
    /// skipping clean `thumbnail_unsupported_type` outcomes.
    fn log_vault_thumbnail_failure(
        &self,
        bucket_name: &str,
        caller_plugin_id: Option<&str>,
        error: &CoreBridgeError,
        started: Instant,
    ) {
        if matches!(
            error,
            CoreBridgeError::Core(CoreError::ThumbnailUnsupportedType)
        ) {
            return;
        }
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

    /// Executes conditional vault thumbnail resolution, attempting deterministic `ETag` matching
    /// prior to reading cached PNG bytes or invoking a thumbnail provider.
    fn resolve_vault_thumbnail_conditional_inner(
        &self,
        relative_path: &str,
        bucket_name: &str,
        if_none_match: Option<&str>,
        is_head: bool,
    ) -> Result<ConditionalThumbnailResponse, CoreBridgeError> {
        let bucket = parse_thumbnail_bucket(bucket_name)?;
        let prepared = self.read_core("prepare_vault_thumbnail", |core| {
            match core.prepare_vault_thumbnail(relative_path, bucket, None) {
                Ok(job) => Ok(Some((job, core.thumbnail_runtime()))),
                Err(CoreError::ThumbnailUnsupportedType) => Ok(None),
                Err(error) => Err(error),
            }
        })?;
        let Some((job, runtime)) = prepared else {
            return Ok(ConditionalThumbnailResponse::Unsupported {
                animated: false,
                mime_type: unsupported_thumbnail_mime_for_path(relative_path),
            });
        };
        if let Some(etag) = try_match_conditional_thumbnail_etag(&job, &runtime, if_none_match) {
            self.verify_thumbnail_vault_epoch(job.vault_epoch)?;
            return Ok(ConditionalThumbnailResponse::NotModified { etag });
        }
        if is_head {
            let resolution = runtime.execute_head_job(&job)?;
            self.verify_thumbnail_vault_epoch(job.vault_epoch)?;
            return Ok(match resolution {
                ThumbnailHeadResolution::Ready(meta) => {
                    if if_none_match_matches(if_none_match, &meta.etag) {
                        ConditionalThumbnailResponse::NotModified { etag: meta.etag }
                    } else {
                        ConditionalThumbnailResponse::Head {
                            animated: meta.animated,
                            cache_hit: meta.cache_hit,
                            content_length: meta.content_length,
                            content_type: meta.content_type,
                            etag: meta.etag,
                            height: meta.height,
                            provider_id: meta.provider_id,
                            source_height: meta.source_height,
                            source_width: meta.source_width,
                            width: meta.width,
                        }
                    }
                }
                ThumbnailHeadResolution::Unsupported {
                    animated,
                    mime_type,
                } => ConditionalThumbnailResponse::Unsupported {
                    animated,
                    mime_type,
                },
            });
        }
        let resolution = runtime.execute_job(&job)?;
        self.verify_thumbnail_vault_epoch(job.vault_epoch)?;
        match resolution {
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

    /// Confirms the active vault epoch did not advance while thumbnail work ran off-lock via the
    /// lock-free [`stratomicon_core::CoreReadHandle::current_vault_epoch`] atomic load.
    fn verify_thumbnail_vault_epoch(&self, expected_epoch: u64) -> Result<(), CoreBridgeError> {
        if self.core.is_poisoned() {
            return Err(CoreBridgeError::StateUnavailable);
        }
        let current_epoch = if let Some(handle) = self.read_handle.get() {
            handle.current_vault_epoch()
        } else {
            self.read_core(
                "verify_thumbnail_vault_epoch",
                |core| Ok(core.vault_epoch()),
            )?
        };
        if current_epoch != expected_epoch {
            return Err(CoreBridgeError::Core(CoreError::StaleVaultEpoch));
        }
        Ok(())
    }
}

/// Verifies every intermediate ancestor directory of `canonical_path` inside `canonical_root`
/// remains a non-hidden, non-symlink directory before allowing a conditional `304` short-circuit.
fn ancestors_non_symlink_in_root(canonical_path: &Path, canonical_root: &Path) -> bool {
    let Ok(relative) = canonical_path.strip_prefix(canonical_root) else {
        return false;
    };
    let mut current = canonical_root.to_path_buf();
    let mut components = relative.components().peekable();
    let mut leaf_seen = false;
    while let Some(component) = components.next() {
        let Component::Normal(segment) = component else {
            return false;
        };
        let Some(segment_str) = segment.to_str() else {
            return false;
        };
        if segment_str.starts_with('.') {
            return false;
        }
        if components.peek().is_none() {
            leaf_seen = true;
            break;
        }
        current.push(segment);
        let Ok(metadata) = fs::symlink_metadata(&current) else {
            return false;
        };
        if is_symlink_or_reparse_point(&metadata) || !metadata.is_dir() {
            return false;
        }
    }
    leaf_seen
}

/// Appends a little-endian `u64` byte-length prefix followed by `bytes` into `buffer`.
fn append_length_prefixed(buffer: &mut Vec<u8>, bytes: &[u8]) {
    let byte_len = u64::try_from(bytes.len()).unwrap_or(u64::MAX);
    buffer.extend_from_slice(&byte_len.to_le_bytes());
    buffer.extend_from_slice(bytes);
}

/// Computes the exact strong RFC 9110 `ETag` matching `ThumbnailRuntime::execute_job`.
fn compute_deterministic_thumbnail_etag(
    job: &PreparedThumbnailJob,
    size_bytes: u64,
    mtime_ns: u128,
    provider_id: &str,
    provider_version: &str,
) -> String {
    let domain_tag = job.domain.key_tag();
    let bucket_name = job.bucket.as_str();
    let capacity = THUMBNAIL_CACHE_KEY_DOMAIN.len()
        + domain_tag.len()
        + job.canonical_target.len()
        + provider_id.len()
        + provider_version.len()
        + bucket_name.len()
        + (6 * 8)
        + 8
        + 16;
    let mut payload = Vec::with_capacity(capacity);
    append_length_prefixed(&mut payload, THUMBNAIL_CACHE_KEY_DOMAIN);
    append_length_prefixed(&mut payload, domain_tag.as_bytes());
    append_length_prefixed(&mut payload, job.canonical_target.as_bytes());
    payload.extend_from_slice(&size_bytes.to_le_bytes());
    payload.extend_from_slice(&mtime_ns.to_le_bytes());
    append_length_prefixed(&mut payload, provider_id.as_bytes());
    append_length_prefixed(&mut payload, provider_version.as_bytes());
    append_length_prefixed(&mut payload, bucket_name.as_bytes());

    let revision = Revision::from_bytes(&payload);
    let cache_key = revision
        .as_str()
        .strip_prefix(CONTENT_REVISION_PREFIX)
        .unwrap_or_else(|| revision.as_str());
    format!("\"{cache_key}\"")
}

/// Returns `true` when `file_name` ends with a `.nom` extension (ASCII case-insensitive).
fn has_nom_file_extension(file_name: &str) -> bool {
    Path::new(file_name)
        .extension()
        .is_some_and(|extension| extension.eq_ignore_ascii_case("nom"))
}

/// Returns true when `metadata` represents a symlink (or Windows reparse point).
#[cfg(windows)]
fn is_symlink_or_reparse_point(metadata: &fs::Metadata) -> bool {
    metadata.file_type().is_symlink()
        || (metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0
}

/// Returns true when `metadata` represents a symbolic link.
#[cfg(not(windows))]
fn is_symlink_or_reparse_point(metadata: &fs::Metadata) -> bool {
    metadata.file_type().is_symlink()
}

/// Attempts to build a Tier B [`FilePreview`] for a non-empty vault file path strictly off the
/// writer mutex using [`CoreReadSession`].
///
/// Returns `Ok(None)` when the target may be a vault folder, an excluded directory name, or a
/// `.nom` entity whose first discovered cover image hits `core.excluded_paths`, signaling the
/// caller to fall back to [`stratomicon_core::CoreApi::inspect_vault_file_preview`].
fn try_inspect_vault_file_preview_parallel(
    session: &CoreReadSession,
    trimmed_path: &str,
) -> Result<Option<FilePreview>, CoreError> {
    let handle = match session.resolve_vault_file_handle(trimmed_path) {
        Ok(resolved) => resolved,
        Err(error @ (CoreError::PathExcluded | CoreError::VaultNotOpen)) => return Err(error),
        Err(_) => return Ok(None),
    };

    if has_nom_file_extension(handle.file_name()) {
        match session.open_native_nom_file(handle.relative_path()) {
            Ok(OpenedVaultFile::NomEntity { detail, .. }) => {
                let size_bytes = u64::try_from(detail.raw_nom.len()).unwrap_or(u64::MAX);
                let preview = build_nom_entity_preview(&detail, size_bytes);
                if let Some(cover_path) = preview.cover_relative_path.as_deref() {
                    if matches!(
                        session.resolve_vault_file_handle(cover_path),
                        Err(CoreError::PathExcluded)
                    ) {
                        return Ok(None);
                    }
                }
                return Ok(Some(preview));
            }
            Err(CoreError::VaultNotOpen) => return Err(CoreError::VaultNotOpen),
            Ok(_) | Err(_) => {
                return build_regular_file_preview(
                    handle.canonical_path(),
                    handle.file_name(),
                    "text/plain",
                )
                .map(Some);
            }
        }
    }

    build_regular_file_preview(
        handle.canonical_path(),
        handle.file_name(),
        handle.content_type(),
    )
    .map(Some)
}

/// Attempts to match a non-wildcard `If-None-Match` validator against the deterministic cache
/// `ETag` of `job` using only `symlink_metadata`, avoiding disk cache reads and provider runs.
fn try_match_conditional_thumbnail_etag(
    job: &PreparedThumbnailJob,
    runtime: &ThumbnailRuntime,
    if_none_match: Option<&str>,
) -> Option<String> {
    let trimmed_header = if_none_match?.trim();
    if trimmed_header.is_empty() || trimmed_header == "*" {
        return None;
    }
    if let Some(root) = job.canonical_root.as_deref() {
        if !ancestors_non_symlink_in_root(&job.canonical_path, root) {
            return None;
        }
    }
    let metadata = fs::symlink_metadata(&job.canonical_path).ok()?;
    if is_symlink_or_reparse_point(&metadata) || !metadata.is_file() {
        return None;
    }
    let size_bytes = metadata.len();
    if size_bytes > job.config.max_source_bytes {
        return None;
    }
    let mtime_ns = metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |duration| duration.as_nanos());
    let (provider_tag, provider_version) = match &job.plugin_provider {
        Some((resolved, _)) => (
            format!("plugin:{}", resolved.plugin_id),
            resolved
                .package_sha256
                .clone()
                .unwrap_or_else(|| resolved.version.clone()),
        ),
        None => (
            runtime.os_backend().backend_name().to_owned(),
            "1".to_owned(),
        ),
    };
    let etag = compute_deterministic_thumbnail_etag(
        job,
        size_bytes,
        mtime_ns,
        &provider_tag,
        &provider_version,
    );
    if_none_match_matches(if_none_match, &etag).then_some(etag)
}

/// Returns the canonical MIME label for a vault path short-circuited as thumbnail-unsupported.
fn unsupported_thumbnail_mime_for_path(relative_path: &str) -> String {
    match Path::new(relative_path)
        .extension()
        .and_then(|extension| extension.to_str())
    {
        Some(extension) if extension.eq_ignore_ascii_case("svg") => "image/svg+xml".to_owned(),
        Some(extension) if extension.eq_ignore_ascii_case("nom") => "text/plain".to_owned(),
        _ => "application/octet-stream".to_owned(),
    }
}
