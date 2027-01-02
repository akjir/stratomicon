// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Off-lock [`ThumbnailRuntime`] orchestrating disk cache lookups, singleflight deduplication,
//! bounded worker concurrency, WASM `thumbnail_provider` execution, OS thumbnailer dispatch,
//! host PNG sanitization, and strict error propagation (no silent fallback).

use std::env;
use std::fs;
use std::io::{ErrorKind, Read};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, RwLock};
use std::time::Instant;

use serde_json::{json, Value as JsonValue};
use stratomicon_library::{
    compute_thumbnail_cache_key, decode_base64_strict, inspect_image_header,
    is_video_container_mime, mime_matches_media_container, sanitize_png_thumbnail,
    sanitize_single_line_label, sniff_media_container_family, MediaContainerFamily,
    ThumbnailBucket,
};
use stratomicon_plugin::{encode_rgba_to_png, PreparedWasmInvocation, WasmFileInput};

use crate::error::CoreError;
use crate::fs_util::{
    canonicalize_contained_regular_file_retrying, is_symlink_or_reparse_point,
    open_regular_file_nofollow, read_regular_file_bounded_bytes, retry_windows_transient_io,
    strip_path_prefix_with_case,
};
use crate::logging::{format_duration_ms, DeferredLogQueue, LogLevel, LogSubsystem};
use crate::storage::files::is_strictly_contained_non_hidden_path;

use super::cache::{
    self, CacheQuotaTracker, SingleflightFailure, SingleflightOutcome, SingleflightRegistry,
    SingleflightRole, StagingFileGuard, ThumbnailExecutionGate,
};
use super::os_backend::OsThumbnailBackend;
#[cfg(target_os = "linux")]
use super::os_linux::LinuxOsThumbnailBackend;
#[cfg(target_os = "windows")]
use super::os_windows::WindowsOsThumbnailBackend;
use super::types::{
    OsThumbnailOutcome, OsThumbnailRequest, PreparedThumbnailJob, ThumbnailArtifact,
    ThumbnailCacheStats, ThumbnailClearReport, ThumbnailConfig, ThumbnailDomain,
    ThumbnailHeadMetadata, ThumbnailHeadResolution, ThumbnailResolution,
    DEFAULT_VIDEO_THUMBNAIL_MAX_SOURCE_MB,
};

/// Maximum leading bytes read from a source file to inspect natural image dimensions and animation (`64 KiB`).
const SOURCE_HEADER_SNIFF_BYTES: usize = 64 * 1024;

/// Maximum sanitized characters retained in WASM or OS provider error diagnostics.
const MAX_PROVIDER_DETAIL_BYTES: usize = 160;

/// Maximum natural source raster edge length in pixels admitted to thumbnail decoders (`16,384 px`).
const MAX_THUMBNAIL_SOURCE_EDGE_PX: u32 = 16_384;

/// Maximum natural source raster pixel count (`width * height`) admitted to thumbnail decoders (`100 MP`).
const MAX_THUMBNAIL_SOURCE_PIXELS: u64 = 100_000_000;

/// Strict fail-closed backend returned when no OS thumbnail bridge is available or registered.
#[cfg(not(any(target_os = "linux", target_os = "windows")))]
struct UnconfiguredOsThumbnailBackend;

#[cfg(not(any(target_os = "linux", target_os = "windows")))]
impl OsThumbnailBackend for UnconfiguredOsThumbnailBackend {
    fn backend_name(&self) -> &'static str {
        if cfg!(target_os = "android") {
            "os:android:unconfigured"
        } else {
            "os:unsupported"
        }
    }

    fn generate_thumbnail(
        &self,
        _request: &OsThumbnailRequest,
    ) -> Result<OsThumbnailOutcome, CoreError> {
        Err(CoreError::ThumbnailOsBackendUnavailable {
            detail: "no operating system thumbnail backend is registered for this platform".into(),
        })
    }
}

/// Constructs the default native [`OsThumbnailBackend`] for the active compilation target.
#[must_use]
pub fn default_os_thumbnail_backend() -> Arc<dyn OsThumbnailBackend> {
    #[cfg(target_os = "linux")]
    {
        Arc::new(LinuxOsThumbnailBackend::new())
    }
    #[cfg(target_os = "windows")]
    {
        Arc::new(WindowsOsThumbnailBackend::new())
    }
    #[cfg(not(any(target_os = "linux", target_os = "windows")))]
    {
        Arc::new(UnconfiguredOsThumbnailBackend)
    }
}

/// Thread-safe, lock-isolated thumbnail execution runtime shared across [`crate::CoreApi`],
/// `CoreBridge`, and `stratomicon-app` desktop `system_fs` thumbnails.
pub struct ThumbnailRuntime {
    cache_quota: CacheQuotaTracker,
    cache_root: RwLock<Option<PathBuf>>,
    gate: ThumbnailExecutionGate,
    log_queue: Option<DeferredLogQueue>,
    os_backend: RwLock<Arc<dyn OsThumbnailBackend>>,
    singleflight: SingleflightRegistry,
}

impl ThumbnailRuntime {
    /// Creates a new [`ThumbnailRuntime`] using the platform's default [`OsThumbnailBackend`].
    #[must_use]
    pub fn new() -> Self {
        Self {
            cache_quota: CacheQuotaTracker::new(),
            cache_root: RwLock::new(None),
            gate: ThumbnailExecutionGate::new(),
            log_queue: None,
            os_backend: RwLock::new(default_os_thumbnail_backend()),
            singleflight: SingleflightRegistry::new(),
        }
    }

    /// Creates a new [`ThumbnailRuntime`] wired to `log_queue` for zero-alloc diagnostic logging.
    #[must_use]
    pub(crate) fn with_log_queue(log_queue: DeferredLogQueue) -> Self {
        Self {
            cache_quota: CacheQuotaTracker::with_log_queue(log_queue.clone()),
            cache_root: RwLock::new(None),
            gate: ThumbnailExecutionGate::new(),
            log_queue: Some(log_queue),
            os_backend: RwLock::new(default_os_thumbnail_backend()),
            singleflight: SingleflightRegistry::new(),
        }
    }

    /// Returns the active disposable cache root directory (falling back to a process-scoped temp
    /// directory when no explicit `<app_local_data_dir>/caches/thumbnails` has been configured).
    #[must_use]
    pub fn cache_root(&self) -> PathBuf {
        if let Ok(guard) = self.cache_root.read() {
            if let Some(configured) = guard.as_ref() {
                return configured.clone();
            }
        }
        env::temp_dir()
            .join("stratomicon-thumbnails")
            .join(format!("pid-{}", std::process::id()))
    }

    /// Deletes all cached thumbnail files across both `vault/` and `system/` partitions.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the cache root is symlinked.
    pub fn clear_all(&self) -> Result<ThumbnailClearReport, CoreError> {
        cache::clear_all_cache(&self.cache_root(), &self.cache_quota)
    }

    /// Deletes all cached thumbnails belonging strictly to `vault_id`.
    #[must_use]
    pub fn clear_vault(&self, vault_id: &str) -> ThumbnailClearReport {
        cache::clear_vault_cache(&self.cache_root(), vault_id, &self.cache_quota)
    }

