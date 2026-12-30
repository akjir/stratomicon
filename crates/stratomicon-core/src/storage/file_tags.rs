// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Vault image hierarchical tag domain models, streaming header-only embedded XMP extraction,
//! Immich-compatible `.xmp` sidecar persistence, and optional lossless embedded XMP writing.

use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use flate2::read::ZlibDecoder;
use stratomicon_library::{
    detect_image_xmp_container, extract_embedded_xmp, extract_tags_from_xmp_bytes,
    fallback_xmp_sidecar_path, is_taggable_media_path, is_taggable_video_path, looks_like_isobmff,
    normalize_tag_list, parse_png_itxt_xmp_chunk, preferred_xmp_sidecar_path,
    resolve_paired_media_for_xmp, splice_embedded_xmp, update_xmp_packet_tags, ExtractedImageXmp,
    ImageXmpContainer, ImageXmpError, ISO_BMFF_XMP_UUID, MAX_EMBEDDED_IMAGE_BYTES,
    MAX_IMAGE_CONTAINER_SCAN_CHUNKS, MAX_XMP_PACKET_BYTES,
};

use crate::error::CoreError;
use crate::fs_util::{
    is_symlink_or_reparse_point, open_regular_file_nofollow, read_regular_file_bounded_bytes,
    remove_file_if_exists, write_bytes_atomically, FileStatSignature,
};
use crate::index_health::IndexHealthStatus;
use crate::runtime::RelativeVaultPath;
use crate::storage::files::FileStore;

/// Maximum number of vault image paths accepted in one [`crate::CoreApi::batch_update_vault_file_tags`] request.
pub const MAX_BATCH_FILE_TAG_PATHS: usize = 256;

/// Maximum leading bytes read when sniffing JPEG/GIF embedded XMP headers (`64 KiB`).
const HEADER_SNIFF_BYTES: usize = 64 * 1024;

/// Maximum bytes read when scanning an SVG file for embedded XMP (`256 KiB`).
const SVG_HEADER_SNIFF_BYTES: usize = 256 * 1024;

/// Canonical 8-byte PNG signature used by the chunk-seeking reader.
const PNG_SIGNATURE: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];

/// Minimal empty-tag XMP override written in `Sidecar` mode only when clearing tags on an image
/// that still carries embedded XMP tags in its untouched binary.
const EMPTY_TAG_OVERRIDE_XMP: &[u8] = b"<?xpacket begin=\"\xEF\xBB\xBF\" id=\"W5M0MpCehiHzreSzNTczkc9d\"?>\n<x:xmpmeta xmlns:x=\"adobe:ns:meta/\">\n  <rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">\n    <rdf:Description rdf:about=\"\" xmlns:digiKam=\"http://www.digikam.org/ns/1.0/\">\n      <digiKam:TagsList>\n        <rdf:Seq/>\n      </digiKam:TagsList>\n    </rdf:Description>\n  </rdf:RDF>\n</x:xmpmeta>\n<?xpacket end=\"w\"?>\n";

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

