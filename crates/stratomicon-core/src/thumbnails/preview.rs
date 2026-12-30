// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Tier B structured preview builder producing safe, pure-data [`FilePreview`] summaries for
//! `.nom` entities, UTF-8 text/code files, raster/media headers, `.zip` archives (without
//! extraction), folders, and binary files.

use std::borrow::Cow;
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

use stratomicon_library::{
    has_unsafe_relative_path_pattern, inspect_image_header, sanitize_single_line_label,
    split_file_name_stem_extension, BlockMember, BlockNode, PathExclusionSet,
};
use stratomicon_plugin::is_probably_utf8_text;

use crate::error::CoreError;
use crate::fs_util::{is_symlink_or_reparse_point, open_regular_file_nofollow};
use crate::nom::EntityDetail;

use super::types::{
    FilePreview, PreviewKind, PreviewMetadataItem, MAX_PREVIEW_EXCERPT_LINES,
    MAX_PREVIEW_FOLDER_SCAN_ENTRIES, MAX_PREVIEW_METADATA_ITEMS, MAX_PREVIEW_SAMPLE_ITEMS,
    MAX_PREVIEW_TEXT_BYTES,
};

/// Maximum trailing bytes scanned to locate a `.zip` End of Central Directory record (`66 KiB`).
const MAX_ZIP_EOCD_SCAN_BYTES: u64 = 66 * 1024;

/// Maximum central directory bytes read during a non-extracting `.zip` preview peek (`512 KiB`).
const MAX_ZIP_CD_PREVIEW_BYTES: usize = 512 * 1024;

/// Maximum leading header bytes sniffed for image/text detection (`64 KiB`).
const PREVIEW_HEADER_SNIFF_BYTES: usize = 64 * 1024;

/// Maximum sanitized characters per excerpt line in a Tier B preview card.
const MAX_EXCERPT_LINE_CHARS: usize = 200;

/// Known vault image extensions recognized during entity-blind cover image discovery.
const COVER_IMAGE_EXTENSIONS: &[&str] = &[
    ".avif", ".bmp", ".gif", ".heif", ".ico", ".jpeg", ".jpg", ".jxl", ".png", ".svg", ".webp",
];