    /// Executes a prepared vault or system thumbnail `HEAD` probe completely off the
    /// [`crate::CoreApi`] mutex, validating only the cached PNG's 33-byte header and 12-byte
    /// `IEND` trailer on disk cache hits without allocating or reading full PNG bytes into RAM.
    ///
    /// On a cache miss, generates and caches the thumbnail so an immediate `GET` hits disk cache,
    /// then projects the sanitized artifact into bodyless [`ThumbnailHeadMetadata`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on source-size violations, symlink/I/O failures, plugin WASM failure,
    /// OS backend unavailability/failure/timeout, or invalid PNG output.
    pub fn execute_head_job(
        &self,
        job: &PreparedThumbnailJob,
    ) -> Result<ThumbnailHeadResolution, CoreError> {
        let started = Instant::now();
        let outcome = self.execute_head_job_inner(job, started);
        if let Err(ref error) = outcome {
            self.log_thumbnail_failed(job, error, started);
        }
        outcome
    }

    /// Executes a prepared vault or system thumbnail job completely off the [`crate::CoreApi`] mutex.
    ///
    /// Enforces source file size bounds, non-symlink verification, disk-cache hit fast path,
    /// singleflight deduplication, bounded worker concurrency, WASM `thumbnail_provider` or OS
    /// thumbnailer dispatch, strict PNG sanitization, and strict error propagation (no fallback).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on source-size violations, symlink/I/O failures, plugin WASM failure,
    /// OS backend unavailability/failure/timeout, or invalid PNG output.
    pub fn execute_job(
        &self,
        job: &PreparedThumbnailJob,
    ) -> Result<ThumbnailResolution, CoreError> {
        let started = Instant::now();
        let outcome = self.execute_job_inner(job, started);
        if let Err(ref error) = outcome {
            self.log_thumbnail_failed(job, error, started);
        }
        outcome
    }

    /// Inner bodyless `HEAD` execution path wrapped by failure logging.
    fn execute_head_job_inner(
        &self,
        job: &PreparedThumbnailJob,
        started: Instant,
    ) -> Result<ThumbnailHeadResolution, CoreError> {
        let context = self.prepare_job_context(job)?;
        if let Some(cached) = cache::read_cached_png_header(
            &context.cache_root,
            &job.domain,
            job.bucket,
            &context.cache_key,
            self.log_queue.as_ref(),
        ) {
            self.log_thumbnail_job_trace(job, started, true, "ready");
            return Ok(ThumbnailHeadResolution::Ready(build_head_metadata(
                HeadMetadataBuildParams {
                    animated: context.source_meta.animated,
                    cache_hit: true,
                    cache_key: context.cache_key,
                    content_length: cached.byte_len,
                    height: cached.height,
                    provider_id: context.provider_tag,
                    source_height: context.source_meta.height,
                    source_width: context.source_meta.width,
                    width: cached.width,
                },
            )));
        }

        match self.singleflight.enter(&context.cache_key)? {
            SingleflightRole::Follower(slot) => match slot.wait_until_done() {
                SingleflightOutcome::Unsupported {
                    animated,
                    mime_type,
                } => {
                    self.log_thumbnail_job_trace(job, started, false, "unsupported");
                    Ok(ThumbnailHeadResolution::Unsupported {
                        animated,
                        mime_type,
                    })
                }
                SingleflightOutcome::Failed(failure) => Err(failure.into_core_error()),
                SingleflightOutcome::Cached => {
                    if let Some(cached) = cache::read_cached_png_header(
                        &context.cache_root,
                        &job.domain,
                        job.bucket,
                        &context.cache_key,
                        self.log_queue.as_ref(),
                    ) {
                        self.log_thumbnail_job_trace(job, started, true, "ready");
                        return Ok(ThumbnailHeadResolution::Ready(build_head_metadata(
                            HeadMetadataBuildParams {
                                animated: context.source_meta.animated,
                                cache_hit: true,
                                cache_key: context.cache_key,
                                content_length: cached.byte_len,
                                height: cached.height,
                                provider_id: context.provider_tag,
                                source_height: context.source_meta.height,
                                source_width: context.source_meta.width,
                                width: cached.width,
                            },
                        )));
                    }
                    self.generate_and_cache(job, context, started)
                        .map(ThumbnailHeadResolution::from)
                }
            },
            SingleflightRole::Leader(guard) => {
                let result = self.generate_and_cache(job, context, started);
                record_singleflight_outcome(&guard, &result);
                result.map(ThumbnailHeadResolution::from)
            }
        }
    }

    /// Inner full `GET` execution path wrapped by failure logging.
    fn execute_job_inner(
        &self,
        job: &PreparedThumbnailJob,
        started: Instant,
    ) -> Result<ThumbnailResolution, CoreError> {
        let context = self.prepare_job_context(job)?;

        if let Some(cached) = cache::read_cached_png(
            &context.cache_root,
            &job.domain,
            job.bucket,
            &context.cache_key,
            self.log_queue.as_ref(),
        ) {
            self.log_thumbnail_job_trace(job, started, true, "ready");
            return Ok(ThumbnailResolution::Ready(build_artifact(
                ArtifactBuildParams {
                    animated: context.source_meta.animated,
                    bytes: cached.bytes,
                    cache_hit: true,
                    cache_key: context.cache_key,
                    height: cached.height,
                    provider_id: context.provider_tag,
                    source_height: context.source_meta.height,
                    source_width: context.source_meta.width,
                    width: cached.width,
                },
            )));
        }

        match self.singleflight.enter(&context.cache_key)? {
            SingleflightRole::Follower(slot) => match slot.wait_until_done() {
                SingleflightOutcome::Unsupported {
                    animated,
                    mime_type,
                } => {
                    self.log_thumbnail_job_trace(job, started, false, "unsupported");
                    Ok(ThumbnailResolution::Unsupported {
                        animated,
                        mime_type,
                    })
                }
                SingleflightOutcome::Failed(failure) => Err(failure.into_core_error()),
                SingleflightOutcome::Cached => {
                    if let Some(cached) = cache::read_cached_png(
                        &context.cache_root,
                        &job.domain,
                        job.bucket,
                        &context.cache_key,
                        self.log_queue.as_ref(),
                    ) {
                        self.log_thumbnail_job_trace(job, started, true, "ready");
                        return Ok(ThumbnailResolution::Ready(build_artifact(
                            ArtifactBuildParams {
                                animated: context.source_meta.animated,
                                bytes: cached.bytes,
                                cache_hit: true,
                                cache_key: context.cache_key,
                                height: cached.height,
                                provider_id: context.provider_tag,
                                source_height: context.source_meta.height,
                                source_width: context.source_meta.width,
                                width: cached.width,
                            },
                        )));
                    }
                    self.generate_and_cache(job, context, started)
                }
            },
            SingleflightRole::Leader(guard) => {
                let result = self.generate_and_cache(job, context, started);
                record_singleflight_outcome(&guard, &result);
                result
            }
        }
    }

    /// Returns a cloned handle to the currently installed [`OsThumbnailBackend`].
    #[must_use]
    pub fn os_backend(&self) -> Arc<dyn OsThumbnailBackend> {
        self.os_backend.read().map_or_else(
            |_| default_os_thumbnail_backend(),
            |guard| Arc::clone(&guard),
        )
    }

    /// Configures the disposable on-disk cache root directory (typically `<app_local_data_dir>/caches/thumbnails`).
    pub fn set_cache_root(&self, directory: PathBuf) {
        if let Ok(mut guard) = self.cache_root.write() {
            *guard = Some(directory);
        }
        self.cache_quota.reset();
    }

