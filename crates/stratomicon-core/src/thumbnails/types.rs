// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Domain models, configuration bounds, and off-lock job descriptors for the central
//! thumbnail and structured file preview subsystem.

use std::path::PathBuf;

use stratomicon_library::ThumbnailBucket;
use stratomicon_plugin::{PreparedWasmInvocation, ResolvedThumbnailProvider};

/// Default maximum disk budget for the disposable thumbnail cache on Android (`32 MiB`).
#[cfg(target_os = "android")]
pub const DEFAULT_THUMBNAIL_CACHE_MAX_MB: u64 = 32;

/// Default maximum disk budget for the disposable thumbnail cache on desktop (`128 MiB`).
#[cfg(not(target_os = "android"))]
pub const DEFAULT_THUMBNAIL_CACHE_MAX_MB: u64 = 128;

/// Default maximum source file size eligible for thumbnail generation (`50 MiB`).
pub const DEFAULT_THUMBNAIL_MAX_SOURCE_MB: u64 = 50;

/// Default maximum source file size eligible for seekable OS `video/*` thumbnail generation (`2 GiB`).
pub const DEFAULT_VIDEO_THUMBNAIL_MAX_SOURCE_MB: u64 = 2048;

/// Maximum configurable thumbnail disk cache budget (`2048 MiB`).
pub const MAX_THUMBNAIL_CACHE_MAX_MB: u64 = 2048;

/// Maximum configurable source file size ceiling for thumbnail generation (`512 MiB`).
pub const MAX_THUMBNAIL_MAX_SOURCE_MB: u64 = 512;

/// Minimum configurable thumbnail disk cache budget (`8 MiB`).
pub const MIN_THUMBNAIL_CACHE_MAX_MB: u64 = 8;

/// Minimum configurable source file size ceiling for thumbnail generation (`1 MiB`).
pub const MIN_THUMBNAIL_MAX_SOURCE_MB: u64 = 1;

/// Maximum wall-clock duration permitted for a warm OS thumbnailer invocation (`5 seconds`).
pub const THUMBNAIL_JOB_TIMEOUT_SECS: u64 = 5;

/// Maximum wall-clock duration permitted for a cold Windows STA helper startup (`12 seconds`).
pub const THUMBNAIL_WINDOWS_COLD_TIMEOUT_SECS: u64 = 12;

/// Maximum wall-clock duration permitted for a seekable OS `video/*` thumbnailer invocation (`15 seconds`).
pub const VIDEO_THUMBNAIL_JOB_TIMEOUT_SECS: u64 = 15;

/// Maximum excerpt lines included in a Tier B [`FilePreview`].
pub const MAX_PREVIEW_EXCERPT_LINES: usize = 16;

/// Maximum UTF-8 bytes read from the beginning of a plain-text file for Tier B previews (`4 KiB`).
pub const MAX_PREVIEW_TEXT_BYTES: usize = 4096;

/// Maximum directory entries inspected when summarizing a folder preview (`500`).
pub const MAX_PREVIEW_FOLDER_SCAN_ENTRIES: usize = 500;

/// Maximum sample child names or archive entries emitted in a Tier B [`FilePreview`].
pub const MAX_PREVIEW_SAMPLE_ITEMS: usize = 20;

/// Maximum metadata chips attached to a Tier B [`FilePreview`].
pub const MAX_PREVIEW_METADATA_ITEMS: usize = 12;