/// Builds a pure-data Tier B [`FilePreview`] from a regular non-symlink file on disk (vault or system).
///
/// # Errors
///
/// Returns [`CoreError`] when the target is a symlink, missing, non-regular, or unreadable.
pub fn build_regular_file_preview(
    canonical_path: &Path,
    file_name: &str,
    mime_type: &str,
) -> Result<FilePreview, CoreError> {
    let (mut file, metadata) = open_regular_file_nofollow(canonical_path)?;
    let size_bytes = metadata.len();
    let (stem, extension) = split_file_name_stem_extension(file_name);
    let title = if stem.is_empty() {
        file_name.to_owned()
    } else {
        stem.to_owned()
    };
    let bare_mime = mime_type
        .split(';')
        .next()
        .map_or("application/octet-stream", str::trim)
        .to_ascii_lowercase();

    let sniff_cap = usize::try_from(size_bytes)
        .unwrap_or(PREVIEW_HEADER_SNIFF_BYTES)
        .min(PREVIEW_HEADER_SNIFF_BYTES);
    let mut sample = Vec::with_capacity(sniff_cap);
    let read_limit = u64::try_from(PREVIEW_HEADER_SNIFF_BYTES).unwrap_or(u64::MAX);
    (&file).take(read_limit).read_to_end(&mut sample)?;

    let mut chips = Vec::with_capacity(MAX_PREVIEW_METADATA_ITEMS);
    if !extension.is_empty() {
        push_chip(
            &mut chips,
            "extension",
            "Extension",
            &extension.to_ascii_uppercase(),
        );
    }
    push_chip(&mut chips, "size", "Size", &format_human_bytes(size_bytes));

    if bare_mime.starts_with("image/") {
        let header = inspect_image_header(&sample);
        let animated = header.is_some_and(|info| info.animated);
        if let Some(info) = header {
            push_chip(
                &mut chips,
                "dimensions",
                "Dimensions",
                &format!("{} × {}", info.width, info.height),
            );
            push_chip(
                &mut chips,
                "format",
                "Format",
                &info.format.to_ascii_uppercase(),
            );
            if info.animated {
                push_chip(&mut chips, "animated", "Playback", "Animated");
            }
        }
        return Ok(FilePreview {
            animated,
            cover_relative_path: None,
            excerpt_lines: Vec::new(),
            file_name: file_name.to_owned(),
            height: header.map(|info| info.height),
            kind: PreviewKind::Image,
            metadata: chips,
            mime_type: bare_mime,
            size_bytes,
            thumbnail_supported: true,
            title,
            width: header.map(|info| info.width),
        });
    }

    if bare_mime == "application/pdf" || extension.eq_ignore_ascii_case(".pdf") {
        return Ok(FilePreview {
            animated: false,
            cover_relative_path: None,
            excerpt_lines: Vec::new(),
            file_name: file_name.to_owned(),
            height: None,
            kind: PreviewKind::Pdf,
            metadata: chips,
            mime_type: "application/pdf".to_owned(),
            size_bytes,
            thumbnail_supported: true,
            title,
            width: None,
        });
    }

    if bare_mime.starts_with("video/") {
        return Ok(FilePreview {
            animated: false,
            cover_relative_path: None,
            excerpt_lines: Vec::new(),
            file_name: file_name.to_owned(),
            height: None,
            kind: PreviewKind::Video,
            metadata: chips,
            mime_type: bare_mime,
            size_bytes,
            thumbnail_supported: true,
            title,
            width: None,
        });
    }

    if bare_mime.starts_with("audio/") {
        return Ok(FilePreview {
            animated: false,
            cover_relative_path: None,
            excerpt_lines: Vec::new(),
            file_name: file_name.to_owned(),
            height: None,
            kind: PreviewKind::Audio,
            metadata: chips,
            mime_type: bare_mime,
            size_bytes,
            thumbnail_supported: true,
            title,
            width: None,
        });
    }

    if bare_mime == "application/zip" || extension.eq_ignore_ascii_case(".zip") {
        let mut excerpt_lines = Vec::new();
        if let Some(zip_summary) = peek_zip_central_directory(&mut file, size_bytes) {
            push_chip(
                &mut chips,
                "entries",
                "Entries",
                &zip_summary.total_entries.to_string(),
            );
            push_chip(
                &mut chips,
                "uncompressed",
                "Uncompressed",
                &format_human_bytes(zip_summary.total_uncompressed_bytes),
            );
            excerpt_lines = zip_summary.sample_names;
        }
        return Ok(FilePreview {
            animated: false,
            cover_relative_path: None,
            excerpt_lines,
            file_name: file_name.to_owned(),
            height: None,
            kind: PreviewKind::Archive,
            metadata: chips,
            mime_type: "application/zip".to_owned(),
            size_bytes,
            thumbnail_supported: false,
            title,
            width: None,
        });
    }

    let text_prefix_len = sample.len().min(MAX_PREVIEW_TEXT_BYTES);
    let text_slice = &sample[..text_prefix_len];
    if bare_mime.starts_with("text/")
        || matches!(
            bare_mime.as_str(),
            "application/json" | "application/xml" | "application/javascript" | "application/toml"
        )
        || is_probably_utf8_text(file_name, text_slice, size_bytes)
    {
        if let Some(valid_text) = decode_utf8_prefix(text_slice) {
            let excerpt_lines = extract_sanitized_text_lines(valid_text, MAX_PREVIEW_EXCERPT_LINES);
            push_chip(&mut chips, "encoding", "Encoding", "UTF-8");
            return Ok(FilePreview {
                animated: false,
                cover_relative_path: None,
                excerpt_lines,
                file_name: file_name.to_owned(),
                height: None,
                kind: PreviewKind::Text,
                metadata: chips,
                mime_type: if bare_mime == "application/octet-stream" {
                    "text/plain".to_owned()
                } else {
                    bare_mime
                },
                size_bytes,
                thumbnail_supported: false,
                title,
                width: None,
            });
        }
    }

    Ok(FilePreview {
        animated: false,
        cover_relative_path: None,
        excerpt_lines: Vec::new(),
        file_name: file_name.to_owned(),
        height: None,
        kind: PreviewKind::Binary,
        metadata: chips,
        mime_type: bare_mime,
        size_bytes,
        thumbnail_supported: false,
        title,
        width: None,
    })
}

