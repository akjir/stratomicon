// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Central thumbnail generation, disposable device-local cache, OS thumbnailer docking,
//! WASM `thumbnail_provider` execution, and Tier B structured file preview subsystem.

mod cache;
mod os_backend;
mod os_linux;
#[cfg(any(target_os = "windows", test))]
mod os_windows;
mod preview;
mod types;
mod worker;

pub use self::os_backend::OsThumbnailBackend;
pub use self::os_linux::LinuxOsThumbnailBackend;
pub use self::preview::{
    build_folder_preview, build_nom_entity_preview, build_regular_file_preview,
};
pub use self::types::{
    FilePreview, OsThumbnailOutcome, OsThumbnailRequest, PreparedThumbnailJob, PreviewKind,
    PreviewMetadataItem, ThumbnailArtifact, ThumbnailCacheStats, ThumbnailClearReport,
    ThumbnailConfig, ThumbnailDomain, ThumbnailHeadMetadata, ThumbnailHeadResolution,
    ThumbnailResolution, DEFAULT_THUMBNAIL_CACHE_MAX_MB, DEFAULT_THUMBNAIL_MAX_SOURCE_MB,
    DEFAULT_VIDEO_THUMBNAIL_MAX_SOURCE_MB, MAX_PREVIEW_EXCERPT_LINES,
    MAX_PREVIEW_FOLDER_SCAN_ENTRIES, MAX_PREVIEW_METADATA_ITEMS, MAX_PREVIEW_SAMPLE_ITEMS,
    MAX_PREVIEW_TEXT_BYTES, MAX_THUMBNAIL_CACHE_MAX_MB, MAX_THUMBNAIL_MAX_SOURCE_MB,
    MIN_THUMBNAIL_CACHE_MAX_MB, MIN_THUMBNAIL_MAX_SOURCE_MB, THUMBNAIL_JOB_TIMEOUT_SECS,
    THUMBNAIL_WINDOWS_COLD_TIMEOUT_SECS, VIDEO_THUMBNAIL_JOB_TIMEOUT_SECS,
};
pub use self::worker::{default_os_thumbnail_backend, ThumbnailRuntime};

pub(crate) use self::preview::{
    build_folder_preview_with_exclusions, build_nom_entity_preview_with_exclusions,
};