/// Structured Tier B preview summary returned for `.nom` entities, vault files, folders, and
/// desktop `system_fs` files without embedding raw HTML.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FilePreview {
    /// True when the inspected raster container carries multiple animation frames (`GIF`/`APNG`/`WebP`).
    pub animated: bool,
    /// Optional vault-relative path to a representative cover image discovered entity-blindly.
    pub cover_relative_path: Option<String>,
    /// Sanitized single-line plain-text preview lines (document excerpt, code snippet, or entries).
    pub excerpt_lines: Vec<String>,
    /// Display filename segment.
    pub file_name: String,
    /// Natural image height in pixels when header inspection succeeded.
    pub height: Option<u32>,
    /// Semantic preview category used by `context.ui` renderers.
    pub kind: PreviewKind,
    /// Bounded ordered key-value metadata chips (`Dimensions`, `Format`, `Entries`, etc.).
    pub metadata: Vec<PreviewMetadataItem>,
    /// Bare lowercase MIME essence (`image/png`, `application/pdf`, `text/plain`, etc.).
    pub mime_type: String,
    /// File size in bytes (`0` for folders).
    pub size_bytes: u64,
    /// True when requesting a Tier A raster thumbnail for this target is expected to succeed.
    pub thumbnail_supported: bool,
    /// Display title (filename stem or entity title).
    pub title: String,
    /// Natural image width in pixels when header inspection succeeded.
    pub width: Option<u32>,
}

/// Request parameters passed into an [`crate::thumbnails::OsThumbnailBackend`] implementation.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct OsThumbnailRequest {
    /// Target discrete thumbnail size bucket.
    pub bucket: ThumbnailBucket,
    /// Verified canonical absolute filesystem path of the source regular non-symlink file.
    pub canonical_path: PathBuf,
    /// Base filename segment of the source file.
    pub file_name: String,
    /// Bare lowercase MIME essence (`type/subtype`).
    pub mime_type: String,
    /// Source file modification timestamp in Unix seconds (used for freedesktop cache verification).
    pub mtime_secs: u64,
    /// Host-owned staging PNG destination path inside Stratomicon's private cache `.tmp/` directory.
    pub output_path: PathBuf,
    /// Verified source file size in bytes.
    pub size_bytes: u64,
}

/// Outcome returned by an [`crate::thumbnails::OsThumbnailBackend`] invocation.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum OsThumbnailOutcome {
    /// Thumbnail PNG was written to `request.output_path` and is ready for host sanitization.
    Generated {
        /// Identifier of the concrete OS backend/thumbnailer that rendered the output.
        provider_id: String,
        /// Optional natural source height in pixels reported by the backend.
        source_height: Option<u32>,
        /// Optional natural source width in pixels reported by the backend.
        source_width: Option<u32>,
    },
    /// The OS backend does not support this file type (normal for non-visual files).
    Unsupported,
}

/// Semantic category of a Tier B [`FilePreview`].
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub enum PreviewKind {
    /// Compressed archive (`.zip`, `.tar.gz`, etc.).
    Archive,
    /// Audio media file.
    Audio,
    /// Unclassified binary file.
    Binary,
    /// Canonical `.nom` entity document.
    Document,
    /// Directory / folder summary.
    Folder,
    /// Raster or vector image file.
    Image,
    /// PDF document.
    Pdf,
    /// UTF-8 plain text or source code file.
    Text,
    /// Video media file.
    Video,
}

impl PreviewKind {
    /// Returns the canonical lowercase wire identifier for this preview kind.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Archive => "archive",
            Self::Audio => "audio",
            Self::Binary => "binary",
            Self::Document => "document",
            Self::Folder => "folder",
            Self::Image => "image",
            Self::Pdf => "pdf",
            Self::Text => "text",
            Self::Video => "video",
        }
    }
}

/// One sanitized metadata chip rendered in a Tier B [`FilePreview`] card.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PreviewMetadataItem {
    /// Stable lowercase machine key (`dimensions`, `format`, `entries`, `directive`, etc.).
    pub key: String,
    /// Sentence-case human-readable label.
    pub label: String,
    /// Sanitized single-line value string.
    pub value: String,
}