/// Per-file failure entry reported by [`BatchUpdateVaultFileTagsResult`].
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BatchFileTagFailure {
    /// Stable machine-readable [`CoreError::code`] identifier.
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

/// Resolves an existing regular non-symlink companion `.xmp` sidecar for `image_rel`, preferring
/// `<image>.<ext>.xmp` over an unambiguous fallback `<stem>.xmp`.
pub(crate) fn resolve_existing_sidecar_for_image(
    files: &FileStore,
    image_rel: &str,
) -> Option<(String, PathBuf, FileStatSignature)> {
    let preferred_rel = preferred_xmp_sidecar_path(image_rel);
    if let Some(found) = probe_contained_regular_sidecar(files, &preferred_rel) {
        return Some(found);
    }
    let fallback_rel = fallback_xmp_sidecar_path(image_rel)?;
    // Ensure the fallback `<stem>.xmp` unambiguously pairs with `image_rel` (no sibling stem clash).
    let paired = resolve_paired_media_for_xmp(&fallback_rel, |candidate| {
        if candidate == image_rel {
            return true;
        }
        RelativeVaultPath::parse(candidate)
            .ok()
            .and_then(|rel| files.resolve_contained_file(&rel).ok())
            .is_some()
    });
    if paired.as_deref() != Some(image_rel) {
        return None;
    }
    probe_contained_regular_sidecar(files, &fallback_rel)
}

/// Extracts tags and stat metadata for one vault image directly from disk (sidecar overrides
/// embedded XMP, using streaming chunk-seeking reads so multi-MB pixel streams are never loaded).
pub(crate) fn extract_vault_image_tags_from_paths(
    image_abs: &Path,
    image_rel: &str,
    image_stat: FileStatSignature,
    sidecar: Option<(&Path, &str, FileStatSignature)>,
) -> PreparedVaultFileTags {
    if let Some((sidecar_abs, sidecar_rel, sidecar_stat)) = sidecar {
        let tags = read_xmp_sidecar_tags_lossy(sidecar_abs);
        return PreparedVaultFileTags {
            file_stat: image_stat,
            relative_path: image_rel.to_owned(),
            relative_path_lower: image_rel.to_lowercase(),
            sidecar_path: Some(sidecar_rel.to_owned()),
            sidecar_stat: Some(sidecar_stat),
            source: FileTagSource::Sidecar,
            tags,
        };
    }

    let embedded_tags = extract_embedded_image_tags_streaming(image_abs, image_rel);
    let source = if embedded_tags.is_empty() {
        FileTagSource::None
    } else {
        FileTagSource::Embedded
    };
    PreparedVaultFileTags {
        file_stat: image_stat,
        relative_path: image_rel.to_owned(),
        relative_path_lower: image_rel.to_lowercase(),
        sidecar_path: None,
        sidecar_stat: None,
        source,
        tags: embedded_tags,
    }
}

/// Reads tags for one contained vault image from disk using `files` (used on degraded fallback,
/// post-mutation re-indexing, and external watcher reconciliation).
///
/// # Errors
///
/// Returns [`CoreError`] when `image_rel` is invalid, excluded, not a taggable image, or missing.
pub(crate) fn inspect_vault_image_tags_on_disk(
    files: &FileStore,
    image_rel: &str,
) -> Result<PreparedVaultFileTags, CoreError> {
    let validated = RelativeVaultPath::parse(image_rel)?;
    files.ensure_file_not_excluded(validated.as_str())?;
    if !is_taggable_media_path(validated.as_str()) {
        return Err(CoreError::InvalidRelativeVaultPath);
    }
    let image_abs = files.resolve_contained_file(&validated)?;
    let image_meta = fs::symlink_metadata(&image_abs)?;
    if is_symlink_or_reparse_point(&image_meta) || !image_meta.file_type().is_file() {
        return Err(CoreError::InvalidRelativeVaultPath);
    }
    let image_stat = FileStatSignature::from_metadata(&image_meta);
    let sidecar = resolve_existing_sidecar_for_image(files, validated.as_str());
    let sidecar_ref = sidecar
        .as_ref()
        .map(|(rel, abs, stat)| (abs.as_path(), rel.as_str(), *stat));
    Ok(extract_vault_image_tags_from_paths(
        &image_abs,
        validated.as_str(),
        image_stat,
        sidecar_ref,
    ))
}

/// Validates and persists canonical hierarchical tags for `image_rel` according to `storage_mode`,
/// returning the freshly observed [`PreparedVaultFileTags`] snapshot for immediate `SQLite` upsert.
///
/// # Errors
///
/// Returns [`CoreError`] when the path is invalid/excluded/non-image/missing, any tag fails
/// canonical validation, or atomic filesystem persistence fails.
pub(crate) fn persist_vault_image_tags(
    files: &FileStore,
    image_rel: &str,
    raw_tags: &[String],
    storage_mode: ImageTagStorageMode,
) -> Result<PreparedVaultFileTags, CoreError> {
    let validated = RelativeVaultPath::parse(image_rel)?;
    files.ensure_file_not_excluded(validated.as_str())?;
    if !is_taggable_media_path(validated.as_str()) {
        return Err(CoreError::InvalidRelativeVaultPath);
    }
    let canonical_tags = normalize_tag_list(raw_tags).map_err(|error| CoreError::InvalidQuery {
        detail: error.to_string(),
    })?;
    let image_abs = files.resolve_contained_file(&validated)?;
    let canonical_image_rel = files
        .canonical_relative_path(&image_abs)
        .unwrap_or_else(|| validated.as_str().to_owned());

    if storage_mode == ImageTagStorageMode::Embedded {
        match persist_embedded_xmp(files, &image_abs, &canonical_image_rel, &canonical_tags) {
            Ok(prepared) => return Ok(prepared),
            Err(EmbeddedPersistError::FallbackToSidecar) => {}
            Err(EmbeddedPersistError::Fatal(error)) => return Err(error),
        }
    }

    persist_sidecar_xmp(files, &image_abs, &canonical_image_rel, &canonical_tags)
}

/// Internal outcome distinguishing unsupported embedded containers (automatic sidecar fallback) from
/// fatal validation or I/O errors.
enum EmbeddedPersistError {
    FallbackToSidecar,
    Fatal(CoreError),
}

/// Attempts lossless embedded XMP persistence inside `image_abs`, cleaning up or syncing any
/// existing companion `.xmp` sidecar so it never shadows updated embedded tags.
fn persist_embedded_xmp(
    files: &FileStore,
    image_abs: &Path,
    image_rel: &str,
    canonical_tags: &[String],
) -> Result<PreparedVaultFileTags, EmbeddedPersistError> {
    if is_taggable_video_path(image_rel) {
        return Err(EmbeddedPersistError::FallbackToSidecar);
    }
    let is_svg_path = image_rel
        .rsplit('.')
        .next()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("svg"));
    if !is_svg_path {
        if let Ok((mut file, _)) = open_regular_file_nofollow(image_abs) {
            let mut sniff = Vec::with_capacity(64);
            if (&mut file).take(64).read_to_end(&mut sniff).is_ok()
                && matches!(
                    detect_image_xmp_container(&sniff),
                    ImageXmpContainer::Gif
                        | ImageXmpContainer::IsoBmff
                        | ImageXmpContainer::Unsupported
                )
            {
                return Err(EmbeddedPersistError::FallbackToSidecar);
            }
        }
    }

    let image_bytes = read_regular_file_bounded_bytes(
        image_abs,
        MAX_EMBEDDED_IMAGE_BYTES,
        |length, max_length| CoreError::BinaryFileTooLarge { length, max_length },
    )
    .map_err(EmbeddedPersistError::Fatal)?;

    let existing_embedded_xml = match extract_embedded_xmp(&image_bytes) {
        Ok(ExtractedImageXmp::RawXml(xml)) => Some(xml),
        Ok(ExtractedImageXmp::CompressedPngZlib(zlib)) => inflate_zlib_bounded(&zlib),
        Ok(ExtractedImageXmp::None) => None,
        Err(ImageXmpError::UnsupportedContainer | ImageXmpError::XmpPacketTooLargeForContainer) => {
            return Err(EmbeddedPersistError::FallbackToSidecar);
        }
        Err(error) => {
            return Err(EmbeddedPersistError::Fatal(CoreError::InvalidQuery {
                detail: error.to_string(),
            }));
        }
    };

    let updated_xmp = update_xmp_packet_tags(existing_embedded_xml.as_deref(), canonical_tags)
        .map_err(|err| {
            EmbeddedPersistError::Fatal(CoreError::InvalidQuery {
                detail: err.to_string(),
            })
        })?;

    let patched_bytes = match splice_embedded_xmp(&image_bytes, updated_xmp.as_deref()) {
        Ok(bytes) => bytes,
        Err(ImageXmpError::UnsupportedContainer | ImageXmpError::XmpPacketTooLargeForContainer) => {
            return Err(EmbeddedPersistError::FallbackToSidecar);
        }
        Err(error) => {
            return Err(EmbeddedPersistError::Fatal(CoreError::InvalidQuery {
                detail: error.to_string(),
            }));
        }
    };

    write_bytes_atomically(
        image_abs,
        ".stratomicon-img-xmp-",
        ".tmp",
        &patched_bytes,
        false,
        CoreError::InvalidRelativeVaultPath,
    )
    .map_err(EmbeddedPersistError::Fatal)?;

    // Synchronize or remove any existing sidecar so stale sidecar tags never shadow embedded tags.
    let mut active_sidecar: Option<(String, FileStatSignature)> = None;
    if let Some((sidecar_rel, sidecar_abs, _)) =
        resolve_existing_sidecar_for_image(files, image_rel)
    {
        if let Ok(existing_sidecar) = read_regular_file_bounded_bytes(
            &sidecar_abs,
            MAX_XMP_PACKET_BYTES,
            |length, max_length| CoreError::RawTextFileTooLarge { length, max_length },
        ) {
            match extract_tags_from_xmp_bytes(&existing_sidecar) {
                Ok(parsed) if !parsed.has_foreign_metadata => {
                    let _ = remove_file_if_exists(&sidecar_abs);
                }
                Ok(_) => {
                    if let Ok(Some(synced_sidecar)) =
                        update_xmp_packet_tags(Some(&existing_sidecar), canonical_tags)
                    {
                        write_bytes_atomically(
                            &sidecar_abs,
                            ".stratomicon-xmp-",
                            ".tmp",
                            &synced_sidecar,
                            false,
                            CoreError::InvalidRelativeVaultPath,
                        )
                        .map_err(EmbeddedPersistError::Fatal)?;
                        if let Ok(meta) = fs::symlink_metadata(&sidecar_abs) {
                            active_sidecar =
                                Some((sidecar_rel, FileStatSignature::from_metadata(&meta)));
                        }
                    }
                }
                Err(_) => {}
            }
        }
    }

    let image_meta = fs::symlink_metadata(image_abs)
        .map_err(|e| EmbeddedPersistError::Fatal(CoreError::Io(e)))?;
    let file_stat = FileStatSignature::from_metadata(&image_meta);
    let (source, sidecar_path, sidecar_stat) = match active_sidecar {
        Some((rel, stat)) => (FileTagSource::Sidecar, Some(rel), Some(stat)),
        None => (
            if canonical_tags.is_empty() {
                FileTagSource::None
            } else {
                FileTagSource::Embedded
            },
            None,
            None,
        ),
    };

    Ok(PreparedVaultFileTags {
        file_stat,
        relative_path: image_rel.to_owned(),
        relative_path_lower: image_rel.to_lowercase(),
        sidecar_path,
        sidecar_stat,
        source,
        tags: canonical_tags.to_vec(),
    })
}