    /// Replaces the active [`OsThumbnailBackend`] (used for Android's Kotlin bridge and tests).
    pub fn set_os_backend(&self, backend: Arc<dyn OsThumbnailBackend>) {
        if let Ok(mut guard) = self.os_backend.write() {
            guard.shutdown();
            *guard = backend;
        }
    }

    /// Shuts down any idle background OS thumbnail helper processes (called on `trim_memory` or exit).
    pub fn shutdown_idle_workers(&self) {
        self.os_backend().shutdown();
    }

    /// Returns live disk usage statistics across both `vault/` and `system/` partitions.
    #[must_use]
    pub fn stats(&self, config: ThumbnailConfig) -> ThumbnailCacheStats {
        cache::collect_cache_stats(&self.cache_root(), config.max_cache_bytes)
    }

    /// Runs the winning provider inside the bounded worker gate, sanitizes PNG output, and caches it.
    fn generate_and_cache(
        &self,
        job: &PreparedThumbnailJob,
        context: PreparedJobExecutionContext,
        started: Instant,
    ) -> Result<ThumbnailResolution, CoreError> {
        let _permit = self.gate.acquire()?;
        let PreparedJobExecutionContext {
            cache_key,
            cache_root,
            os_backend,
            provider_tag,
            source_meta,
        } = context;

        if let Some(cached) = cache::read_cached_png(
            &cache_root,
            &job.domain,
            job.bucket,
            &cache_key,
            self.log_queue.as_ref(),
        ) {
            return Ok(ThumbnailResolution::Ready(build_artifact(
                ArtifactBuildParams {
                    animated: source_meta.animated,
                    bytes: cached.bytes,
                    cache_hit: true,
                    cache_key,
                    height: cached.height,
                    provider_id: provider_tag,
                    source_height: source_meta.height,
                    source_width: source_meta.width,
                    width: cached.width,
                },
            )));
        }

        let generated = if let Some((_, prepared_wasm)) = &job.plugin_provider {
            run_wasm_thumbnail_provider(prepared_wasm, job, &provider_tag, &source_meta)?
        } else {
            if !is_safe_for_os_thumbnail_dispatch(
                &job.mime_type,
                source_meta.container_family,
                self.log_queue.as_ref(),
            ) {
                self.log_thumbnail_job_trace(job, started, false, "blocked");
                return Ok(ThumbnailResolution::Unsupported {
                    animated: source_meta.animated,
                    mime_type: job.mime_type.clone(),
                });
            }
            run_os_thumbnail_backend(os_backend.as_ref(), job, &source_meta, &cache_root)?
        };

        let Some(rendered) = generated else {
            self.log_thumbnail_job_trace(job, started, false, "unsupported");
            return Ok(ThumbnailResolution::Unsupported {
                animated: source_meta.animated,
                mime_type: job.mime_type.clone(),
            });
        };

        let sanitized = sanitize_png_thumbnail(&rendered.raw_png, job.bucket.max_output_bytes())
            .map_err(|_| CoreError::ThumbnailInvalidOutput)?;

        cache::write_cached_png(
            &cache_root,
            &job.domain,
            job.bucket,
            &cache_key,
            &sanitized.bytes,
            job.config.max_cache_bytes,
            &self.cache_quota,
        )?;

        if let Some(queue) = self.log_queue.as_ref() {
            let elapsed_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
            let domain_label = match job.domain {
                ThumbnailDomain::System => "system",
                ThumbnailDomain::Vault { .. } => "vault",
            };
            let output_bytes = sanitized.bytes.len();
            let _ = queue.record_lazy(
                LogLevel::Debug,
                LogSubsystem::Core,
                "thumbnail.generated",
                None,
                |fields| {
                    fields.insert("bucket".to_owned(), job.bucket.as_str().to_owned());
                    fields.insert("bytes".to_owned(), output_bytes.to_string());
                    fields.insert("domain".to_owned(), domain_label.to_owned());
                    fields.insert("duration_ms".to_owned(), elapsed_ms.to_string());
                    fields.insert("height".to_owned(), sanitized.height.to_string());
                    fields.insert("provider_id".to_owned(), rendered.provider_id.clone());
                    fields.insert("width".to_owned(), sanitized.width.to_string());
                },
            );
        }

        self.log_thumbnail_job_trace(job, started, false, "ready");
        Ok(ThumbnailResolution::Ready(build_artifact(
            ArtifactBuildParams {
                animated: source_meta.animated,
                bytes: sanitized.bytes,
                cache_hit: false,
                cache_key,
                height: sanitized.height,
                provider_id: rendered.provider_id,
                source_height: rendered.source_height.or(source_meta.height),
                source_width: rendered.source_width.or(source_meta.width),
                width: sanitized.width,
            },
        )))
    }

    /// Emits a zero-alloc gated `TRACE thumbnail.job` timing span when `Trace` logging is active.
    fn log_thumbnail_job_trace(
        &self,
        job: &PreparedThumbnailJob,
        started: Instant,
        cache_hit: bool,
        outcome: &'static str,
    ) {
        let Some(queue) = self.log_queue.as_ref() else {
            return;
        };
        if !queue.allows_core(LogLevel::Trace) {
            return;
        }
        let duration_us = u64::try_from(started.elapsed().as_micros()).unwrap_or(u64::MAX);
        let formatted_ms = format_duration_ms(duration_us);
        let domain_label = match job.domain {
            ThumbnailDomain::System => "system",
            ThumbnailDomain::Vault { .. } => "vault",
        };
        let _ = queue.record_lazy(
            LogLevel::Trace,
            LogSubsystem::Core,
            "thumbnail.job",
            None,
            |fields| {
                fields.insert("bucket".to_owned(), job.bucket.as_str().to_owned());
                fields.insert("cache_hit".to_owned(), cache_hit.to_string());
                fields.insert("domain".to_owned(), domain_label.to_owned());
                fields.insert("duration_ms".to_owned(), formatted_ms);
                fields.insert("duration_us".to_owned(), duration_us.to_string());
                fields.insert("outcome".to_owned(), outcome.to_owned());
            },
        );
    }

    /// Emits a zero-alloc gated `WARN thumbnail.failed` record when off-lock execution fails.
    fn log_thumbnail_failed(
        &self,
        job: &PreparedThumbnailJob,
        error: &CoreError,
        started: Instant,
    ) {
        let Some(queue) = self.log_queue.as_ref() else {
            return;
        };
        let elapsed_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
        let domain_label = match job.domain {
            ThumbnailDomain::System => "system",
            ThumbnailDomain::Vault { .. } => "vault",
        };
        let _ = queue.record_lazy(
            LogLevel::Warn,
            LogSubsystem::Core,
            "thumbnail.failed",
            Some(error.public_message()),
            |fields| {
                fields.insert("bucket".to_owned(), job.bucket.as_str().to_owned());
                fields.insert("domain".to_owned(), domain_label.to_owned());
                fields.insert("duration_ms".to_owned(), elapsed_ms.to_string());
                fields.insert("error_code".to_owned(), error.code().to_owned());
            },
        );
    }