/// Validated, sanitized PNG thumbnail artifact returned from cache or provider execution.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ThumbnailArtifact {
    /// True when the original source file is a multi-frame animated raster image (`GIF`/`APNG`/`WebP`).
    pub animated: bool,
    /// Sanitized, metadata-stripped PNG bytes ready to serve.
    pub bytes: Vec<u8>,
    /// True when satisfied directly from the disposable disk cache without invoking a provider.
    pub cache_hit: bool,
    /// 64-character lowercase SHA-256 disk cache key.
    pub cache_key: String,
    /// Static HTTP content type (`"image/png"`).
    pub content_type: &'static str,
    /// Strong quoted RFC 9110 `ETag` validator derived from `cache_key`.
    pub etag: String,
    /// Verified thumbnail height in pixels.
    pub height: u32,
    /// Identifier of the winning provider (`plugin:<id>` or `os:<platform>:<name>`).
    pub provider_id: String,
    /// Optional natural source image height in pixels (when known from header or provider).
    pub source_height: Option<u32>,
    /// Optional natural source image width in pixels (when known from header or provider).
    pub source_width: Option<u32>,
    /// Verified thumbnail width in pixels.
    pub width: u32,
}

/// Observable disk usage summary across both segregated thumbnail cache partitions.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct ThumbnailCacheStats {
    /// Configured hard disk LRU cap in bytes.
    pub max_cache_bytes: u64,
    /// Bytes stored in the out-of-vault desktop `system` thumbnail partition.
    pub system_bytes: u64,
    /// Cached files stored in the out-of-vault desktop `system` thumbnail partition.
    pub system_entries: usize,
    /// Total cached bytes across both partitions.
    pub total_bytes: u64,
    /// Total cached files across both partitions.
    pub total_entries: usize,
    /// Bytes stored across all per-vault thumbnail partitions.
    pub vault_bytes: u64,
    /// Cached files stored across all per-vault thumbnail partitions.
    pub vault_entries: usize,
}

/// Summary returned after clearing thumbnail cache files from disk.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct ThumbnailClearReport {
    /// Total bytes reclaimed from disk.
    pub removed_bytes: u64,
    /// Total cached thumbnail files deleted.
    pub removed_entries: usize,
}

/// Effective `device_only` runtime limits for the central thumbnail service (`STRAT-CONFIG`).
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ThumbnailConfig {
    /// Maximum cumulative disk bytes retained in the disposable thumbnail cache before LRU eviction.
    pub max_cache_bytes: u64,
    /// Maximum source file size in bytes accepted for thumbnail generation.
    pub max_source_bytes: u64,
}

impl Default for ThumbnailConfig {
    fn default() -> Self {
        Self {
            max_cache_bytes: DEFAULT_THUMBNAIL_CACHE_MAX_MB.saturating_mul(1024 * 1024),
            max_source_bytes: DEFAULT_THUMBNAIL_MAX_SOURCE_MB.saturating_mul(1024 * 1024),
        }
    }
}

/// Cache storage partition isolating per-vault thumbnails from out-of-vault desktop system files.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum ThumbnailDomain {
    /// Out-of-vault desktop `system_fs` partition (never mixed with vault cache).
    System,
    /// Per-vault partition keyed by stable vault identifier or fallback vault fingerprint.
    Vault {
        /// Safe lowercase alphanumeric vault partition key.
        vault_id: String,
    },
}

impl ThumbnailDomain {
    /// Returns the unambiguous cache key domain tag for SHA-256 cache keying.
    #[must_use]
    pub fn key_tag(&self) -> String {
        match self {
            Self::System => "system".to_owned(),
            Self::Vault { vault_id } => format!("vault:{vault_id}"),
        }
    }
}

