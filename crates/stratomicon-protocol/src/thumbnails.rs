// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Shared wire DTOs for central thumbnails, cache telemetry, and Tier B structured file previews.

use std::sync::Arc;

use serde::{Deserialize, Serialize};
use stratomicon_core::{
    encode_base64, CoreError, FilePreview, PreparedWasmInvocation, PreviewMetadataItem,
    ResolvedThumbnailProvider, ThumbnailArtifact, ThumbnailBucket, ThumbnailCacheStats,
    ThumbnailClearReport, ThumbnailConfig, ThumbnailResolution, ThumbnailRuntime,
};

/// Snapshot of runtime handles prepared under a short [`crate::CoreBridge`] read lock so desktop
/// `system_fs` thumbnails execute strictly off the [`stratomicon_core::CoreApi`] mutex.
pub struct SystemThumbnailContext {
    /// Effective `device_only` thumbnail cache and source-size configuration bounds.
    pub config: ThumbnailConfig,
    /// Optional active, WASM-approved plugin provider opting into `supports_system_files true`.
    pub plugin_provider: Option<(ResolvedThumbnailProvider, PreparedWasmInvocation)>,
    /// Shared off-lock thumbnail execution runtime and disk cache handle.
    pub runtime: Arc<ThumbnailRuntime>,
    /// Monotonic vault lifecycle epoch captured when preparing the request.
    pub vault_epoch: u64,
}

/// Outcome of an off-lock conditional vault thumbnail read supporting `304 Not Modified`,
/// bodyless `200 OK` `HEAD` metadata, `200 OK` sanitized PNG delivery, and clean `Unsupported`
/// status without silent fallback.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum ConditionalThumbnailResponse {
    /// Bodyless `200 OK` metadata response for `HEAD` probes without buffering cached PNG bytes.
    Head {
        /// True when the underlying source raster container is animated (`GIF`/`APNG`/`WebP`).
        animated: bool,
        /// True when satisfied directly from the disposable disk cache.
        cache_hit: bool,
        /// Exact byte length of the cached or generated PNG body for `Content-Length`.
        content_length: u64,
        /// Static HTTP content type (`"image/png"`).
        content_type: &'static str,
        /// Strong quoted RFC 9110 `ETag` validator.
        etag: String,
        /// Verified thumbnail height in pixels.
        height: u32,
        /// Winning provider identifier (`plugin:<id>` or `os:<platform>:<name>`).
        provider_id: String,
        /// Optional natural source image height in pixels.
        source_height: Option<u32>,
        /// Optional natural source image width in pixels.
        source_width: Option<u32>,
        /// Verified thumbnail width in pixels.
        width: u32,
    },
    /// Client `If-None-Match` validator matched the cached or generated strong `ETag` (`304`).
    NotModified {
        /// Matching strong quoted RFC 9110 `ETag`.
        etag: String,
    },
    /// Validated, metadata-stripped PNG thumbnail ready to stream (`200 OK`).
    Ready(ThumbnailArtifact),
    /// Neither active plugin providers nor the OS backend support thumbnails for this MIME type.
    Unsupported {
        /// True when source header inspection detected a multi-frame animated raster image.
        animated: bool,
        /// Normalized bare lowercase MIME essence of the source file.
        mime_type: String,
    },
}

/// Serializable Tier B structured file preview DTO returned across Tauri IPC, HTTP REST, and MCP.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FilePreviewDto {
    /// True when the inspected raster image carries multiple animation frames (`GIF`/`APNG`/`WebP`).
    pub animated: bool,
    /// Optional vault-relative path to a representative cover image discovered entity-blindly.
    pub cover_relative_path: Option<String>,
    /// Sanitized single-line plain-text excerpt or sample entries.
    pub excerpt_lines: Vec<String>,
    /// Display filename segment.
    pub file_name: String,
    /// Natural image height in pixels when known.
    pub height: Option<u32>,
    /// Semantic preview kind (`archive`, `audio`, `binary`, `document`, `folder`, `image`, `pdf`, `text`, `video`).
    pub kind: String,
    /// Bounded ordered key-value metadata chips.
    pub metadata: Vec<PreviewMetadataItemDto>,
    /// Bare lowercase MIME essence.
    pub mime_type: String,
    /// Source file byte size (`0` for folders).
    pub size_bytes: u64,
    /// True when requesting a Tier A raster thumbnail for this target is expected to succeed.
    pub thumbnail_supported: bool,
    /// Display title (filename stem or entity title).
    pub title: String,
    /// Natural image width in pixels when known.
    pub width: Option<u32>,
}