/// Builds a pure-data Tier B [`FilePreview`] for a canonical `.nom` entity completely entity-blindly.
#[must_use]
pub fn build_nom_entity_preview(detail: &EntityDetail, size_bytes: u64) -> FilePreview {
    build_nom_entity_preview_with_exclusions(detail, size_bytes, None)
}

/// Builds a pure-data Tier B [`FilePreview`] for a canonical `.nom` entity, filtering any
/// discovered `cover_relative_path` against active vault `exclusions`.
#[must_use]
pub(crate) fn build_nom_entity_preview_with_exclusions(
    detail: &EntityDetail,
    size_bytes: u64,
    exclusions: Option<&PathExclusionSet>,
) -> FilePreview {
    let mut chips = Vec::with_capacity(MAX_PREVIEW_METADATA_ITEMS);
    push_chip(
        &mut chips,
        "directive",
        "Type",
        &sanitize_single_line_label(&detail.file.entity.directive, 48),
    );
    push_chip(
        &mut chips,
        "blocks",
        "Blocks",
        &detail.file.entity.blocks.len().to_string(),
    );
    if !detail.outgoing_links.is_empty() {
        push_chip(
            &mut chips,
            "links",
            "Links",
            &detail.outgoing_links.len().to_string(),
        );
    }
    if !detail.backlinks.is_empty() {
        push_chip(
            &mut chips,
            "backlinks",
            "Backlinks",
            &detail.backlinks.len().to_string(),
        );
    }
    push_chip(&mut chips, "size", "Size", &format_human_bytes(size_bytes));

    let mut excerpt_lines = Vec::new();
    let mut cover_relative_path: Option<String> = None;
    for block in &detail.file.entity.blocks {
        if cover_relative_path.is_none() {
            cover_relative_path = find_first_cover_image_path_in_block(block, exclusions);
        }
        if excerpt_lines.len() < MAX_PREVIEW_EXCERPT_LINES {
            collect_block_excerpt_lines(block, &mut excerpt_lines);
        }
    }

    let file_name = detail
        .relative_path
        .rsplit('/')
        .next()
        .unwrap_or(&detail.relative_path)
        .to_owned();
    FilePreview {
        animated: false,
        cover_relative_path,
        excerpt_lines,
        file_name,
        height: None,
        kind: PreviewKind::Document,
        metadata: chips,
        mime_type: "text/plain".to_owned(),
        size_bytes,
        thumbnail_supported: false,
        title: sanitize_single_line_label(&detail.title, 128),
        width: None,
    }
}

/// Builds a pure-data Tier B [`FilePreview`] summarizing a non-symlink directory with bounded scan.
///
/// # Errors
///
/// Returns [`CoreError`] when the directory is symlinked, missing, or unreadable.
pub fn build_folder_preview(
    canonical_dir: &Path,
    folder_name: &str,
) -> Result<FilePreview, CoreError> {
    build_folder_preview_with_exclusions(canonical_dir, folder_name, None, "", false)
}