    /// Inspects the source file, enforces size bounds, and computes the deterministic disk cache key.
    fn prepare_job_context(
        &self,
        job: &PreparedThumbnailJob,
    ) -> Result<PreparedJobExecutionContext, CoreError> {
        let source_meta =
            inspect_source_regular_file(&job.canonical_path, job.canonical_root.as_deref())?;
        let max_source_bytes =
            if job.plugin_provider.is_none() && is_video_container_mime(&job.mime_type) {
                job.config
                    .max_source_bytes
                    .max(DEFAULT_VIDEO_THUMBNAIL_MAX_SOURCE_MB.saturating_mul(1024 * 1024))
            } else {
                job.config.max_source_bytes
            };
        if source_meta.size_bytes > max_source_bytes {
            return Err(CoreError::ThumbnailTooLarge {
                length: usize::try_from(source_meta.size_bytes).unwrap_or(usize::MAX),
                max_length: usize::try_from(max_source_bytes).unwrap_or(usize::MAX),
            });
        }
        if let (Some(width), Some(height)) = (source_meta.width, source_meta.height) {
            let pixels = u64::from(width).saturating_mul(u64::from(height));
            if width > MAX_THUMBNAIL_SOURCE_EDGE_PX
                || height > MAX_THUMBNAIL_SOURCE_EDGE_PX
                || pixels > MAX_THUMBNAIL_SOURCE_PIXELS
            {
                return Err(CoreError::ThumbnailTooLarge {
                    length: usize::try_from(pixels).unwrap_or(usize::MAX),
                    max_length: usize::try_from(MAX_THUMBNAIL_SOURCE_PIXELS).unwrap_or(usize::MAX),
                });
            }
        }
        let os_backend = self.os_backend();
        let (provider_tag, provider_version) = match &job.plugin_provider {
            Some((resolved, _)) => (
                format!("plugin:{}", resolved.plugin_id),
                resolved
                    .package_sha256
                    .clone()
                    .unwrap_or_else(|| resolved.version.clone()),
            ),
            None => (os_backend.backend_name().to_owned(), "1".to_owned()),
        };
        let cache_key = compute_thumbnail_cache_key(
            &job.domain.key_tag(),
            &job.canonical_target,
            source_meta.size_bytes,
            source_meta.mtime_ns,
            &provider_tag,
            &provider_version,
            job.bucket,
        );
        let cache_root = self.cache_root();
        Ok(PreparedJobExecutionContext {
            cache_key,
            cache_root,
            os_backend,
            provider_tag,
            source_meta,
        })
    }
}

impl Default for ThumbnailRuntime {
    fn default() -> Self {
        Self::new()
    }
}

/// Parameters bundled to assemble a final [`ThumbnailArtifact`].
struct ArtifactBuildParams {
    animated: bool,
    bytes: Vec<u8>,
    cache_hit: bool,
    cache_key: String,
    height: u32,
    provider_id: String,
    source_height: Option<u32>,
    source_width: Option<u32>,
    width: u32,
}

/// Parameters bundled to assemble a bodyless [`ThumbnailHeadMetadata`].
struct HeadMetadataBuildParams {
    animated: bool,
    cache_hit: bool,
    cache_key: String,
    content_length: u64,
    height: u32,
    provider_id: String,
    source_height: Option<u32>,
    source_width: Option<u32>,
    width: u32,
}

/// Verified source metadata, resolved provider tag, and cache coordinates shared by `GET` and `HEAD`.
struct PreparedJobExecutionContext {
    cache_key: String,
    cache_root: PathBuf,
    os_backend: Arc<dyn OsThumbnailBackend>,
    provider_tag: String,
    source_meta: SourceFileHeaderMeta,
}

/// Verified source file metadata and leading raster header inspection results.
struct SourceFileHeaderMeta {
    animated: bool,
    container_family: MediaContainerFamily,
    height: Option<u32>,
    mtime_ns: u128,
    mtime_secs: u64,
    size_bytes: u64,
    width: Option<u32>,
}

/// Raw unverified PNG bytes produced by a plugin or OS backend before host sanitization.
struct RawGeneratedThumbnail {
    provider_id: String,
    raw_png: Vec<u8>,
    source_height: Option<u32>,
    source_width: Option<u32>,
}

/// Constructs a final [`ThumbnailArtifact`] with a strong RFC 9110 `ETag`.
fn build_artifact(params: ArtifactBuildParams) -> ThumbnailArtifact {
    let etag = format!("\"{}\"", params.cache_key);
    ThumbnailArtifact {
        animated: params.animated,
        bytes: params.bytes,
        cache_hit: params.cache_hit,
        cache_key: params.cache_key,
        content_type: "image/png",
        etag,
        height: params.height,
        provider_id: params.provider_id,
        source_height: params.source_height,
        source_width: params.source_width,
        width: params.width,
    }
}

/// Constructs bodyless [`ThumbnailHeadMetadata`] with a strong RFC 9110 `ETag`.
fn build_head_metadata(params: HeadMetadataBuildParams) -> ThumbnailHeadMetadata {
    let etag = format!("\"{}\"", params.cache_key);
    ThumbnailHeadMetadata {
        animated: params.animated,
        cache_hit: params.cache_hit,
        cache_key: params.cache_key,
        content_length: params.content_length,
        content_type: "image/png",
        etag,
        height: params.height,
        provider_id: params.provider_id,
        source_height: params.source_height,
        source_width: params.source_width,
        width: params.width,
    }
}

/// Opens `canonical_path` without following symlinks (re-verifying ancestor containment against
/// `canonical_root` before and after open when present), stats it, and inspects up to `64 KiB`
/// for natural dimensions and animation flags.
fn inspect_source_regular_file(
    canonical_path: &Path,
    canonical_root: Option<&Path>,
) -> Result<SourceFileHeaderMeta, CoreError> {
    if let Some(root) = canonical_root {
        verify_source_contained_in_root(canonical_path, root)?;
    }
    let (file, metadata) = open_regular_file_nofollow(canonical_path)?;
    if let Some(root) = canonical_root {
        verify_source_ancestors_in_root(canonical_path, root)?;
    }
    let size_bytes = metadata.len();
    let (mtime_secs, mtime_ns) = cache::system_time_to_epoch_parts(metadata.modified().ok());
    let sample_cap = usize::try_from(size_bytes)
        .unwrap_or(SOURCE_HEADER_SNIFF_BYTES)
        .min(SOURCE_HEADER_SNIFF_BYTES);
    let mut header_sample = Vec::with_capacity(sample_cap);
    let read_limit = u64::try_from(SOURCE_HEADER_SNIFF_BYTES).unwrap_or(u64::MAX);
    file.take(read_limit).read_to_end(&mut header_sample)?;

    let header_info = inspect_image_header(&header_sample);
    let container_family = sniff_media_container_family(&header_sample);
    Ok(SourceFileHeaderMeta {
        animated: header_info.is_some_and(|info| info.animated),
        container_family,
        height: header_info.map(|info| info.height),
        mtime_ns,
        mtime_secs,
        size_bytes,
        width: header_info.map(|info| info.width),
    })
}