/// Persists canonical hierarchical tags into the image's companion `.xmp` sidecar without mutating
/// the original image binary.
fn persist_sidecar_xmp(
    files: &FileStore,
    image_abs: &Path,
    image_rel: &str,
    canonical_tags: &[String],
) -> Result<PreparedVaultFileTags, CoreError> {
    let existing_sidecar = resolve_existing_sidecar_for_image(files, image_rel);
    let (target_sidecar_rel, existing_bytes) = match existing_sidecar {
        Some((rel, abs, _)) => {
            let bytes = read_regular_file_bounded_bytes(
                &abs,
                MAX_XMP_PACKET_BYTES,
                |length, max_length| CoreError::RawTextFileTooLarge { length, max_length },
            )?;
            (rel, Some(bytes))
        }
        None => (preferred_xmp_sidecar_path(image_rel), None),
    };

    let target_sidecar_validated = RelativeVaultPath::parse(&target_sidecar_rel)?;
    files.ensure_file_not_excluded(target_sidecar_validated.as_str())?;
    let target_sidecar_abs = image_abs
        .parent()
        .ok_or(CoreError::InvalidRelativeVaultPath)?
        .join(
            Path::new(target_sidecar_validated.as_str())
                .file_name()
                .ok_or(CoreError::InvalidRelativeVaultPath)?,
        );

    // Reject symlinked sidecar targets before writing or deleting.
    if let Ok(meta) = fs::symlink_metadata(&target_sidecar_abs) {
        if is_symlink_or_reparse_point(&meta) || !meta.file_type().is_file() {
            return Err(CoreError::InvalidRelativeVaultPath);
        }
    }

    let next_packet =
        update_xmp_packet_tags(existing_bytes.as_deref(), canonical_tags).map_err(|error| {
            CoreError::InvalidQuery {
                detail: error.to_string(),
            }
        })?;

    let (written_sidecar, source) = if let Some(bytes) = next_packet {
        write_bytes_atomically(
            &target_sidecar_abs,
            ".stratomicon-xmp-",
            ".tmp",
            &bytes,
            false,
            CoreError::InvalidRelativeVaultPath,
        )?;
        let meta = fs::symlink_metadata(&target_sidecar_abs)?;
        (
            Some((target_sidecar_rel, FileStatSignature::from_metadata(&meta))),
            FileTagSource::Sidecar,
        )
    } else {
        // If untouched binary still embeds tags, keep a minimal empty-tag sidecar override so
        // clearing tags in Sidecar mode does not resurrect embedded tags on re-read.
        let embedded_tags = extract_embedded_image_tags_streaming(image_abs, image_rel);
        if embedded_tags.is_empty() {
            remove_file_if_exists(&target_sidecar_abs)?;
            (None, FileTagSource::None)
        } else {
            write_bytes_atomically(
                &target_sidecar_abs,
                ".stratomicon-xmp-",
                ".tmp",
                EMPTY_TAG_OVERRIDE_XMP,
                false,
                CoreError::InvalidRelativeVaultPath,
            )?;
            let meta = fs::symlink_metadata(&target_sidecar_abs)?;
            (
                Some((target_sidecar_rel, FileStatSignature::from_metadata(&meta))),
                FileTagSource::Sidecar,
            )
        }
    };

    let image_meta = fs::symlink_metadata(image_abs)?;
    let (sidecar_path, sidecar_stat) = match written_sidecar {
        Some((rel, stat)) => (Some(rel), Some(stat)),
        None => (None, None),
    };
    Ok(PreparedVaultFileTags {
        file_stat: FileStatSignature::from_metadata(&image_meta),
        relative_path: image_rel.to_owned(),
        relative_path_lower: image_rel.to_lowercase(),
        sidecar_path,
        sidecar_stat,
        source,
        tags: canonical_tags.to_vec(),
    })
}