impl From<FilePreview> for FilePreviewDto {
    fn from(preview: FilePreview) -> Self {
        Self {
            animated: preview.animated,
            cover_relative_path: preview.cover_relative_path,
            excerpt_lines: preview.excerpt_lines,
            file_name: preview.file_name,
            height: preview.height,
            kind: preview.kind.as_str().to_owned(),
            metadata: preview
                .metadata
                .into_iter()
                .map(PreviewMetadataItemDto::from)
                .collect(),
            mime_type: preview.mime_type,
            size_bytes: preview.size_bytes,
            thumbnail_supported: preview.thumbnail_supported,
            title: preview.title,
            width: preview.width,
        }
    }
}

/// One sanitized metadata chip attached to [`FilePreviewDto`].
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewMetadataItemDto {
    /// Stable lowercase machine key (`dimensions`, `format`, `entries`, `directive`, etc.).
    pub key: String,
    /// Sentence-case human-readable label.
    pub label: String,
    /// Sanitized single-line value string.
    pub value: String,
}

impl From<PreviewMetadataItem> for PreviewMetadataItemDto {
    fn from(item: PreviewMetadataItem) -> Self {
        Self {
            key: item.key,
            label: item.label,
            value: item.value,
        }
    }
}

/// Serializable disk usage statistics across both segregated thumbnail cache partitions.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThumbnailCacheStatsDto {
    /// Configured hard LRU disk budget in bytes.
    pub max_cache_bytes: u64,
    /// Bytes stored in the out-of-vault desktop `system` partition.
    pub system_bytes: u64,
    /// Cached files stored in the out-of-vault desktop `system` partition.
    pub system_entries: usize,
    /// Total cached bytes across both partitions.
    pub total_bytes: u64,
    /// Total cached files across both partitions.
    pub total_entries: usize,
    /// Bytes stored across all per-vault partitions.
    pub vault_bytes: u64,
    /// Cached files stored across all per-vault partitions.
    pub vault_entries: usize,
}

impl From<ThumbnailCacheStats> for ThumbnailCacheStatsDto {
    fn from(stats: ThumbnailCacheStats) -> Self {
        Self {
            max_cache_bytes: stats.max_cache_bytes,
            system_bytes: stats.system_bytes,
            system_entries: stats.system_entries,
            total_bytes: stats.total_bytes,
            total_entries: stats.total_entries,
            vault_bytes: stats.vault_bytes,
            vault_entries: stats.vault_entries,
        }
    }
}

/// Serializable summary returned after clearing cached thumbnails from disk.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThumbnailClearReportDto {
    /// Total bytes reclaimed from disk.
    pub removed_bytes: u64,
    /// Total cached thumbnail files deleted.
    pub removed_entries: usize,
}

impl From<ThumbnailClearReport> for ThumbnailClearReportDto {
    fn from(report: ThumbnailClearReport) -> Self {
        Self {
            removed_bytes: report.removed_bytes,
            removed_entries: report.removed_entries,
        }
    }
}