/// Verifies that `mime_type` and `detected` magic-byte family are safe to hand to an unsandboxed
/// OS thumbnailer, blocking `image/svg+xml`, sniffed SVG/HTML/executables, and magic-byte mismatches.
fn is_safe_for_os_thumbnail_dispatch(
    mime_type: &str,
    detected: MediaContainerFamily,
    log_queue: Option<&DeferredLogQueue>,
) -> bool {
    let normalized = mime_type.trim().to_ascii_lowercase();
    if normalized == "image/svg+xml" || detected == MediaContainerFamily::ImageSvgXml {
        if let Some(queue) = log_queue {
            let _ = queue.record_lazy(
                LogLevel::Warn,
                LogSubsystem::Core,
                "thumbnail.svg_blocked_os",
                Some("Blocked SVG source from unsandboxed OS thumbnailer dispatch."),
                |fields| {
                    fields.insert("detected_family".to_owned(), detected.as_str().to_owned());
                    fields.insert("mime_type".to_owned(), normalized.clone());
                },
            );
        }
        return false;
    }
    if detected == MediaContainerFamily::HostileOrNonMedia {
        if let Some(queue) = log_queue {
            let _ = queue.record_lazy(
                LogLevel::Warn,
                LogSubsystem::Core,
                "thumbnail.mime_mismatch",
                Some("Blocked non-media or executable payload from OS thumbnailer dispatch."),
                |fields| {
                    fields.insert("detected_family".to_owned(), detected.as_str().to_owned());
                    fields.insert("mime_type".to_owned(), normalized.clone());
                },
            );
        }
        return false;
    }

    if !mime_matches_media_container(&normalized, detected) {
        if let Some(queue) = log_queue {
            let _ = queue.record_lazy(
                LogLevel::Warn,
                LogSubsystem::Core,
                "thumbnail.mime_mismatch",
                Some(
                    "Blocked thumbnail source whose magic bytes did not match declared MIME type.",
                ),
                |fields| {
                    fields.insert("detected_family".to_owned(), detected.as_str().to_owned());
                    fields.insert("mime_type".to_owned(), normalized);
                },
            );
        }
        return false;
    }
    true
}

/// Records the leader's outcome onto its singleflight guard so waiting followers reuse cached results.
fn record_singleflight_outcome(
    guard: &cache::SingleflightLeaderGuard<'_>,
    result: &Result<ThumbnailResolution, CoreError>,
) {
    match result {
        Ok(ThumbnailResolution::Ready(_)) => {
            guard.record_outcome(SingleflightOutcome::Cached);
        }
        Ok(ThumbnailResolution::Unsupported {
            animated,
            mime_type,
        }) => {
            guard.record_outcome(SingleflightOutcome::Unsupported {
                animated: *animated,
                mime_type: mime_type.clone(),
            });
        }
        Err(error) => {
            guard.record_outcome(SingleflightOutcome::Failed(
                SingleflightFailure::from_core_error(error),
            ));
        }
    }
}

/// Runs the platform [`OsThumbnailBackend`] into a private staging file and reads bounded bytes.
fn run_os_thumbnail_backend(
    backend: &dyn OsThumbnailBackend,
    job: &PreparedThumbnailJob,
    source_meta: &SourceFileHeaderMeta,
    cache_root: &Path,
) -> Result<Option<RawGeneratedThumbnail>, CoreError> {
    if let Some(root) = job.canonical_root.as_deref() {
        verify_source_contained_in_root(&job.canonical_path, root)?;
    }
    let staging = StagingFileGuard::allocate(cache_root)?;
    let request = OsThumbnailRequest {
        bucket: job.bucket,
        canonical_path: job.canonical_path.clone(),
        file_name: job.file_name.clone(),
        mime_type: job.mime_type.clone(),
        mtime_secs: source_meta.mtime_secs,
        output_path: staging.path().to_path_buf(),
        size_bytes: source_meta.size_bytes,
    };

    match backend.generate_thumbnail(&request)? {
        OsThumbnailOutcome::Unsupported => Ok(None),
        OsThumbnailOutcome::Generated {
            provider_id,
            source_height,
            source_width,
        } => {
            let raw_png = read_regular_file_bounded_bytes(
                staging.path(),
                job.bucket.max_output_bytes(),
                |_, _| CoreError::ThumbnailInvalidOutput,
            )
            .map_err(|_| CoreError::ThumbnailInvalidOutput)?;
            Ok(Some(RawGeneratedThumbnail {
                provider_id,
                raw_png,
                source_height,
                source_width,
            }))
        }
    }
}

/// Re-verifies after open that every ancestor directory of `canonical_path` beneath
/// `canonical_root` remains a real non-symlink directory canonically contained inside `canonical_root`.
fn verify_source_ancestors_in_root(
    canonical_path: &Path,
    canonical_root: &Path,
) -> Result<(), CoreError> {
    let relative = strip_path_prefix_with_case(canonical_path, canonical_root, cfg!(windows))
        .ok_or(CoreError::InvalidRelativeVaultPath)?;
    let mut current = canonical_root.to_path_buf();
    let mut components = relative.components().peekable();
    while let Some(component) = components.next() {
        let Component::Normal(segment) = component else {
            return Err(CoreError::InvalidRelativeVaultPath);
        };
        let Some(segment_str) = segment.to_str() else {
            return Err(CoreError::InvalidRelativeVaultPath);
        };
        if segment_str.starts_with('.') {
            return Err(CoreError::InvalidRelativeVaultPath);
        }
        if components.peek().is_none() {
            break;
        }
        current.push(segment);
        let metadata = match retry_windows_transient_io(|| fs::symlink_metadata(&current)) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == ErrorKind::NotFound => {
                return Err(CoreError::InvalidRelativeVaultPath);
            }
            Err(error) => return Err(CoreError::Io(error)),
        };
        if is_symlink_or_reparse_point(&metadata) || !metadata.file_type().is_dir() {
            return Err(CoreError::InvalidRelativeVaultPath);
        }
    }
    if current != canonical_root {
        let canonical_parent = retry_windows_transient_io(|| fs::canonicalize(&current))?;
        let parent_meta = retry_windows_transient_io(|| fs::symlink_metadata(&canonical_parent))?;
        if !is_strictly_contained_non_hidden_path(canonical_root, &canonical_parent)
            || is_symlink_or_reparse_point(&parent_meta)
            || !parent_meta.file_type().is_dir()
        {
            return Err(CoreError::InvalidRelativeVaultPath);
        }
    }
    Ok(())
}

/// Verifies every ancestor directory and the leaf file of `canonical_path` beneath `canonical_root`
/// are non-symlinked and canonically contained inside `canonical_root`.
fn verify_source_contained_in_root(
    canonical_path: &Path,
    canonical_root: &Path,
) -> Result<(), CoreError> {
    let relative = strip_path_prefix_with_case(canonical_path, canonical_root, cfg!(windows))
        .ok_or(CoreError::InvalidRelativeVaultPath)?;
    let mut current = canonical_root.to_path_buf();
    let mut components = relative.components().peekable();
    let mut leaf_seen = false;
    while let Some(component) = components.next() {
        let Component::Normal(segment) = component else {
            return Err(CoreError::InvalidRelativeVaultPath);
        };
        let Some(segment_str) = segment.to_str() else {
            return Err(CoreError::InvalidRelativeVaultPath);
        };
        if segment_str.starts_with('.') {
            return Err(CoreError::InvalidRelativeVaultPath);
        }
        current.push(segment);
        if components.peek().is_none() {
            leaf_seen = true;
            break;
        }
        let metadata = match retry_windows_transient_io(|| fs::symlink_metadata(&current)) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == ErrorKind::NotFound => {
                return Err(CoreError::FileNotFound);
            }
            Err(error) => return Err(CoreError::Io(error)),
        };
        if is_symlink_or_reparse_point(&metadata) || !metadata.file_type().is_dir() {
            return Err(CoreError::InvalidRelativeVaultPath);
        }
    }
    if !leaf_seen {
        return Err(CoreError::InvalidRelativeVaultPath);
    }
    let _ = canonicalize_contained_regular_file_retrying(&current, |canonical| {
        is_strictly_contained_non_hidden_path(canonical_root, canonical)
    })?;
    Ok(())
}