/// Checks whether `relative_path` exists as a contained regular non-excluded file and returns its
/// `(relative_path, absolute_path, stat)`.
fn probe_contained_regular_sidecar(
    files: &FileStore,
    relative_path: &str,
) -> Option<(String, PathBuf, FileStatSignature)> {
    let validated = RelativeVaultPath::parse(relative_path).ok()?;
    files.ensure_file_not_excluded(validated.as_str()).ok()?;
    let abs = files.resolve_contained_file(&validated).ok()?;
    let meta = fs::symlink_metadata(&abs).ok()?;
    if is_symlink_or_reparse_point(&meta) || !meta.file_type().is_file() {
        return None;
    }
    let canonical_rel = files
        .canonical_relative_path(&abs)
        .unwrap_or_else(|| validated.as_str().to_owned());
    Some((canonical_rel, abs, FileStatSignature::from_metadata(&meta)))
}

/// Reads an `.xmp` sidecar file boundedly and extracts tags leniently (never failing indexing).
fn read_xmp_sidecar_tags_lossy(sidecar_abs: &Path) -> Vec<String> {
    let Ok(bytes) =
        read_regular_file_bounded_bytes(sidecar_abs, MAX_XMP_PACKET_BYTES, |length, max_length| {
            CoreError::RawTextFileTooLarge { length, max_length }
        })
    else {
        return Vec::new();
    };
    extract_tags_from_xmp_bytes(&bytes).map_or_else(|_| Vec::new(), |parsed| parsed.tags)
}