/// Builds a pure-data Tier B [`FilePreview`] summarizing a non-symlink directory while skipping
/// symlinks/reparse points, optionally skipping dot-prefixed hidden entries, and filtering child
/// entries against active vault `exclusions`.
///
/// # Errors
///
/// Returns [`CoreError`] when the directory is symlinked, missing, or unreadable.
pub(crate) fn build_folder_preview_with_exclusions(
    canonical_dir: &Path,
    folder_name: &str,
    exclusions: Option<&PathExclusionSet>,
    relative_prefix: &str,
    skip_hidden: bool,
) -> Result<FilePreview, CoreError> {
    let symlink_meta = fs::symlink_metadata(canonical_dir)?;
    if is_symlink_or_reparse_point(&symlink_meta) {
        return Err(CoreError::InvalidRelativeFolderPath);
    }
    if !symlink_meta.is_dir() {
        return Err(CoreError::FolderNotFound);
    }

    let active_exclusions = exclusions.filter(|set| !set.is_empty());
    let mut total_scanned: usize = 0;
    let mut folder_count: usize = 0;
    let mut file_count: usize = 0;
    let mut truncated = false;
    let mut sample_names: Vec<String> = Vec::new();

    for entry in fs::read_dir(canonical_dir)? {
        let Ok(dir_entry) = entry else {
            continue;
        };
        let raw_name = dir_entry.file_name();
        let raw_name_str = raw_name.to_string_lossy();
        if skip_hidden && raw_name_str.starts_with('.') {
            continue;
        }
        let Ok(entry_meta) = fs::symlink_metadata(dir_entry.path()) else {
            continue;
        };
        if is_symlink_or_reparse_point(&entry_meta) {
            continue;
        }
        let entry_type = entry_meta.file_type();
        let is_dir = entry_type.is_dir();
        let is_file = entry_type.is_file();
        if !is_dir && !is_file {
            continue;
        }
        if let Some(exclusion_set) = active_exclusions {
            let entry_relative: Cow<'_, str> = if relative_prefix.is_empty() {
                Cow::Borrowed(raw_name_str.as_ref())
            } else {
                Cow::Owned(format!("{relative_prefix}/{raw_name_str}"))
            };
            let is_excluded = if is_dir {
                exclusion_set.is_dir_excluded(&entry_relative)
            } else {
                exclusion_set.is_file_excluded(&entry_relative)
            };
            if is_excluded {
                continue;
            }
        }
        if total_scanned >= MAX_PREVIEW_FOLDER_SCAN_ENTRIES {
            truncated = true;
            break;
        }
        total_scanned += 1;
        if is_dir {
            folder_count += 1;
        } else {
            file_count += 1;
        }
        if sample_names.len() < MAX_PREVIEW_SAMPLE_ITEMS {
            let name = sanitize_single_line_label(raw_name_str.as_ref(), MAX_EXCERPT_LINE_CHARS);
            if !name.is_empty() {
                sample_names.push(if is_dir { format!("{name}/") } else { name });
            }
        }
    }
    sample_names.sort();

    let mut chips = Vec::with_capacity(4);
    let items_value = if truncated {
        format!("{total_scanned}+")
    } else {
        total_scanned.to_string()
    };
    push_chip(&mut chips, "items", "Items", &items_value);
    push_chip(&mut chips, "folders", "Folders", &folder_count.to_string());
    push_chip(&mut chips, "files", "Files", &file_count.to_string());

    Ok(FilePreview {
        animated: false,
        cover_relative_path: None,
        excerpt_lines: sample_names,
        file_name: folder_name.to_owned(),
        height: None,
        kind: PreviewKind::Folder,
        metadata: chips,
        mime_type: "inode/directory".to_owned(),
        size_bytes: 0,
        thumbnail_supported: false,
        title: sanitize_single_line_label(folder_name, 128),
        width: None,
    })
}

/// Summary extracted from a `.zip` central directory without decompressing entries.
struct ZipPreviewSummary {
    sample_names: Vec<String>,
    total_entries: usize,
    total_uncompressed_bytes: u64,
}

/// Extracts bounded text lines from a `.nom` block's direct fields without hardcoding block names.
fn collect_block_excerpt_lines(block: &BlockNode, excerpt_lines: &mut Vec<String>) {
    for member in &block.children {
        if excerpt_lines.len() >= MAX_PREVIEW_EXCERPT_LINES {
            break;
        }
        match member {
            BlockMember::Field(field) => {
                for token in &field.arguments {
                    if excerpt_lines.len() >= MAX_PREVIEW_EXCERPT_LINES {
                        break;
                    }
                    let raw = token.as_str();
                    if raw.len() >= 2 && !looks_like_vault_image_path(raw) {
                        for line in raw.lines() {
                            if excerpt_lines.len() >= MAX_PREVIEW_EXCERPT_LINES {
                                break;
                            }
                            let cleaned = sanitize_single_line_label(line, MAX_EXCERPT_LINE_CHARS);
                            if !cleaned.is_empty() {
                                excerpt_lines.push(cleaned);
                            }
                        }
                    }
                }
            }
            BlockMember::SubBlock(sub_block) => {
                collect_block_excerpt_lines(sub_block, excerpt_lines);
            }
        }
    }
}

