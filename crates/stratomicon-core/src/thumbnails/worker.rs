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

use serde_json::{json, Value as JsonValue};
use stratomicon_library::{
    compute_thumbnail_cache_key, decode_base64_strict, inspect_image_header,
    sanitize_png_thumbnail, sanitize_single_line_label, ThumbnailBucket,
};
use stratomicon_plugin::{encode_rgba_to_png, PreparedWasmInvocation, WasmFileInput};

use crate::error::CoreError;
use crate::fs_util::{
    canonicalize_contained_regular_file_retrying, is_symlink_or_reparse_point,
    open_regular_file_nofollow, read_regular_file_bounded_bytes, retry_windows_transient_io,
    strip_path_prefix_with_case,
};
use crate::storage::files::is_strictly_contained_non_hidden_path;

use super::cache::{
    self, CacheQuotaTracker, SingleflightOutcome, SingleflightRegistry, SingleflightRole,
    StagingFileGuard, ThumbnailExecutionGate,
};
use super::os_backend::OsThumbnailBackend;
#[cfg(target_os = "linux")]
use super::os_linux::LinuxOsThumbnailBackend;
#[cfg(target_os = "windows")]
use super::os_windows::WindowsOsThumbnailBackend;
use super::types::{
    OsThumbnailOutcome, OsThumbnailRequest, PreparedThumbnailJob, ThumbnailArtifact,
    ThumbnailCacheStats, ThumbnailClearReport, ThumbnailConfig, ThumbnailHeadMetadata,
    ThumbnailHeadResolution, ThumbnailResolution,
};

/// Maximum leading bytes read from a source file to inspect natural image dimensions and animation (`64 KiB`).
const SOURCE_HEADER_SNIFF_BYTES: usize = 64 * 1024;

/// Maximum sanitized characters retained in WASM or OS provider error diagnostics.
const MAX_PROVIDER_DETAIL_BYTES: usize = 160;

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
        let context = self.prepare_job_context(job)?;
        if let Some(cached) = cache::read_cached_png_header(
            &context.cache_root,
            &job.domain,
            job.bucket,
            &context.cache_key,
        ) {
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
                } => Ok(ThumbnailHeadResolution::Unsupported {
                    animated,
                    mime_type,
                }),
                SingleflightOutcome::Cached | SingleflightOutcome::Failed => {
                    if let Some(cached) = cache::read_cached_png_header(
                        &context.cache_root,
                        &job.domain,
                        job.bucket,
                        &context.cache_key,
                    ) {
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
                    self.generate_and_cache(
                        job,
                        &context.source_meta,
                        &context.os_backend,
                        &context.cache_root,
                        context.cache_key,
                        &context.provider_tag,
                    )
                    .map(ThumbnailHeadResolution::from)
                }
            },
            SingleflightRole::Leader(guard) => {
                let result = self.generate_and_cache(
                    job,
                    &context.source_meta,
                    &context.os_backend,
                    &context.cache_root,
                    context.cache_key,
                    &context.provider_tag,
                );
                record_singleflight_outcome(&guard, &result);
                result.map(ThumbnailHeadResolution::from)
            }
        }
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
        let context = self.prepare_job_context(job)?;

        if let Some(cached) = cache::read_cached_png(
            &context.cache_root,
            &job.domain,
            job.bucket,
            &context.cache_key,
        ) {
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
                } => Ok(ThumbnailResolution::Unsupported {
                    animated,
                    mime_type,
                }),
                SingleflightOutcome::Cached | SingleflightOutcome::Failed => {
                    if let Some(cached) = cache::read_cached_png(
                        &context.cache_root,
                        &job.domain,
                        job.bucket,
                        &context.cache_key,
                    ) {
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
                    self.generate_and_cache(
                        job,
                        &context.source_meta,
                        &context.os_backend,
                        &context.cache_root,
                        context.cache_key,
                        &context.provider_tag,
                    )
                }
            },
            SingleflightRole::Leader(guard) => {
                let result = self.generate_and_cache(
                    job,
                    &context.source_meta,
                    &context.os_backend,
                    &context.cache_root,
                    context.cache_key,
                    &context.provider_tag,
                );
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
        source_meta: &SourceFileHeaderMeta,
        os_backend: &Arc<dyn OsThumbnailBackend>,
        cache_root: &Path,
        cache_key: String,
        provider_tag: &str,
    ) -> Result<ThumbnailResolution, CoreError> {
        let _permit = self.gate.acquire()?;

        if let Some(cached) =
            cache::read_cached_png(cache_root, &job.domain, job.bucket, &cache_key)
        {
            return Ok(ThumbnailResolution::Ready(build_artifact(
                ArtifactBuildParams {
                    animated: source_meta.animated,
                    bytes: cached.bytes,
                    cache_hit: true,
                    cache_key,
                    height: cached.height,
                    provider_id: provider_tag.to_owned(),
                    source_height: source_meta.height,
                    source_width: source_meta.width,
                    width: cached.width,
                },
            )));
        }

        let generated = if let Some((_, prepared_wasm)) = &job.plugin_provider {
            run_wasm_thumbnail_provider(prepared_wasm, job, provider_tag, source_meta)?
        } else {
            run_os_thumbnail_backend(os_backend.as_ref(), job, source_meta, cache_root)?
        };

        let Some(rendered) = generated else {
            return Ok(ThumbnailResolution::Unsupported {
                animated: source_meta.animated,
                mime_type: job.mime_type.clone(),
            });
        };

        let sanitized = sanitize_png_thumbnail(&rendered.raw_png, job.bucket.max_output_bytes())
            .map_err(|_| CoreError::ThumbnailInvalidOutput)?;

        cache::write_cached_png(
            cache_root,
            &job.domain,
            job.bucket,
            &cache_key,
            &sanitized.bytes,
            job.config.max_cache_bytes,
            &self.cache_quota,
        )?;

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

    /// Inspects the source file, enforces size bounds, and computes the deterministic disk cache key.
    fn prepare_job_context(
        &self,
        job: &PreparedThumbnailJob,
    ) -> Result<PreparedJobExecutionContext, CoreError> {
        let source_meta =
            inspect_source_regular_file(&job.canonical_path, job.canonical_root.as_deref())?;
        if source_meta.size_bytes > job.config.max_source_bytes {
            return Err(CoreError::ThumbnailTooLarge {
                length: usize::try_from(source_meta.size_bytes).unwrap_or(usize::MAX),
                max_length: usize::try_from(job.config.max_source_bytes).unwrap_or(usize::MAX),
            });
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
    Ok(SourceFileHeaderMeta {
        animated: header_info.is_some_and(|info| info.animated),
        height: header_info.map(|info| info.height),
        mtime_ns,
        mtime_secs,
        size_bytes,
        width: header_info.map(|info| info.width),
    })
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
        Err(_) => {
            guard.record_outcome(SingleflightOutcome::Failed);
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
    let file_input = match &job.canonical_root {
        Some(root) => WasmFileInput::ContainedFile {
            canonical_root: root.clone(),
            path: job.canonical_path.clone(),
        },
        None => WasmFileInput::File(job.canonical_path.clone()),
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