/// Extracts embedded XMP tags from an image file using streaming chunk seeking for PNG/WebP and
/// bounded header prefix reads for JPEG/GIF/SVG (never loading full multi-MB pixel streams).
fn extract_embedded_image_tags_streaming(image_abs: &Path, image_rel: &str) -> Vec<String> {
    let Ok((mut file, metadata)) = open_regular_file_nofollow(image_abs) else {
        return Vec::new();
    };
    let file_size = metadata.len();
    if file_size == 0 {
        return Vec::new();
    }

    let mut magic = [0_u8; 12];
    let magic_len = usize::try_from(file_size).unwrap_or(12).min(12);
    if file.read_exact(&mut magic[..magic_len]).is_err() {
        return Vec::new();
    }

    let extracted = if magic_len >= 8 && magic[..8] == PNG_SIGNATURE {
        seek_png_xmp_chunk(&mut file, file_size)
    } else if magic_len >= 12 && &magic[..4] == b"RIFF" && &magic[8..12] == b"WEBP" {
        seek_webp_xmp_chunk(&mut file, file_size)
    } else if looks_like_isobmff(&magic[..magic_len]) {
        seek_isobmff_xmp_box(&mut file, file_size)
    } else {
        let is_svg = image_rel
            .rsplit('.')
            .next()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("svg"));
        let read_cap = if is_svg {
            SVG_HEADER_SNIFF_BYTES
        } else {
            HEADER_SNIFF_BYTES
        };
        let mut buffer =
            Vec::with_capacity(usize::try_from(file_size).unwrap_or(read_cap).min(read_cap));
        buffer.extend_from_slice(&magic[..magic_len]);
        let remaining = read_cap.saturating_sub(magic_len);
        if remaining > 0 {
            let _ = (&mut file)
                .take(u64::try_from(remaining).unwrap_or(u64::MAX))
                .read_to_end(&mut buffer);
        }
        extract_embedded_xmp(&buffer).unwrap_or(ExtractedImageXmp::None)
    };

    let xml_bytes = match extracted {
        ExtractedImageXmp::RawXml(xml) => Some(xml),
        ExtractedImageXmp::CompressedPngZlib(zlib) => inflate_zlib_bounded(&zlib),
        ExtractedImageXmp::None => None,
    };
    xml_bytes
        .and_then(|bytes| extract_tags_from_xmp_bytes(&bytes).ok())
        .map_or_else(Vec::new, |parsed| parsed.tags)
}

