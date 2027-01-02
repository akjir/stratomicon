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
    has_unsafe_relative_path_pattern, inspect_image_header, is_video_container_mime,
    sanitize_single_line_label, split_file_name_stem_extension, BlockMember, BlockNode,
    PathExclusionSet,
};
use stratomicon_plugin::is_probably_utf8_text;

use crate::error::CoreError;
use crate::fs_util::{is_symlink_or_reparse_point, open_regular_file_nofollow};
use crate::nom::EntityDetail;
use crate::storage::files::probe_opened_media_file_with_sample;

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

    if is_video_container_mime(&bare_mime) {
        let probed = probe_opened_media_file_with_sample(
            &mut file, &sample, size_bytes, file_name, &bare_mime,
        )
        .ok();
        let first_video = probed
            .as_ref()
            .and_then(|report| report.video_tracks.first());
        let width = first_video.and_then(|track| track.width);
        let height = first_video.and_then(|track| track.height);
        let duration_ms = probed.as_ref().and_then(|report| report.duration_ms);
        if let (Some(video_width), Some(video_height)) = (width, height) {
            push_chip(
                &mut chips,
                "dimensions",
                "Dimensions",
                &format!("{video_width} × {video_height}"),
            );
        }
        if let Some(ms) = duration_ms {
            push_chip(&mut chips, "duration", "Duration", &format_duration_ms(ms));
        }
        return Ok(FilePreview {
            animated: false,
            cover_relative_path: None,
            excerpt_lines: Vec::new(),
            file_name: file_name.to_owned(),
            height,
            kind: PreviewKind::Video,
            metadata: chips,
            mime_type: bare_mime,
            size_bytes,
            thumbnail_supported: true,
            title,
            width,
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

/// Formats playback durations concisely (`M:SS` or `H:MM:SS`).
fn format_duration_ms(duration_ms: u64) -> String {
    let total_secs = duration_ms / 1000;
    let hours = total_secs / 3600;
    let minutes = (total_secs % 3600) / 60;
    let seconds = total_secs % 60;
    if hours > 0 {
        format!("{hours}:{minutes:02}:{seconds:02}")
    } else {
        format!("{minutes}:{seconds:02}")
    }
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

#[cfg(test)]
mod tests {
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    use super::*;

    static PREVIEW_TEST_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    fn unique_preview_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let sequence = PREVIEW_TEST_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "stratomicon-preview-{label}-{}-{nanos}-{sequence}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).expect("create preview temp dir");
        dir
    }

    fn mp4_box(box_type: [u8; 4], payload: &[u8]) -> Vec<u8> {
        let total = u32::try_from(payload.len() + 8).expect("box len fits u32");
        let mut out = Vec::with_capacity(payload.len() + 8);
        out.extend_from_slice(&total.to_be_bytes());
        out.extend_from_slice(&box_type);
        out.extend_from_slice(payload);
        out
    }

    fn ebml_vint_size(len: usize) -> Vec<u8> {
        if len < 127 {
            vec![0x80 | u8::try_from(len).expect("len < 127")]
        } else {
            let bytes = u16::try_from(len)
                .expect("len fits 14-bit vint")
                .to_be_bytes();
            vec![0x40 | bytes[0], bytes[1]]
        }
    }

    fn ebml_element(id: &[u8], payload: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(id);
        out.extend_from_slice(&ebml_vint_size(payload.len()));
        out.extend_from_slice(payload);
        out
    }

    #[test]
    fn regular_file_preview_extracts_mp4_dimensions_and_duration_past_mdat() {
        let dir = unique_preview_dir("mp4");
        let path = dir.join("clip.mp4");

        // Build ftyp + large mdat + trailing moov(mvhd + trak(tkhd)) to test streaming box seek.
        let ftyp = mp4_box(*b"ftyp", b"isom\0\0\x02\0isomiso2");
        let mdat = mp4_box(*b"mdat", &vec![0_u8; 96 * 1024]);

        // mvhd version 0: 12 zero bytes (version/flags/times) + timescale=1000 + duration=65000 (1:05)
        let mut mvhd_payload = vec![0_u8; 20];
        mvhd_payload[12..16].copy_from_slice(&1000_u32.to_be_bytes());
        mvhd_payload[16..20].copy_from_slice(&65_000_u32.to_be_bytes());
        let mvhd = mp4_box(*b"mvhd", &mvhd_payload);

        // tkhd version 0 (84 bytes): width at 76..80 (1920.0 fixed 16.16), height at 80..84 (1080.0)
        let mut tkhd_payload = vec![0_u8; 84];
        tkhd_payload[76..80].copy_from_slice(&(1920_u32 << 16).to_be_bytes());
        tkhd_payload[80..84].copy_from_slice(&(1080_u32 << 16).to_be_bytes());
        let trak = mp4_box(*b"trak", &mp4_box(*b"tkhd", &tkhd_payload));

        let mut moov_payload = Vec::new();
        moov_payload.extend_from_slice(&mvhd);
        moov_payload.extend_from_slice(&trak);
        let moov = mp4_box(*b"moov", &moov_payload);

        let mut mp4 = Vec::new();
        mp4.extend_from_slice(&ftyp);
        mp4.extend_from_slice(&mdat);
        mp4.extend_from_slice(&moov);
        fs::write(&path, &mp4).expect("write minimal mp4");

        let preview =
            build_regular_file_preview(&path, "clip.mp4", "video/mp4").expect("build mp4 preview");
        assert_eq!(preview.kind, PreviewKind::Video);
        assert_eq!(preview.width, Some(1920));
        assert_eq!(preview.height, Some(1080));
        assert!(
            preview
                .metadata
                .iter()
                .any(|chip| chip.key == "dimensions" && chip.value == "1920 × 1080"),
            "expected Dimensions chip in {:?}",
            preview.metadata
        );
        assert!(
            preview
                .metadata
                .iter()
                .any(|chip| chip.key == "duration" && chip.value == "1:05"),
            "expected Duration chip in {:?}",
            preview.metadata
        );

        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn regular_file_preview_extracts_webm_dimensions_and_duration() {
        let dir = unique_preview_dir("webm");
        let path = dir.join("demo.webm");

        let ebml_header = ebml_element(
            &[0x1A, 0x45, 0xDF, 0xA3],
            &ebml_element(&[0x42, 0x82], b"webm"),
        );

        // Segment -> Info (TimestampScale = 1_000_000 ns, Duration = 125_000.0 ticks = 2:05)
        let mut info_payload = Vec::new();
        info_payload.extend_from_slice(&ebml_element(
            &[0x2A, 0xD7, 0xB1],
            &1_000_000_u32.to_be_bytes(),
        ));
        info_payload.extend_from_slice(&ebml_element(&[0x44, 0x89], &125_000.0_f64.to_be_bytes()));
        let info = ebml_element(&[0x15, 0x49, 0xA9, 0x66], &info_payload);

        // Segment -> Tracks -> TrackEntry (TrackType=1 video, Video -> PixelWidth=1280, PixelHeight=720)
        let mut video_payload = Vec::new();
        video_payload.extend_from_slice(&ebml_element(&[0xB0], &1280_u16.to_be_bytes()));
        video_payload.extend_from_slice(&ebml_element(&[0xBA], &720_u16.to_be_bytes()));
        let mut track_entry_payload = Vec::new();
        track_entry_payload.extend_from_slice(&ebml_element(&[0x83], &[1]));
        track_entry_payload.extend_from_slice(&ebml_element(&[0xE0], &video_payload));
        let tracks = ebml_element(
            &[0x16, 0x54, 0xAE, 0x6B],
            &ebml_element(&[0xAE], &track_entry_payload),
        );

        let mut segment_payload = Vec::new();
        segment_payload.extend_from_slice(&info);
        segment_payload.extend_from_slice(&tracks);
        let segment = ebml_element(&[0x18, 0x53, 0x80, 0x67], &segment_payload);

        let mut webm = Vec::new();
        webm.extend_from_slice(&ebml_header);
        webm.extend_from_slice(&segment);
        fs::write(&path, &webm).expect("write minimal webm");

        let preview = build_regular_file_preview(&path, "demo.webm", "video/webm")
            .expect("build webm preview");
        assert_eq!(preview.kind, PreviewKind::Video);
        assert_eq!(preview.width, Some(1280));
        assert_eq!(preview.height, Some(720));
        assert!(
            preview
                .metadata
                .iter()
                .any(|chip| chip.key == "dimensions" && chip.value == "1280 × 720"),
            "expected Dimensions chip in {:?}",
            preview.metadata
        );
        assert!(
            preview
                .metadata
                .iter()
                .any(|chip| chip.key == "duration" && chip.value == "2:05"),
            "expected Duration chip in {:?}",
            preview.metadata
        );

        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn regular_file_preview_extracts_wmv_asf_dimensions_and_duration() {
        let dir = unique_preview_dir("wmv");
        let path = dir.join("clip.wmv");

        // ASF File Properties: 95_000 ms play duration minus 5_000 ms preroll = 90_000 ms (1:30).
        let mut file_props_payload = vec![0_u8; 80];
        file_props_payload[40..48].copy_from_slice(&950_000_000_u64.to_le_bytes());
        file_props_payload[56..64].copy_from_slice(&5_000_u64.to_le_bytes());
        let mut file_props = Vec::new();
        file_props.extend_from_slice(&[
            0xA1, 0xDC, 0xAB, 0x8C, 0x47, 0xA9, 0xCF, 0x11, 0x8E, 0xE4, 0x00, 0xC0, 0x0C, 0x20,
            0x53, 0x65,
        ]);
        let file_props_len =
            u64::try_from(24 + file_props_payload.len()).expect("file props object len");
        file_props.extend_from_slice(&file_props_len.to_le_bytes());
        file_props.extend_from_slice(&file_props_payload);

        // ASF Video Stream Properties: 1280x720 WMV3.
        let mut video_ts = vec![0_u8; 51];
        video_ts[0..4].copy_from_slice(&1280_u32.to_le_bytes());
        video_ts[4..8].copy_from_slice(&720_u32.to_le_bytes());
        video_ts[8] = 0x02;
        video_ts[9..11].copy_from_slice(&40_u16.to_le_bytes());
        video_ts[11..15].copy_from_slice(&40_u32.to_le_bytes());
        video_ts[15..19].copy_from_slice(&1280_u32.to_le_bytes());
        video_ts[19..23].copy_from_slice(&720_u32.to_le_bytes());
        video_ts[27..31].copy_from_slice(b"WMV3");
        let mut stream_payload = vec![0_u8; 54];
        stream_payload[0..16].copy_from_slice(&[
            0xC0, 0xEF, 0x19, 0xBC, 0x4D, 0x5B, 0xCF, 0x11, 0xA8, 0xFD, 0x00, 0x80, 0x5F, 0x5C,
            0x44, 0x2B,
        ]);
        let ts_len = u32::try_from(video_ts.len()).expect("video type-specific length");
        stream_payload[40..44].copy_from_slice(&ts_len.to_le_bytes());
        stream_payload[48..50].copy_from_slice(&1_u16.to_le_bytes());
        stream_payload.extend_from_slice(&video_ts);
        let mut video_stream = Vec::new();
        video_stream.extend_from_slice(&[
            0x91, 0x07, 0xDC, 0xB7, 0xB7, 0xA9, 0xCF, 0x11, 0x8E, 0xE6, 0x00, 0xC0, 0x0C, 0x20,
            0x53, 0x65,
        ]);
        let stream_obj_len = u64::try_from(24 + stream_payload.len()).expect("stream object len");
        video_stream.extend_from_slice(&stream_obj_len.to_le_bytes());
        video_stream.extend_from_slice(&stream_payload);

        let header_size = 30 + file_props.len() + video_stream.len();
        let header_size_u64 = u64::try_from(header_size).expect("header size");
        let mut wmv = Vec::with_capacity(header_size);
        wmv.extend_from_slice(&[
            0x30, 0x26, 0xB2, 0x75, 0x8E, 0x66, 0xCF, 0x11, 0xA6, 0xD9, 0x00, 0xAA, 0x00, 0x62,
            0xCE, 0x6C,
        ]);
        wmv.extend_from_slice(&header_size_u64.to_le_bytes());
        wmv.extend_from_slice(&2_u32.to_le_bytes());
        wmv.push(0x01);
        wmv.push(0x02);
        wmv.extend_from_slice(&file_props);
        wmv.extend_from_slice(&video_stream);
        fs::write(&path, &wmv).expect("write minimal wmv");

        let preview = build_regular_file_preview(&path, "clip.wmv", "video/x-ms-wmv")
            .expect("build wmv preview");
        assert_eq!(preview.kind, PreviewKind::Video);
        assert_eq!(preview.width, Some(1280));
        assert_eq!(preview.height, Some(720));
        assert!(
            preview
                .metadata
                .iter()
                .any(|chip| chip.key == "dimensions" && chip.value == "1280 × 720"),
            "expected Dimensions chip in {:?}",
            preview.metadata
        );
        assert!(
            preview
                .metadata
                .iter()
                .any(|chip| chip.key == "duration" && chip.value == "1:30"),
            "expected Duration chip in {:?}",
            preview.metadata
        );

        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn build_regular_file_preview_extracts_avi_mpeg_and_realmedia_video_headers() {
        let dir = unique_preview_dir("legacy-videos");

        // 1. AVI (640x480, 25 fps, 100 frames -> 4s = 0:04).
        let mut avih = vec![0_u8; 40];
        avih[0..4].copy_from_slice(&40_000_u32.to_le_bytes()); // 25 fps
        avih[16..20].copy_from_slice(&100_u32.to_le_bytes());
        avih[32..36].copy_from_slice(&640_u32.to_le_bytes());
        avih[36..40].copy_from_slice(&480_u32.to_le_bytes());
        let mut strh = vec![0_u8; 28];
        strh[0..4].copy_from_slice(b"vids");
        strh[4..8].copy_from_slice(b"XVID");
        let mut strl_body = Vec::from(&b"strlstrh"[..]);
        strl_body.extend_from_slice(&28_u32.to_le_bytes());
        strl_body.extend_from_slice(&strh);
        let mut hdrl_body = Vec::from(&b"hdrlavih"[..]);
        hdrl_body.extend_from_slice(&40_u32.to_le_bytes());
        hdrl_body.extend_from_slice(&avih);
        hdrl_body.extend_from_slice(b"LIST");
        hdrl_body.extend_from_slice(&u32::try_from(strl_body.len()).expect("strl").to_le_bytes());
        hdrl_body.extend_from_slice(&strl_body);
        let mut avi = Vec::from(&b"RIFF\x00\x01\x00\x00AVI LIST"[..]);
        avi.extend_from_slice(&u32::try_from(hdrl_body.len()).expect("hdrl").to_le_bytes());
        avi.extend_from_slice(&hdrl_body);
        let avi_path = dir.join("clip.avi");
        fs::write(&avi_path, &avi).expect("write avi");
        let avi_preview = build_regular_file_preview(&avi_path, "clip.avi", "video/x-msvideo")
            .expect("build avi preview");
        assert_eq!(avi_preview.kind, PreviewKind::Video);
        assert_eq!(avi_preview.width, Some(640));
        assert_eq!(avi_preview.height, Some(480));
        assert!(avi_preview
            .metadata
            .iter()
            .any(|chip| chip.key == "duration" && chip.value == "0:04"));

        // 2. MPEG-1 elementary video (352x240, 29.97 fps).
        let mpeg = [
            0x00, 0x00, 0x01, 0xB3, 0x16, 0x00, 0xF0, 0x24, 0x00, 0x00, 0x00, 0x00,
        ];
        let mpg_path = dir.join("disc.mpg");
        fs::write(&mpg_path, mpeg).expect("write mpg");
        let mpg_preview = build_regular_file_preview(&mpg_path, "disc.mpg", "video/mpeg")
            .expect("build mpg preview");
        assert_eq!(mpg_preview.kind, PreviewKind::Video);
        assert_eq!(mpg_preview.width, Some(352));
        assert_eq!(mpg_preview.height, Some(240));

        // 3. RealMedia (.rm) with PROP (65_000 ms -> 1:05) + MDPR RV40 640x360.
        let mut rm = Vec::new();
        rm.extend_from_slice(&[
            b'.', b'R', b'M', b'F', 0, 0, 0, 18, 0, 0, 0, 0, 0, 0, 0, 0, 0, 3,
        ]);
        let mut prop = vec![0_u8; 40];
        prop[24..28].copy_from_slice(&65_000_u32.to_be_bytes());
        rm.extend_from_slice(b"PROP");
        rm.extend_from_slice(&50_u32.to_be_bytes());
        rm.extend_from_slice(&0_u16.to_be_bytes());
        rm.extend_from_slice(&prop);
        let mut vido = vec![0_u8; 26];
        vido[0..4].copy_from_slice(&26_u32.to_be_bytes());
        vido[4..8].copy_from_slice(b"VIDO");
        vido[8..12].copy_from_slice(b"RV40");
        vido[12..14].copy_from_slice(&640_u16.to_be_bytes());
        vido[14..16].copy_from_slice(&360_u16.to_be_bytes());
        let mut mdpr = vec![0_u8; 30];
        mdpr.push(0); // stream_name_size
        let mime_bytes = b"video/x-pn-realvideo";
        mdpr.push(u8::try_from(mime_bytes.len()).expect("mime len"));
        mdpr.extend_from_slice(mime_bytes);
        mdpr.extend_from_slice(&u32::try_from(vido.len()).expect("vido len").to_be_bytes());
        mdpr.extend_from_slice(&vido);
        rm.extend_from_slice(b"MDPR");
        rm.extend_from_slice(
            &u32::try_from(10 + mdpr.len())
                .expect("mdpr len")
                .to_be_bytes(),
        );
        rm.extend_from_slice(&0_u16.to_be_bytes());
        rm.extend_from_slice(&mdpr);
        let rm_path = dir.join("stream.rm");
        fs::write(&rm_path, &rm).expect("write rm");
        let rm_preview =
            build_regular_file_preview(&rm_path, "stream.rm", "application/vnd.rn-realmedia")
                .expect("build rm preview");
        assert_eq!(rm_preview.kind, PreviewKind::Video);
        assert!(rm_preview.thumbnail_supported);
        assert_eq!(rm_preview.width, Some(640));
        assert_eq!(rm_preview.height, Some(360));
        assert!(rm_preview
            .metadata
            .iter()
            .any(|chip| chip.key == "duration" && chip.value == "1:05"));

        // 4. Ogg Theora (.ogv) now automatically extracts video dimensions via unified media probe.
        let mut theora = vec![0_u8; 32];
        theora[0..7].copy_from_slice(b"\x80theora");
        theora[14..17].copy_from_slice(&[0x00, 0x05, 0x00]); // 1280
        theora[17..20].copy_from_slice(&[0x00, 0x02, 0xD0]); // 720
        theora[22..26].copy_from_slice(&30_u32.to_be_bytes());
        theora[26..30].copy_from_slice(&1_u32.to_be_bytes());
        let mut ogg = Vec::new();
        ogg.extend_from_slice(b"OggS");
        ogg.push(0); // version
        ogg.push(0x02); // BOS
        ogg.extend_from_slice(&[0_u8; 20]); // granule, serial, seq, crc
        ogg.push(1); // 1 segment
        ogg.push(u8::try_from(theora.len()).expect("theora len"));
        ogg.extend_from_slice(&theora);
        let ogv_path = dir.join("open.ogv");
        fs::write(&ogv_path, &ogg).expect("write ogv");
        let ogv_preview = build_regular_file_preview(&ogv_path, "open.ogv", "video/ogg")
            .expect("build ogv preview");
        assert_eq!(ogv_preview.kind, PreviewKind::Video);
        assert_eq!(ogv_preview.width, Some(1280));
        assert_eq!(ogv_preview.height, Some(720));

        let _ = fs::remove_dir_all(dir);
    }
}