/// Decodes the longest valid UTF-8 prefix of `bytes` (trimming any split multi-byte sequence at EOF).
fn decode_utf8_prefix(bytes: &[u8]) -> Option<&str> {
    match std::str::from_utf8(bytes) {
        Ok(text) => Some(text),
        Err(error) => {
            let valid_up_to = error.valid_up_to();
            if valid_up_to == 0 {
                return None;
            }
            std::str::from_utf8(&bytes[..valid_up_to]).ok()
        }
    }
}

/// Splits `text` into up to `max_lines` sanitized non-control single lines.
fn extract_sanitized_text_lines(text: &str, max_lines: usize) -> Vec<String> {
    let mut lines = Vec::with_capacity(max_lines);
    for raw_line in text.lines() {
        if lines.len() >= max_lines {
            break;
        }
        let cleaned = sanitize_single_line_label(raw_line, MAX_EXCERPT_LINE_CHARS);
        lines.push(cleaned);
    }
    lines
}

/// Searches a `.nom` block tree entity-blindly for the first safe, non-excluded vault-relative
/// image path field.
fn find_first_cover_image_path_in_block(
    block: &BlockNode,
    exclusions: Option<&PathExclusionSet>,
) -> Option<String> {
    for member in &block.children {
        match member {
            BlockMember::Field(field) => {
                for token in &field.arguments {
                    let candidate = token.as_str().trim();
                    if looks_like_vault_image_path(candidate)
                        && !exclusions.is_some_and(|set| set.is_file_excluded(candidate))
                    {
                        return Some(candidate.to_owned());
                    }
                }
            }
            BlockMember::SubBlock(sub_block) => {
                if let Some(found) = find_first_cover_image_path_in_block(sub_block, exclusions) {
                    return Some(found);
                }
            }
        }
    }
    None
}

/// Formats byte sizes concisely (`B`, `KiB`, `MiB`, `GiB`).
fn format_human_bytes(bytes: u64) -> String {
    const KIB: u64 = 1024;
    const MIB: u64 = 1024 * 1024;
    const GIB: u64 = 1024 * 1024 * 1024;
    if bytes < KIB {
        format!("{bytes} B")
    } else if bytes < MIB {
        let tenths = (bytes.saturating_mul(10) / KIB) % 10;
        format!("{}.{tenths} KiB", bytes / KIB)
    } else if bytes < GIB {
        let tenths = (bytes.saturating_mul(10) / MIB) % 10;
        format!("{}.{tenths} MiB", bytes / MIB)
    } else {
        let tenths = (bytes.saturating_mul(10) / GIB) % 10;
        format!("{}.{tenths} GiB", bytes / GIB)
    }
}

/// Returns true when `candidate` is a safe vault-relative path with a recognized image extension.
fn looks_like_vault_image_path(candidate: &str) -> bool {
    if candidate.is_empty() || candidate.len() > 256 || has_unsafe_relative_path_pattern(candidate)
    {
        return false;
    }
    let lowered = candidate.to_ascii_lowercase();
    COVER_IMAGE_EXTENSIONS
        .iter()
        .any(|ext| lowered.ends_with(ext))
}