/// Invokes a sandboxed WASM ABI `v2` `thumbnail_provider` with read-only file slicing only.
fn run_wasm_thumbnail_provider(
    prepared: &PreparedWasmInvocation,
    job: &PreparedThumbnailJob,
    provider_tag: &str,
    _source_meta: &SourceFileHeaderMeta,
) -> Result<Option<RawGeneratedThumbnail>, CoreError> {
    let payload = json!({
        "format": "png",
        "maxEdgePx": job.bucket.max_edge_px(),
        "mimeType": job.mime_type,
    });
    let file_input = match (&job.domain, &job.canonical_root) {
        (_, Some(root)) => WasmFileInput::ContainedFile {
            canonical_root: root.clone(),
            path: job.canonical_path.clone(),
        },
        (ThumbnailDomain::Vault { .. }, None) => {
            return Err(CoreError::InvalidRelativeVaultPath);
        }
        (ThumbnailDomain::System, None) => WasmFileInput::File(job.canonical_path.clone()),
    };

    let response = prepared.execute(&payload, &file_input).map_err(|error| {
        CoreError::ThumbnailProviderFailed {
            detail: sanitize_single_line_label(&error.to_string(), MAX_PROVIDER_DETAIL_BYTES),
        }
    })?;

    decode_wasm_thumbnail_response(&response, provider_tag, job.bucket)
}

/// Decodes the JSON envelope returned by a WASM `thumbnail_provider` into raw PNG bytes.
fn decode_wasm_thumbnail_response(
    response: &JsonValue,
    provider_tag: &str,
    bucket: ThumbnailBucket,
) -> Result<Option<RawGeneratedThumbnail>, CoreError> {
    let status = response
        .get("status")
        .and_then(JsonValue::as_str)
        .unwrap_or("error");
    if status == "unsupported" {
        return Ok(None);
    }
    if status != "ok" {
        let raw_message = response
            .get("error")
            .and_then(JsonValue::as_str)
            .unwrap_or("plugin thumbnail provider returned failure");
        return Err(CoreError::ThumbnailProviderFailed {
            detail: sanitize_single_line_label(raw_message, MAX_PROVIDER_DETAIL_BYTES),
        });
    }

    let format = response
        .get("format")
        .and_then(JsonValue::as_str)
        .unwrap_or("png");
    let raw_base64 = response
        .get("bytesBase64")
        .and_then(JsonValue::as_str)
        .ok_or(CoreError::ThumbnailInvalidOutput)?;
    let max_raw_bytes = if format == "rgba" {
        bucket.max_output_bytes().saturating_mul(4)
    } else {
        bucket.max_output_bytes()
    };
    let decoded = decode_base64_strict(raw_base64, max_raw_bytes)
        .map_err(|_| CoreError::ThumbnailInvalidOutput)?;

    let raw_png = match format {
        "png" => decoded,
        "rgba" => {
            let width = response
                .get("width")
                .and_then(JsonValue::as_u64)
                .and_then(|value| u32::try_from(value).ok())
                .ok_or(CoreError::ThumbnailInvalidOutput)?;
            let height = response
                .get("height")
                .and_then(JsonValue::as_u64)
                .and_then(|value| u32::try_from(value).ok())
                .ok_or(CoreError::ThumbnailInvalidOutput)?;
            encode_rgba_to_png(width, height, &decoded)
                .map_err(|_| CoreError::ThumbnailInvalidOutput)?
        }
        _ => return Err(CoreError::ThumbnailInvalidOutput),
    };

    let source_width = response
        .get("sourceWidth")
        .and_then(JsonValue::as_u64)
        .and_then(|value| u32::try_from(value).ok());
    let source_height = response
        .get("sourceHeight")
        .and_then(JsonValue::as_u64)
        .and_then(|value| u32::try_from(value).ok());

    Ok(Some(RawGeneratedThumbnail {
        provider_id: provider_tag.to_owned(),
        raw_png,
        source_height,
        source_width,
    }))
}

#[cfg(test)]
mod tests {
    use std::fs::{self, File};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{Arc, Barrier};
    use std::thread;
    use std::time::{Duration, SystemTime, UNIX_EPOCH};

    use stratomicon_library::ThumbnailBucket;
    use stratomicon_plugin::encode_rgba_to_png;

    use super::*;

    struct FailingCountingBackend {
        calls: AtomicUsize,
        delay: Duration,
    }

    impl OsThumbnailBackend for FailingCountingBackend {
        fn backend_name(&self) -> &'static str {
            "os:test:failing"
        }