/// Seeks across ISO BMFF / `QuickTime` boxes (`MP4`, `M4V`, `MOV`) skipping `mdat` media payloads
/// to locate an Adobe top-level `uuid` XMP box or `QuickTime` `moov -> udta -> XMP_` atom without
/// reading multi-megabyte video frames into RAM.
fn seek_isobmff_xmp_box(file: &mut File, file_size: u64) -> ExtractedImageXmp {
    let mut boxes_scanned: usize = 0;
    seek_isobmff_range(file, 0, file_size, 0, &mut boxes_scanned)
}

/// Recursively seeks ISO BMFF boxes within `[start..limit)` up to depth 2 (`root` -> `moov` -> `udta`).
fn seek_isobmff_range(
    file: &mut File,
    start: u64,
    limit: u64,
    depth: u8,
    boxes_scanned: &mut usize,
) -> ExtractedImageXmp {
    let mut offset = start;
    let mut header = [0_u8; 8];
    let mut large_buf = [0_u8; 8];
    let max_xmp = u64::try_from(MAX_XMP_PACKET_BYTES).unwrap_or(u64::MAX);

    while offset.saturating_add(8) <= limit && *boxes_scanned < MAX_IMAGE_CONTAINER_SCAN_CHUNKS {
        *boxes_scanned += 1;
        if file.seek(SeekFrom::Start(offset)).is_err() || file.read_exact(&mut header).is_err() {
            break;
        }
        let raw_size = u32::from_be_bytes([header[0], header[1], header[2], header[3]]);
        let box_type = [header[4], header[5], header[6], header[7]];
        let (header_len, next_offset) = match raw_size {
            0 => (8_u64, limit),
            1 => {
                if offset.saturating_add(16) > limit || file.read_exact(&mut large_buf).is_err() {
                    break;
                }
                let large_size = u64::from_be_bytes(large_buf);
                if large_size < 16 {
                    break;
                }
                let Some(end) = offset.checked_add(large_size) else {
                    break;
                };
                (16_u64, end)
            }
            size if size >= 8 => {
                let Some(end) = offset.checked_add(u64::from(size)) else {
                    break;
                };
                (8_u64, end)
            }
            _ => break,
        };
        if next_offset > limit || next_offset <= offset {
            break;
        }
        let Some(payload_start) = offset.checked_add(header_len) else {
            break;
        };
        let payload_len = next_offset.saturating_sub(payload_start);

        if depth == 0 && &box_type == b"uuid" && payload_len >= 16 {
            let xmp_len = payload_len - 16;
            if xmp_len <= max_xmp {
                let mut uuid = [0_u8; 16];
                if file.read_exact(&mut uuid).is_ok() && uuid == ISO_BMFF_XMP_UUID {
                    if let Ok(len_usize) = usize::try_from(xmp_len) {
                        let mut payload = vec![0_u8; len_usize];
                        if file.read_exact(&mut payload).is_ok() {
                            return ExtractedImageXmp::RawXml(payload);
                        }
                    }
                    return ExtractedImageXmp::None;
                }
            }
        } else if depth == 0 && &box_type == b"moov" {
            let nested = seek_isobmff_range(file, payload_start, next_offset, 1, boxes_scanned);
            if nested != ExtractedImageXmp::None {
                return nested;
            }
        } else if depth == 1 && &box_type == b"udta" {
            let nested = seek_isobmff_range(file, payload_start, next_offset, 2, boxes_scanned);
            if nested != ExtractedImageXmp::None {
                return nested;
            }
        } else if depth == 2 && &box_type == b"XMP_" {
            if payload_len <= max_xmp {
                if let Ok(len_usize) = usize::try_from(payload_len) {
                    let mut payload = vec![0_u8; len_usize];
                    if file.read_exact(&mut payload).is_ok() {
                        return ExtractedImageXmp::RawXml(payload);
                    }
                }
            }
            return ExtractedImageXmp::None;
        }

        offset = next_offset;
    }

    ExtractedImageXmp::None
}