/// Serializable JSON response DTO for RPC thumbnail lookups (including external iframe RPC).
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case", tag = "status")]
pub enum ThumbnailResolutionDto {
    /// Validated PNG thumbnail bytes and metadata ready to display.
    #[serde(rename_all = "camelCase")]
    Ready {
        /// True when the source raster container is animated (`GIF`/`APNG`/`WebP`).
        animated: bool,
        /// Standard RFC 4648 base64 encoding of the sanitized PNG bytes (or bounded animated bytes).
        bytes_base64: String,
        /// True when served directly from the disposable disk cache.
        cache_hit: bool,
        /// Canonical MIME type of `bytes_base64` (`"image/png"`, or animated raster MIME when preserved).
        content_type: String,
        /// Strong quoted RFC 9110 `ETag` validator.
        etag: String,
        /// Rendered thumbnail height in pixels.
        height: u32,
        /// Identifier of the winning provider (`plugin:<id>` or `os:<platform>:<name>`).
        provider_id: String,
        /// Optional natural source image height in pixels.
        source_height: Option<u32>,
        /// Optional natural source image width in pixels.
        source_width: Option<u32>,
        /// Rendered thumbnail width in pixels.
        width: u32,
    },
    /// No plugin provider or OS thumbnailer claims this file type (non-error steady state).
    #[serde(rename_all = "camelCase")]
    Unsupported {
        /// True when source header inspection detected a multi-frame animated raster image.
        animated: bool,
        /// Normalized bare lowercase MIME essence of the target file.
        mime_type: String,
    },
}

impl From<ThumbnailResolution> for ThumbnailResolutionDto {
    fn from(resolution: ThumbnailResolution) -> Self {
        match resolution {
            ThumbnailResolution::Ready(artifact) => Self::from_artifact(artifact),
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

impl ThumbnailResolutionDto {
    /// Converts a sanitized [`ThumbnailArtifact`] into a [`ThumbnailResolutionDto::Ready`] payload.
    #[must_use]
    pub fn from_artifact(artifact: ThumbnailArtifact) -> Self {
        Self::Ready {
            animated: artifact.animated,
            bytes_base64: encode_base64(&artifact.bytes),
            cache_hit: artifact.cache_hit,
            content_type: artifact.content_type.to_owned(),
            etag: artifact.etag,
            height: artifact.height,
            provider_id: artifact.provider_id,
            source_height: artifact.source_height,
            source_width: artifact.source_width,
            width: artifact.width,
        }
    }
}

/// Parses a wire thumbnail bucket token (`"sm"`, `"md"`, `"lg"`, `"xl"`).
///
/// # Errors
///
/// Returns [`CoreError::InvalidThumbnailBucket`] for any unrecognized token.
pub fn parse_thumbnail_bucket(raw: &str) -> Result<ThumbnailBucket, CoreError> {
    ThumbnailBucket::from_str_name(raw).ok_or(CoreError::InvalidThumbnailBucket)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_known_thumbnail_buckets_and_rejects_invalid_tokens() {
        assert_eq!(parse_thumbnail_bucket("sm").ok(), Some(ThumbnailBucket::Sm));
        assert_eq!(parse_thumbnail_bucket("md").ok(), Some(ThumbnailBucket::Md));
        assert_eq!(parse_thumbnail_bucket("lg").ok(), Some(ThumbnailBucket::Lg));
        assert_eq!(parse_thumbnail_bucket("xl").ok(), Some(ThumbnailBucket::Xl));
        assert!(matches!(
            parse_thumbnail_bucket("xxl"),
            Err(CoreError::InvalidThumbnailBucket)
        ));
        assert!(matches!(
            parse_thumbnail_bucket(""),
            Err(CoreError::InvalidThumbnailBucket)
        ));
    }

    #[test]
    fn thumbnail_resolution_dto_serializes_tagged_status_camel_case() {
        let unsupported = ThumbnailResolutionDto::Unsupported {
            animated: false,
            mime_type: "application/octet-stream".to_owned(),
        };
        let encoded = serde_json::to_value(&unsupported).expect("serialize unsupported");
        assert_eq!(encoded["status"], "unsupported");
        assert_eq!(encoded["mimeType"], "application/octet-stream");
    }
}