        fn generate_thumbnail(
            &self,
            _request: &OsThumbnailRequest,
        ) -> Result<OsThumbnailOutcome, CoreError> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            thread::sleep(self.delay);
            Err(CoreError::ThumbnailOsBackendFailed {
                detail: "codec-boom-singleflight".to_owned(),
            })
        }
    }

    struct StubVideoBackend {
        png: Vec<u8>,
    }

    impl OsThumbnailBackend for StubVideoBackend {
        fn backend_name(&self) -> &'static str {
            "os:test:video"
        }

        fn generate_thumbnail(
            &self,
            request: &OsThumbnailRequest,
        ) -> Result<OsThumbnailOutcome, CoreError> {
            fs::write(&request.output_path, &self.png).expect("write video stub png");
            Ok(OsThumbnailOutcome::Generated {
                provider_id: "os:test:video".to_owned(),
                source_height: Some(1080),
                source_width: Some(1920),
            })
        }
    }

    fn unique_worker_dir(label: &str) -> PathBuf {
        static WORKER_DIR_COUNTER: std::sync::atomic::AtomicU64 =
            std::sync::atomic::AtomicU64::new(0);
        let sequence = WORKER_DIR_COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let dir = env::temp_dir().join(format!(
            "stratomicon-thumb-worker-{label}-{}-{nanos}-{sequence}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).expect("create temp worker dir");
        dir
    }

    #[test]
    fn singleflight_failure_propagates_leader_error_to_followers_without_thundering_herd() {
        let workspace = unique_worker_dir("singleflight-fail");
        let cache_dir = workspace.join("cache");
        let source_path = workspace.join("broken.png");
        fs::write(&source_path, b"\x89PNG\r\n\x1a\n").expect("write source");

        let backend = Arc::new(FailingCountingBackend {
            calls: AtomicUsize::new(0),
            delay: Duration::from_millis(80),
        });
        let runtime = Arc::new(ThumbnailRuntime::new());
        runtime.set_cache_root(cache_dir);
        runtime.set_os_backend(Arc::clone(&backend) as Arc<dyn OsThumbnailBackend>);

        let job = Arc::new(PreparedThumbnailJob {
            bucket: ThumbnailBucket::Sm,
            canonical_path: source_path,
            canonical_root: None,
            canonical_target: "broken.png".to_owned(),
            config: ThumbnailConfig::default(),
            domain: ThumbnailDomain::System,
            file_name: "broken.png".to_owned(),
            mime_type: "image/png".to_owned(),
            plugin_provider: None,
            vault_epoch: 1,
        });

        let barrier = Arc::new(Barrier::new(8));
        let mut handles = Vec::with_capacity(8);
        for _ in 0..8 {
            let shared_runtime = Arc::clone(&runtime);
            let shared_barrier = Arc::clone(&barrier);
            let shared_job = Arc::clone(&job);
            handles.push(thread::spawn(move || {
                shared_barrier.wait();
                shared_runtime.execute_job(&shared_job)
            }));
        }

        for handle in handles {
            let error = handle
                .join()
                .expect("join thread")
                .expect_err("all callers must receive leader error");
            assert!(
                matches!(
                    &error,
                    CoreError::ThumbnailOsBackendFailed { detail }
                        if detail.contains("codec-boom-singleflight")
                ),
                "follower must receive sanitized leader failure detail, got {error:?}"
            );
        }
        assert_eq!(
            backend.calls.load(Ordering::SeqCst),
            1,
            "failing singleflight leader must invoke OS backend exactly once across N=8 callers"
        );

        let _ = fs::remove_dir_all(workspace);
    }

    #[test]
    fn seekable_os_video_allows_sources_above_50_mib_while_raster_enforces_50_mib_cap() {
        let workspace = unique_worker_dir("video-size-cap");
        let cache_dir = workspace.join("cache");
        let sparse_video = workspace.join("clip.mp4");
        let sparse_image = workspace.join("huge.png");
        let over_50_mib = 55 * 1024 * 1024_u64;

        {
            use std::io::Write as _;
            let mut video_file = File::create(&sparse_video).expect("create sparse mp4");
            video_file
                .write_all(b"\x00\x00\x00\x10ftypisom\x00\x00\x02\x00")
                .expect("write mp4 ftyp header");
            video_file
                .set_len(over_50_mib)
                .expect("set sparse mp4 length");
        }
        File::create(&sparse_image)
            .expect("create sparse png")
            .set_len(over_50_mib)
            .expect("set sparse png length");

        let stub_png = encode_rgba_to_png(4, 4, &[200_u8; 64]).expect("encode stub png");
        let runtime = ThumbnailRuntime::new();
        runtime.set_cache_root(cache_dir);
        runtime.set_os_backend(Arc::new(StubVideoBackend { png: stub_png }));

        let video_job = PreparedThumbnailJob {
            bucket: ThumbnailBucket::Sm,
            canonical_path: sparse_video,
            canonical_root: None,
            canonical_target: "clip.mp4".to_owned(),
            config: ThumbnailConfig::default(),
            domain: ThumbnailDomain::System,
            file_name: "clip.mp4".to_owned(),
            mime_type: "video/mp4".to_owned(),
            plugin_provider: None,
            vault_epoch: 1,
        };
        let video_resolution = runtime
            .execute_job(&video_job)
            .expect("seekable OS video >50 MiB must succeed within 2 GiB video ceiling");
        assert!(matches!(video_resolution, ThumbnailResolution::Ready(_)));

        let image_job = PreparedThumbnailJob {
            bucket: ThumbnailBucket::Sm,
            canonical_path: sparse_image,
            canonical_root: None,
            canonical_target: "huge.png".to_owned(),
            config: ThumbnailConfig::default(),
            domain: ThumbnailDomain::System,
            file_name: "huge.png".to_owned(),
            mime_type: "image/png".to_owned(),
            plugin_provider: None,
            vault_epoch: 1,
        };
        let image_error = runtime
            .execute_job(&image_job)
            .expect_err("raster image >50 MiB must still fail with ThumbnailTooLarge");
        assert!(
            matches!(image_error, CoreError::ThumbnailTooLarge { .. }),
            "expected ThumbnailTooLarge for >50 MiB raster image, got {image_error:?}"
        );

        let _ = fs::remove_dir_all(workspace);
    }

    #[test]
    fn pixel_bomb_svg_and_mime_mismatch_are_blocked_before_os_backend() {
        let workspace = unique_worker_dir("sec-guards");
        let cache_dir = workspace.join("cache");
        let backend = Arc::new(FailingCountingBackend {
            calls: AtomicUsize::new(0),
            delay: Duration::from_millis(1),
        });
        let runtime = ThumbnailRuntime::new();
        runtime.set_cache_root(cache_dir);
        runtime.set_os_backend(Arc::clone(&backend) as Arc<dyn OsThumbnailBackend>);

        // 1. Decompression bomb PNG header claiming 20,000 x 10,000 (200 MP > 100 MP, edge > 16,384).
        let bomb_path = workspace.join("bomb.png");
        let mut bomb_png = Vec::from(*b"\x89PNG\r\n\x1a\n");
        bomb_png.extend_from_slice(&13_u32.to_be_bytes());
        bomb_png.extend_from_slice(b"IHDR");
        bomb_png.extend_from_slice(&20_000_u32.to_be_bytes());
        bomb_png.extend_from_slice(&10_000_u32.to_be_bytes());
        bomb_png.extend_from_slice(&[8, 2, 0, 0, 0, 0, 0, 0, 0]);
        fs::write(&bomb_path, &bomb_png).expect("write bomb png");

        let bomb_err = runtime
            .execute_job(&PreparedThumbnailJob {
                bucket: ThumbnailBucket::Sm,
                canonical_path: bomb_path,
                canonical_root: None,
                canonical_target: "bomb.png".to_owned(),
                config: ThumbnailConfig::default(),
                domain: ThumbnailDomain::System,
                file_name: "bomb.png".to_owned(),
                mime_type: "image/png".to_owned(),
                plugin_provider: None,
                vault_epoch: 1,
            })
            .expect_err("pixel bomb must fail with ThumbnailTooLarge");
        assert!(matches!(bomb_err, CoreError::ThumbnailTooLarge { .. }));

        // 2. SVG blocked from unsandboxed OS thumbnailer.
        let svg_path = workspace.join("vector.svg");
        fs::write(
            &svg_path,
            b"<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"16\" height=\"16\"></svg>",
        )
        .expect("write svg");
        let svg_res = runtime
            .execute_job(&PreparedThumbnailJob {
                bucket: ThumbnailBucket::Sm,
                canonical_path: svg_path,
                canonical_root: None,
                canonical_target: "vector.svg".to_owned(),
                config: ThumbnailConfig::default(),
                domain: ThumbnailDomain::System,
                file_name: "vector.svg".to_owned(),
                mime_type: "image/svg+xml".to_owned(),
                plugin_provider: None,
                vault_epoch: 1,
            })
            .expect("svg returns Unsupported cleanly");
        assert!(matches!(svg_res, ThumbnailResolution::Unsupported { .. }));

        // 3. MIME spoofing (SVG masquerading as .png) must return Unsupported without calling OS backend.
        let spoof_path = workspace.join("spoof.png");
        fs::write(&spoof_path, b"<?xml version=\"1.0\"?><svg/>").expect("write spoof");
        let spoof_res = runtime
            .execute_job(&PreparedThumbnailJob {
                bucket: ThumbnailBucket::Sm,
                canonical_path: spoof_path,
                canonical_root: None,
                canonical_target: "spoof.png".to_owned(),
                config: ThumbnailConfig::default(),
                domain: ThumbnailDomain::System,
                file_name: "spoof.png".to_owned(),
                mime_type: "image/png".to_owned(),
                plugin_provider: None,
                vault_epoch: 1,
            })
            .expect("mime mismatch returns Unsupported cleanly");
        assert!(matches!(spoof_res, ThumbnailResolution::Unsupported { .. }));
        assert_eq!(
            backend.calls.load(Ordering::SeqCst),
            0,
            "OS thumbnailer backend must never be invoked for pixel bombs, SVG, or MIME mismatches"
        );

        // 4. Spoofed non-ASF bytes masquerading as .wmv must be blocked before OS dispatch.
        let spoof_wmv = workspace.join("spoof.wmv");
        fs::write(&spoof_wmv, b"<!doctype html><html>spoof</html>").expect("write spoof wmv");
        let spoof_wmv_res = runtime
            .execute_job(&PreparedThumbnailJob {
                bucket: ThumbnailBucket::Sm,
                canonical_path: spoof_wmv,
                canonical_root: None,
                canonical_target: "spoof.wmv".to_owned(),
                config: ThumbnailConfig::default(),
                domain: ThumbnailDomain::System,
                file_name: "spoof.wmv".to_owned(),
                mime_type: "video/x-ms-wmv".to_owned(),
                plugin_provider: None,
                vault_epoch: 1,
            })
            .expect("spoofed wmv returns Unsupported cleanly");
        assert!(matches!(
            spoof_wmv_res,
            ThumbnailResolution::Unsupported { .. }
        ));
        assert_eq!(
            backend.calls.load(Ordering::SeqCst),
            0,
            "OS thumbnailer backend must not be invoked for non-ASF .wmv payload"
        );

        // 5. Genuine ASF header passes magic-byte verification for video/x-ms-wmv.
        let valid_wmv = workspace.join("valid.wmv");
        let mut asf_stub = vec![0_u8; 32];
        asf_stub[0..16].copy_from_slice(&[
            0x30, 0x26, 0xB2, 0x75, 0x8E, 0x66, 0xCF, 0x11, 0xA6, 0xD9, 0x00, 0xAA, 0x00, 0x62,
            0xCE, 0x6C,
        ]);
        fs::write(&valid_wmv, &asf_stub).expect("write valid asf wmv");
        let stub_png = encode_rgba_to_png(4, 4, &[200_u8; 64]).expect("encode stub png");
        runtime.set_os_backend(Arc::new(StubVideoBackend { png: stub_png }));
        let valid_wmv_res = runtime
            .execute_job(&PreparedThumbnailJob {
                bucket: ThumbnailBucket::Sm,
                canonical_path: valid_wmv,
                canonical_root: None,
                canonical_target: "valid.wmv".to_owned(),
                config: ThumbnailConfig::default(),
                domain: ThumbnailDomain::System,
                file_name: "valid.wmv".to_owned(),
                mime_type: "video/x-ms-wmv".to_owned(),
                plugin_provider: None,
                vault_epoch: 1,
            })
            .expect("valid ASF .wmv must reach OS backend and produce thumbnail");
        assert!(matches!(valid_wmv_res, ThumbnailResolution::Ready(_)));

        // 6. Spoofed payloads masquerading as .3gp / .mpg / .rm must be blocked before OS dispatch.
        let spoof_backend = Arc::new(FailingCountingBackend {
            calls: AtomicUsize::new(0),
            delay: Duration::from_millis(1),
        });
        runtime.set_os_backend(spoof_backend.clone());
        for (name, mime) in [
            ("spoof.3gp", "video/3gpp"),
            ("spoof.mpg", "video/mpeg"),
            ("spoof.rm", "application/vnd.rn-realmedia"),
            ("spoof.ico", "image/x-icon"),
            ("spoof.aac", "audio/aac"),
            ("spoof.flv", "video/x-flv"),
            ("spoof.wma", "audio/x-ms-wma"),
        ] {
            let spoof_path = workspace.join(name);
            fs::write(&spoof_path, b"not-a-valid-container-payload").expect("write spoof");
            let res = runtime
                .execute_job(&PreparedThumbnailJob {
                    bucket: ThumbnailBucket::Sm,
                    canonical_path: spoof_path,
                    canonical_root: None,
                    canonical_target: name.to_owned(),
                    config: ThumbnailConfig::default(),
                    domain: ThumbnailDomain::System,
                    file_name: name.to_owned(),
                    mime_type: mime.to_owned(),
                    plugin_provider: None,
                    vault_epoch: 1,
                })
                .expect("spoofed video returns Unsupported");
            assert!(
                matches!(res, ThumbnailResolution::Unsupported { .. }),
                "expected Unsupported for spoofed {name}"
            );
        }

        // 6b. Comment-padded (> 512 bytes) SVG disguised as unknown MIME must still be blocked.
        let mut padded_svg = b"<!-- ".to_vec();
        padded_svg.resize(padded_svg.len() + 700, b'X');
        padded_svg.extend_from_slice(b" --><svg xmlns=\"http://www.w3.org/2000/svg\"></svg>");
        let padded_svg_path = workspace.join("padded-svg.bin");
        fs::write(&padded_svg_path, &padded_svg).expect("write padded svg");
        let padded_svg_res = runtime
            .execute_job(&PreparedThumbnailJob {
                bucket: ThumbnailBucket::Sm,
                canonical_path: padded_svg_path,
                canonical_root: None,
                canonical_target: "padded-svg.bin".to_owned(),
                config: ThumbnailConfig::default(),
                domain: ThumbnailDomain::System,
                file_name: "padded-svg.bin".to_owned(),
                mime_type: "application/octet-stream".to_owned(),
                plugin_provider: None,
                vault_epoch: 1,
            })
            .expect("comment-padded SVG returns Unsupported cleanly");
        assert!(matches!(
            padded_svg_res,
            ThumbnailResolution::Unsupported { .. }
        ));
        assert_eq!(
            spoof_backend.calls.load(Ordering::SeqCst),
            0,
            "OS thumbnailer must not be invoked for spoofed media or comment-padded SVG"
        );

        // 7. Classic QuickTime .mov starting with `wide` (no leading `ftyp`), valid .3gp, .mpg,
        // and .rm headers must pass magic-byte verification and reach OS thumbnailer.
        let stub_png_two = encode_rgba_to_png(4, 4, &[180_u8; 64]).expect("encode stub png");
        runtime.set_os_backend(Arc::new(StubVideoBackend { png: stub_png_two }));
        let classic_mov: &[u8] = &[
            0, 0, 0, 8, b'w', b'i', b'd', b'e', 0, 0, 0, 8, b'm', b'd', b'a', b't',
        ];
        let valid_3gp: &[u8] = &[
            0, 0, 0, 20, b'f', b't', b'y', b'p', b'3', b'g', b'p', b'4', 0, 0, 2, 0, b'3', b'g',
            b'p', b'4',
        ];
        let valid_mpg: &[u8] = &[
            0x00, 0x00, 0x01, 0xBA, 0x44, 0x00, 0x04, 0x00, 0x04, 0x01, 0x00, 0x9C, 0x43, 0xF8,
        ];
        let valid_rm: &[u8] = &[
            b'.', b'R', b'M', b'F', 0, 0, 0, 18, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1,
        ];
        for (name, mime, bytes) in [
            ("classic.mov", "video/quicktime", classic_mov),
            ("mobile.3gp", "video/3gpp", valid_3gp),
            ("disc.mpg", "video/mpeg", valid_mpg),
            ("real.rm", "application/vnd.rn-realmedia", valid_rm),
        ] {
            let valid_path = workspace.join(name);
            fs::write(&valid_path, bytes).expect("write valid media");
            let res = runtime
                .execute_job(&PreparedThumbnailJob {
                    bucket: ThumbnailBucket::Sm,
                    canonical_path: valid_path,
                    canonical_root: None,
                    canonical_target: name.to_owned(),
                    config: ThumbnailConfig::default(),
                    domain: ThumbnailDomain::System,
                    file_name: name.to_owned(),
                    mime_type: mime.to_owned(),
                    plugin_provider: None,
                    vault_epoch: 1,
                })
                .expect("valid media reaches OS backend");
            assert!(
                matches!(res, ThumbnailResolution::Ready(_)),
                "expected Ready thumbnail for valid {name}"
            );
        }

        let _ = fs::remove_dir_all(workspace);
    }
}