/// Seeks across PNG chunks skipping `IDAT` pixel payloads to locate an `iTXt` XMP chunk anywhere in
/// the file without reading megabytes of pixel data.
fn seek_png_xmp_chunk(file: &mut File, file_size: u64) -> ExtractedImageXmp {
    if file.seek(SeekFrom::Start(8)).is_err() {
        return ExtractedImageXmp::None;
    }
    let mut offset: u64 = 8;
    let mut header = [0_u8; 8];
    let mut chunks: usize = 0;

    while offset.saturating_add(12) <= file_size && chunks < MAX_IMAGE_CONTAINER_SCAN_CHUNKS {
        chunks += 1;
        if file.read_exact(&mut header).is_err() {
            break;
        }
        let chunk_len = u64::from(u32::from_be_bytes([
            header[0], header[1], header[2], header[3],
        ]));
        let chunk_type = &header[4..8];
        let Some(next_offset) = offset
            .checked_add(12)
            .and_then(|v| v.checked_add(chunk_len))
        else {
            break;
        };
        if next_offset > file_size {
            break;
        }

        if chunk_type == b"iTXt" {
            let max_itxt =
                u64::try_from(MAX_XMP_PACKET_BYTES.saturating_add(128)).unwrap_or(u64::MAX);
            if chunk_len <= max_itxt {
                if let Ok(len_usize) = usize::try_from(chunk_len) {
                    let mut payload = vec![0_u8; len_usize];
                    if file.read_exact(&mut payload).is_ok() {
                        if let Ok(parsed) = parse_png_itxt_xmp_chunk(&payload) {
                            if parsed != ExtractedImageXmp::None {
                                return parsed;
                            }
                        }
                    }
                }
            }
        }
        if chunk_type == b"IEND" {
            break;
        }
        if file.seek(SeekFrom::Start(next_offset)).is_err() {
            break;
        }
        offset = next_offset;
    }
    ExtractedImageXmp::None
}

/// Seeks across WebP RIFF chunks skipping pixel payloads (`VP8 `, `VP8L`, `ANMF`) to locate `XMP `.
fn seek_webp_xmp_chunk(file: &mut File, file_size: u64) -> ExtractedImageXmp {
    if file.seek(SeekFrom::Start(12)).is_err() {
        return ExtractedImageXmp::None;
    }
    let mut offset: u64 = 12;
    let mut header = [0_u8; 8];
    let mut chunks: usize = 0;

    while offset.saturating_add(8) <= file_size && chunks < MAX_IMAGE_CONTAINER_SCAN_CHUNKS {
        chunks += 1;
        if file.read_exact(&mut header).is_err() {
            break;
        }
        let fourcc = &header[0..4];
        let chunk_len = u64::from(u32::from_le_bytes([
            header[4], header[5], header[6], header[7],
        ]));
        let padded_len = chunk_len.saturating_add(chunk_len & 1);
        let Some(data_end) = offset.checked_add(8).and_then(|v| v.checked_add(chunk_len)) else {
            break;
        };
        let Some(next_offset) = offset
            .checked_add(8)
            .and_then(|v| v.checked_add(padded_len))
        else {
            break;
        };
        if data_end > file_size {
            break;
        }

        if fourcc == b"XMP " {
            let max_xmp = u64::try_from(MAX_XMP_PACKET_BYTES).unwrap_or(u64::MAX);
            if chunk_len <= max_xmp {
                if let Ok(len_usize) = usize::try_from(chunk_len) {
                    let mut payload = vec![0_u8; len_usize];
                    if file.read_exact(&mut payload).is_ok() {
                        return ExtractedImageXmp::RawXml(payload);
                    }
                }
            }
            return ExtractedImageXmp::None;
        }
        if file.seek(SeekFrom::Start(next_offset)).is_err() {
            break;
        }
        offset = next_offset;
    }
    ExtractedImageXmp::None
}

/// Inflates a compressed PNG `iTXt` zlib XMP payload enforcing [`MAX_XMP_PACKET_BYTES`] strictly.
fn inflate_zlib_bounded(compressed: &[u8]) -> Option<Vec<u8>> {
    let decoder = ZlibDecoder::new(compressed);
    let mut out = Vec::new();
    let limit = u64::try_from(MAX_XMP_PACKET_BYTES.saturating_add(1)).unwrap_or(u64::MAX);
    decoder.take(limit).read_to_end(&mut out).ok()?;
    if out.len() > MAX_XMP_PACKET_BYTES {
        return None;
    }
    Some(out)
}