/// Reads a `.zip` file's End of Central Directory and Central Directory headers without extracting.
fn peek_zip_central_directory(file: &mut File, size_bytes: u64) -> Option<ZipPreviewSummary> {
    if size_bytes < 22 {
        return None;
    }
    let tail_len = size_bytes.min(MAX_ZIP_EOCD_SCAN_BYTES);
    let tail_start = size_bytes.saturating_sub(tail_len);
    file.seek(SeekFrom::Start(tail_start)).ok()?;
    let tail_cap = usize::try_from(tail_len).ok()?;
    let mut tail = vec![0_u8; tail_cap];
    file.read_exact(&mut tail).ok()?;

    let mut eocd_pos: Option<usize> = None;
    for index in (0..=tail.len().saturating_sub(22)).rev() {
        if tail[index..index + 4] == [0x50, 0x4B, 0x05, 0x06] {
            eocd_pos = Some(index);
            break;
        }
    }
    let eocd_index = eocd_pos?;
    let total_entries = usize::from(u16::from_le_bytes([
        tail[eocd_index + 10],
        tail[eocd_index + 11],
    ]));
    let cd_size = usize::try_from(u32::from_le_bytes([
        tail[eocd_index + 12],
        tail[eocd_index + 13],
        tail[eocd_index + 14],
        tail[eocd_index + 15],
    ]))
    .ok()?;
    let cd_offset = u64::from(u32::from_le_bytes([
        tail[eocd_index + 16],
        tail[eocd_index + 17],
        tail[eocd_index + 18],
        tail[eocd_index + 19],
    ]));
    if cd_offset >= size_bytes {
        return None;
    }
    let bounded_cd_len = cd_size
        .min(MAX_ZIP_CD_PREVIEW_BYTES)
        .min(usize::try_from(size_bytes.saturating_sub(cd_offset)).ok()?);
    file.seek(SeekFrom::Start(cd_offset)).ok()?;
    let mut cd_bytes = vec![0_u8; bounded_cd_len];
    file.read_exact(&mut cd_bytes).ok()?;

    let mut offset: usize = 0;
    let mut total_uncompressed_bytes: u64 = 0;
    let mut sample_names = Vec::new();
    let mut parsed_entries: usize = 0;

    while offset.saturating_add(46) <= cd_bytes.len() && parsed_entries < total_entries {
        if cd_bytes[offset..offset + 4] != [0x50, 0x4B, 0x01, 0x02] {
            break;
        }
        let uncompressed = u64::from(u32::from_le_bytes([
            cd_bytes[offset + 24],
            cd_bytes[offset + 25],
            cd_bytes[offset + 26],
            cd_bytes[offset + 27],
        ]));
        let name_len = usize::from(u16::from_le_bytes([
            cd_bytes[offset + 28],
            cd_bytes[offset + 29],
        ]));
        let extra_len = usize::from(u16::from_le_bytes([
            cd_bytes[offset + 30],
            cd_bytes[offset + 31],
        ]));
        let comment_len = usize::from(u16::from_le_bytes([
            cd_bytes[offset + 32],
            cd_bytes[offset + 33],
        ]));
        let name_start = offset + 46;
        let Some(name_end) = name_start.checked_add(name_len) else {
            break;
        };
        let Some(name_slice) = cd_bytes.get(name_start..name_end) else {
            break;
        };
        total_uncompressed_bytes = total_uncompressed_bytes.saturating_add(uncompressed);
        if sample_names.len() < MAX_PREVIEW_SAMPLE_ITEMS {
            let label = sanitize_single_line_label(
                &String::from_utf8_lossy(name_slice),
                MAX_EXCERPT_LINE_CHARS,
            );
            if !label.is_empty() {
                sample_names.push(label);
            }
        }
        parsed_entries += 1;
        let Some(next) = name_end
            .checked_add(extra_len)
            .and_then(|value| value.checked_add(comment_len))
        else {
            break;
        };
        offset = next;
    }

    Some(ZipPreviewSummary {
        sample_names,
        total_entries,
        total_uncompressed_bytes,
    })
}

/// Appends one sanitized metadata chip when under [`MAX_PREVIEW_METADATA_ITEMS`].
fn push_chip(chips: &mut Vec<PreviewMetadataItem>, key: &str, label: &str, value: &str) {
    if chips.len() >= MAX_PREVIEW_METADATA_ITEMS || value.trim().is_empty() {
        return;
    }
    chips.push(PreviewMetadataItem {
        key: key.to_owned(),
        label: label.to_owned(),
        value: sanitize_single_line_label(value, 96),
    });
}
