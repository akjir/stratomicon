// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure domain types and constants for vault media hierarchical XMP tagging.

use crate::fs_util::FileStatSignature;
use crate::index_health::IndexHealthStatus;

/// Maximum number of vault image paths accepted in one [`crate::CoreApi::batch_update_vault_file_tags`] request.
pub const MAX_BATCH_FILE_TAG_PATHS: usize = 256;

/// Active metadata source from which an image's current tags were loaded.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum FileTagSource {
    /// Tags were read directly from embedded XMP inside the image container.
    Embedded,
    /// No tags or XMP metadata were present on disk.
    #[default]
    None,
    /// Tags were read from an accompanying `.xmp` sidecar file (overriding embedded XMP).
    Sidecar,
}

impl FileTagSource {
    /// Returns the canonical lowercase wire discriminator (`"none"`, `"sidecar"`, or `"embedded"`).
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Embedded => "embedded",
            Self::None => "none",
            Self::Sidecar => "sidecar",
        }
    }

    /// Parses a canonical lowercase wire discriminator into a [`FileTagSource`].
    #[must_use]
    pub fn from_str_name(raw: &str) -> Option<Self> {
        match raw.trim() {
            "embedded" => Some(Self::Embedded),
            "none" => Some(Self::None),
            "sidecar" => Some(Self::Sidecar),
            _ => None,
        }
    }
}

/// Vault-synced write policy configured by `core.image_tag_storage`.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum ImageTagStorageMode {
    /// Losslessly splice XMP into supported image containers (`JPEG`, `PNG`, `WebP`, `SVG`),
    /// falling back to `.xmp` sidecars for unsupported formats (`BMP`, `ICO`, `AVIF`, `GIF`).
    Embedded,
    /// Never mutate original image binaries; write/merge `<image>.<ext>.xmp` sidecars (Immich model).
    #[default]
    Sidecar,
}

impl ImageTagStorageMode {
    /// Returns the canonical lowercase setting string (`"sidecar"` or `"embedded"`).
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Embedded => "embedded",
            Self::Sidecar => "sidecar",
        }
    }

    /// Parses a setting value string into an [`ImageTagStorageMode`].
    #[must_use]
    pub fn from_str_name(raw: &str) -> Option<Self> {
        match raw.trim() {
            "embedded" => Some(Self::Embedded),
            "sidecar" => Some(Self::Sidecar),
            _ => None,
        }
    }
}

/// Per-file failure entry reported by [`BatchUpdateVaultFileTagsResult`].
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BatchFileTagFailure {
    /// Stable machine-readable [`crate::CoreError::code`] identifier.
    pub code: String,
    /// Sanitized single-line diagnostic explaining why this file could not be updated.
    pub message: String,
    /// Normalized vault-relative path of the failed target.
    pub relative_path: String,
}

/// Result summary returned after applying a batch tag add/remove operation across vault images.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct BatchUpdateVaultFileTagsResult {
    /// Files that could not be updated (missing, excluded, invalid format, or I/O error).
    pub failed: Vec<BatchFileTagFailure>,
    /// Files successfully persisted and re-indexed with their resulting tag snapshots.
    pub updated: Vec<VaultFileTagDetail>,
}

/// Detailed hierarchical tag snapshot for one vault image file.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VaultFileTagDetail {
    /// Normalized forward-slash vault-relative path of the image.
    pub relative_path: String,
    /// Normalized vault-relative path of the active `.xmp` sidecar when `source == Sidecar`.
    pub sidecar_path: Option<String>,
    /// On-disk metadata source providing these tags (`sidecar`, `embedded`, or `none`).
    pub source: FileTagSource,
    /// Canonically sorted, deduplicated hierarchical tags (`tag/subtag/...`).
    pub tags: Vec<String>,
}

/// Optional filter criteria accepted by [`crate::CoreApi::list_vault_file_tags`].
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct VaultFileTagFilter {
    /// Optional normalized relative folder prefix scoping returned image entries.
    pub folder_prefix: Option<String>,
    /// When `true`, also returns indexed vault images that currently have zero tags.
    pub include_untagged: bool,
    /// Optional hierarchical tag prefix (`"Travel"` matches `"Travel"` and `"Travel/Europe"`).
    pub tag_prefix: Option<String>,
}

/// Indexed image tag summary entry returned inside [`VaultFileTagsListing`].
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VaultFileTagSummary {
    /// Normalized forward-slash vault-relative path of the image.
    pub relative_path: String,
    /// Normalized vault-relative path of the active `.xmp` sidecar when present.
    pub sidecar_path: Option<String>,
    /// Active metadata source (`sidecar`, `embedded`, or `none`).
    pub source: FileTagSource,
    /// Canonically sorted hierarchical tags attached to this image.
    pub tags: Vec<String>,
}

/// Complete indexed image tag listing and rolled-up tag counts returned by `CoreApi`.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct VaultFileTagsListing {
    /// Matching vault image tag summaries ordered deterministically by relative path.
    pub files: Vec<VaultFileTagSummary>,
    /// Consistency status of the disposable `SQLite` index when serving this listing.
    pub index_status: IndexHealthStatus,
    /// Rolled-up deduplicated hierarchical tag counts ordered by lowercase key.
    pub tag_counts: Vec<VaultTagCount>,
}

/// Rolled-up deduplicated image count for a tag path or ancestor prefix.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VaultTagCount {
    /// Number of unique matching images carrying this tag or any descendant subtag.
    pub count: usize,
    /// Canonical lowercase lookup key of the tag path.
    pub key: String,
    /// Representative display casing of the tag path.
    pub tag: String,
}

/// Pre-extracted `SQLite` row snapshot for one vault image and its optional companion `.xmp` sidecar.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct PreparedVaultFileTags {
    pub(crate) file_stat: FileStatSignature,
    pub(crate) relative_path: String,
    pub(crate) relative_path_lower: String,
    pub(crate) sidecar_path: Option<String>,
    pub(crate) sidecar_stat: Option<FileStatSignature>,
    pub(crate) source: FileTagSource,
    pub(crate) tags: Vec<String>,
}

impl PreparedVaultFileTags {
    /// Converts this internal index payload into a public [`VaultFileTagDetail`].
    #[must_use]
    pub(crate) fn to_detail(&self) -> VaultFileTagDetail {
        VaultFileTagDetail {
            relative_path: self.relative_path.clone(),
            sidecar_path: self.sidecar_path.clone(),
            source: self.source,
            tags: self.tags.clone(),
        }
    }
}