/// Best-effort companion `.xmp` sidecar move paired with a moved/renamed taggable media file.
pub(crate) fn move_companion_sidecar_if_present(
    files: &FileStore,
    old_image_rel: &str,
    new_image_rel: &str,
) -> Option<String> {
    if !is_taggable_media_path(old_image_rel) || !is_taggable_media_path(new_image_rel) {
        return None;
    }
    let old_preferred = preferred_xmp_sidecar_path(old_image_rel);
    let (old_sidecar_rel, old_sidecar_abs, _) =
        resolve_existing_sidecar_for_image(files, old_image_rel)?;
    let new_sidecar_rel = if old_sidecar_rel == old_preferred {
        preferred_xmp_sidecar_path(new_image_rel)
    } else {
        fallback_xmp_sidecar_path(new_image_rel)
            .unwrap_or_else(|| preferred_xmp_sidecar_path(new_image_rel))
    };
    let new_validated = RelativeVaultPath::parse(&new_sidecar_rel).ok()?;
    if files
        .ensure_file_not_excluded(new_validated.as_str())
        .is_err()
    {
        return None;
    }
    let new_image_validated = RelativeVaultPath::parse(new_image_rel).ok()?;
    let new_image_abs = files.resolve_contained_file(&new_image_validated).ok()?;
    let new_sidecar_abs = new_image_abs
        .parent()?
        .join(Path::new(new_validated.as_str()).file_name()?);

    if fs::symlink_metadata(&new_sidecar_abs).is_ok()
        && !FileStore::is_same_physical_file(&old_sidecar_abs, &new_sidecar_abs)
    {
        return None;
    }
    match crate::fs_util::rename_with_retry(&old_sidecar_abs, &new_sidecar_abs) {
        Ok(()) => Some(new_sidecar_rel),
        Err(_) => None,
    }
}

/// Best-effort companion `.xmp` sidecar copy paired with a copied taggable media file.
pub(crate) fn copy_companion_sidecar_if_present(
    files: &FileStore,
    source_image_rel: &str,
    target_image_rel: &str,
) -> Option<String> {
    if !is_taggable_media_path(source_image_rel) || !is_taggable_media_path(target_image_rel) {
        return None;
    }
    let (_, source_sidecar_abs, _) = resolve_existing_sidecar_for_image(files, source_image_rel)?;
    let bytes = read_regular_file_bounded_bytes(
        &source_sidecar_abs,
        MAX_XMP_PACKET_BYTES,
        |length, max_length| CoreError::RawTextFileTooLarge { length, max_length },
    )
    .ok()?;
    let target_sidecar_rel = preferred_xmp_sidecar_path(target_image_rel);
    let target_validated = RelativeVaultPath::parse(&target_sidecar_rel).ok()?;
    if files
        .ensure_file_not_excluded(target_validated.as_str())
        .is_err()
    {
        return None;
    }
    let target_image_validated = RelativeVaultPath::parse(target_image_rel).ok()?;
    let target_image_abs = files.resolve_contained_file(&target_image_validated).ok()?;
    let target_sidecar_abs = target_image_abs
        .parent()?
        .join(Path::new(target_validated.as_str()).file_name()?);
    if fs::symlink_metadata(&target_sidecar_abs).is_ok() {
        return None;
    }
    write_bytes_atomically(
        &target_sidecar_abs,
        ".stratomicon-xmp-",
        ".tmp",
        &bytes,
        false,
        CoreError::InvalidRelativeVaultPath,
    )
    .ok()?;
    Some(target_sidecar_rel)
}

/// Best-effort companion `.xmp` sidecar deletion paired with a deleted taggable media file.
pub(crate) fn delete_companion_sidecar_if_present(
    files: &FileStore,
    deleted_image_rel: &str,
) -> Option<String> {
    if !is_taggable_media_path(deleted_image_rel) {
        return None;
    }
    let (sidecar_rel, sidecar_abs, _) =
        resolve_existing_sidecar_for_image(files, deleted_image_rel)?;
    if remove_file_if_exists(&sidecar_abs).is_ok() {
        Some(sidecar_rel)
    } else {
        None
    }
}