/// Validated PNG thumbnail metadata returned for bodyless `HEAD` probes without buffering body bytes.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ThumbnailHeadMetadata {
    /// True when the original source file is a multi-frame animated raster image (`GIF`/`APNG`/`WebP`).
    pub animated: bool,
    /// True when satisfied directly from the disposable disk cache without invoking a provider.
    pub cache_hit: bool,
    /// 64-character lowercase SHA-256 disk cache key.
    pub cache_key: String,
    /// Exact byte length of the cached or generated PNG body for `Content-Length`.
    pub content_length: u64,
    /// Static HTTP content type (`"image/png"`).
    pub content_type: &'static str,
    /// Strong quoted RFC 9110 `ETag` validator derived from `cache_key`.
    pub etag: String,
    /// Verified thumbnail height in pixels.
    pub height: u32,
    /// Identifier of the winning provider (`plugin:<id>` or `os:<platform>:<name>`).
    pub provider_id: String,
    /// Optional natural source image height in pixels (when known from header or provider).
    pub source_height: Option<u32>,
    /// Optional natural source image width in pixels (when known from header or provider).
    pub source_width: Option<u32>,
    /// Verified thumbnail width in pixels.
    pub width: u32,
}

impl From<ThumbnailArtifact> for ThumbnailHeadMetadata {
    fn from(artifact: ThumbnailArtifact) -> Self {
        Self {
            animated: artifact.animated,
            cache_hit: artifact.cache_hit,
            cache_key: artifact.cache_key,
            content_length: u64::try_from(artifact.bytes.len()).unwrap_or(u64::MAX),
            content_type: artifact.content_type,
            etag: artifact.etag,
            height: artifact.height,
            provider_id: artifact.provider_id,
            source_height: artifact.source_height,
            source_width: artifact.source_width,
            width: artifact.width,
        }
    }
}

/// Non-error outcome returned when resolving bodyless `HEAD` thumbnail metadata.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum ThumbnailHeadResolution {
    /// Validated PNG thumbnail metadata ready for a bodyless `200 OK` response.
    Ready(ThumbnailHeadMetadata),
    /// No plugin or OS thumbnail provider claims this file type (expected for non-visual files).
    Unsupported {
        /// True when the source file was identified as animated despite having no thumbnailer.
        animated: bool,
        /// Bare lowercase MIME essence of the target file.
        mime_type: String,
    },
}

impl From<ThumbnailResolution> for ThumbnailHeadResolution {
    fn from(resolution: ThumbnailResolution) -> Self {
        match resolution {
            ThumbnailResolution::Ready(artifact) => {
                Self::Ready(ThumbnailHeadMetadata::from(artifact))
            }
            ThumbnailResolution::Unsupported {
                animated,
                mime_type,
            } => Self::Unsupported {
                animated,
                mime_type,
            },
        }
    }
}

/// Non-error outcome returned when resolving a thumbnail for one target file and bucket.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum ThumbnailResolution {
    /// Validated PNG thumbnail is ready to serve.
    Ready(ThumbnailArtifact),
    /// No plugin or OS thumbnail provider claims this file type (expected for non-visual files).
    Unsupported {
        /// True when the source file was identified as animated despite having no thumbnailer.
        animated: bool,
        /// Bare lowercase MIME essence of the target file.
        mime_type: String,
    },
}

/// Self-contained off-lock thumbnail generation plan prepared while briefly holding `CoreApi`.
pub struct PreparedThumbnailJob {
    /// Target discrete thumbnail size bucket.
    pub bucket: ThumbnailBucket,
    /// Canonical absolute path of the verified regular non-symlink target file.
    pub canonical_path: PathBuf,
    /// Optional canonical vault root for `WasmFileInput::ContainedFile` enforcement.
    pub canonical_root: Option<PathBuf>,
    /// Canonical cache key target identifier (vault-relative path or canonical system path).
    pub canonical_target: String,
    /// Effective thumbnail cache and source-size bounds captured at preflight time.
    pub config: ThumbnailConfig,
    /// Segregated cache partition (`Vault` or `System`).
    pub domain: ThumbnailDomain,
    /// Base filename segment.
    pub file_name: String,
    /// Bare lowercase MIME essence (`type/subtype`).
    pub mime_type: String,
    /// Optional winning active, WASM-approved plugin `thumbnail_provider` ready for off-lock run.
    pub plugin_provider: Option<(ResolvedThumbnailProvider, PreparedWasmInvocation)>,
    /// Active `vault_epoch` captured when this job was prepared.
    pub vault_epoch: u64,
}
