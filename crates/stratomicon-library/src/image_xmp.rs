// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure, `std`-only embedded XMP extraction and lossless container splicing across image formats
//! (`JPEG`, `PNG`, `WebP`, `GIF` read-only, `SVG`), plus Immich-compatible `.xmp` sidecar path
//! resolution.

use std::error::Error;
use std::fmt::{Display, Formatter, Result as FmtResult};

use crate::path::{
    extract_relative_file_name, extract_relative_parent_folder, join_relative_path,
    split_file_name_stem_extension,
};
use crate::thumbnail::crc32_ieee;
use crate::xmp::{XmpError, MAX_XMP_PACKET_BYTES};

/// Maximum full image container byte size accepted for in-memory lossless embedded XMP splicing
/// (`32 MiB`, matching `MAX_VAULT_BINARY_BYTES`).
pub const MAX_EMBEDDED_IMAGE_BYTES: usize = 32 * 1024 * 1024;

/// Maximum number of container chunks or segments inspected in a single scan.
pub const MAX_IMAGE_CONTAINER_SCAN_CHUNKS: usize = 4_096;

/// Maximum XMP payload size permitted inside a standard single-segment JPEG `APP1` marker
/// (`65_533 - 29` bytes excluding the 2-byte length and 29-byte Adobe XAP header).
pub const MAX_JPEG_APP1_XMP_BYTES: usize = 65_533 - JPEG_XMP_HEADER.len();

/// PNG `iTXt` chunk keyword identifying an embedded XMP packet (`XML:com.adobe.xmp`).
pub const PNG_XMP_ITXT_KEYWORD: &[u8] = b"XML:com.adobe.xmp";

/// Canonical lowercase dot-prefixed image extensions supported by Stratomicon's image tagging flow.
pub const TAGGABLE_IMAGE_EXTENSIONS: &[&str] = &[
    ".avif", ".bmp", ".gif", ".ico", ".jpeg", ".jpg", ".png", ".svg", ".webp",
];

/// GIF Application Extension 11-byte identifier + auth code for embedded XMP (`XMP DataXMP`).
const GIF_XMP_APP_ID: &[u8] = b"XMP DataXMP";

/// Extended XMP JPEG `APP1` namespace header (multi-segment XMP that cannot be safely truncated).
const JPEG_EXTENDED_XMP_HEADER: &[u8] = b"http://ns.adobe.com/xmp/extension/\0";

/// Standard JPEG `APP1` XMP namespace header (`29` bytes including NUL terminator).
const JPEG_XMP_HEADER: &[u8] = b"http://ns.adobe.com/xap/1.0/\0";

/// Canonical 8-byte PNG signature.
const PNG_SIGNATURE: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];

/// Embedded XMP payload extracted from an image container without decoding pixels.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum ExtractedImageXmp {
    /// Compressed PNG `iTXt` XMP zlib payload (`compression_flag == 1, method == 0`) awaiting
    /// bounded `flate2` inflation in `stratomicon-core`.
    CompressedPngZlib(Vec<u8>),
    /// Container carried no embedded XMP packet.
    None,
    /// Uncompressed UTF-8 XMP RDF/XML packet bytes ready for [`crate::xmp::extract_tags_from_xmp_bytes`].
    RawXml(Vec<u8>),
}

/// Supported image container classification for embedded XMP read/write capabilities.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ImageXmpContainer {
    /// GIF container (read-only embedded XMP extraction; writes use `.xmp` sidecar).
    Gif,
    /// JPEG container (lossless `APP1` XMP read and write).
    Jpeg,
    /// PNG container (lossless `iTXt` XMP read and write).
    Png,
    /// SVG XML container (lossless `<metadata>` XMP read and write).
    Svg,
    /// Container without safe lossless embedded XMP support (such as `.bmp`, `.ico`, `.avif`).
    Unsupported,
    /// WebP RIFF container (lossless `XMP ` chunk + `VP8X` read and write).
    Webp,
}

/// Structured error returned when inspecting or splicing embedded XMP inside an image container.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum ImageXmpError {
    /// Input or output container exceeded [`MAX_EMBEDDED_IMAGE_BYTES`].
    ContainerTooLarge,
    /// Container headers, markers, or chunk lengths were truncated or structurally invalid.
    CorruptContainer,
    /// Container exceeded [`MAX_IMAGE_CONTAINER_SCAN_CHUNKS`].
    TooManyChunks,
    /// Container format does not support safe lossless embedded XMP writing (caller falls back to sidecar).
    UnsupportedContainer,
    /// Embedded XMP packet was invalid or contained forbidden XML declarations.
    Xmp(XmpError),
    /// XMP packet exceeded container limits (such as JPEG's 64 KiB `APP1` segment or Extended XMP).
    XmpPacketTooLargeForContainer,
}

impl Display for ImageXmpError {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        match self {
            Self::ContainerTooLarge => write!(
                formatter,
                "Image container exceeds maximum size of {MAX_EMBEDDED_IMAGE_BYTES} bytes."
            ),
            Self::CorruptContainer => {
                formatter.write_str("Image container is truncated or structurally corrupt.")
            }
            Self::TooManyChunks => {
                formatter.write_str("Image container exceeds maximum scanned chunk count.")
            }
            Self::UnsupportedContainer => formatter.write_str(
                "Image format does not support lossless embedded XMP; use an XMP sidecar.",
            ),
            Self::Xmp(error) => write!(formatter, "{error}"),
            Self::XmpPacketTooLargeForContainer => {
                formatter.write_str("XMP packet exceeds container embedded metadata capacity.")
            }
        }
    }
}

impl Error for ImageXmpError {
    fn source(&self) -> Option<&(dyn Error + 'static)> {
        match self {
            Self::Xmp(error) => Some(error),
            _ => None,
        }
    }
}

impl From<XmpError> for ImageXmpError {
    fn from(value: XmpError) -> Self {
        Self::Xmp(value)
    }
}

/// Detects the embedded XMP container family from leading file bytes.
#[must_use]
pub fn detect_image_xmp_container(bytes: &[u8]) -> ImageXmpContainer {
    if bytes.len() >= 2 && bytes[0] == 0xFF && bytes[1] == 0xD8 {
        return ImageXmpContainer::Jpeg;
    }
    if bytes.len() >= 8 && bytes[..8] == PNG_SIGNATURE {
        return ImageXmpContainer::Png;
    }
    if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return ImageXmpContainer::Webp;
    }
    if bytes.len() >= 6 && (&bytes[..6] == b"GIF87a" || &bytes[..6] == b"GIF89a") {
        return ImageXmpContainer::Gif;
    }
    if looks_like_svg(bytes) {
        return ImageXmpContainer::Svg;
    }
    ImageXmpContainer::Unsupported
}

/// Extracts an embedded XMP packet from leading or full image bytes without decoding pixels.
///
/// Tolerates truncated trailing pixel payloads (such as when scanning a leading `64 KiB` header
/// buffer) while strictly enforcing chunk and XMP packet size caps.
///
/// # Errors
///
/// Returns [`ImageXmpError`] when XMP metadata violates safety bounds or XML security rules.
pub fn extract_embedded_xmp(bytes: &[u8]) -> Result<ExtractedImageXmp, ImageXmpError> {
    match detect_image_xmp_container(bytes) {
        ImageXmpContainer::Jpeg => extract_jpeg_xmp(bytes),
        ImageXmpContainer::Png => extract_png_xmp(bytes),
        ImageXmpContainer::Webp => extract_webp_xmp(bytes),
        ImageXmpContainer::Gif => extract_gif_xmp(bytes),
        ImageXmpContainer::Svg => extract_svg_xmp(bytes),
        ImageXmpContainer::Unsupported => Ok(ExtractedImageXmp::None),
    }
}

/// Returns the fallback Immich-style sidecar path replacing the image extension with `.xmp`
/// (`"assets/photo.jpg"` -> `Some("assets/photo.xmp")`), or `None` when no stem exists.
#[must_use]
pub fn fallback_xmp_sidecar_path(image_relative_path: &str) -> Option<String> {
    if !is_taggable_image_path(image_relative_path) {
        return None;
    }
    let file_name = extract_relative_file_name(image_relative_path);
    let (stem, extension) = split_file_name_stem_extension(file_name);
    if stem.is_empty() || extension.is_empty() {
        return None;
    }
    let parent = extract_relative_parent_folder(image_relative_path);
    let sidecar_name = format!("{stem}.xmp");
    Some(join_relative_path(parent, &sidecar_name))
}

/// Returns true when `relative_path` has a supported image extension (case-insensitive).
#[must_use]
pub fn is_taggable_image_path(relative_path: &str) -> bool {
    let file_name = extract_relative_file_name(relative_path);
    let (_, extension) = split_file_name_stem_extension(file_name);
    if extension.is_empty() || !extension.is_ascii() {
        return false;
    }
    TAGGABLE_IMAGE_EXTENSIONS
        .iter()
        .any(|known| known.eq_ignore_ascii_case(extension))
}

/// Returns true when `relative_path` ends with `.xmp` (case-insensitive).
#[must_use]
pub fn is_xmp_sidecar_path(relative_path: &str) -> bool {
    let file_name = extract_relative_file_name(relative_path);
    let (stem, extension) = split_file_name_stem_extension(file_name);
    !stem.is_empty() && extension.eq_ignore_ascii_case(".xmp")
}

/// Parses a single PNG `iTXt` chunk payload and extracts XMP bytes when its keyword equals
/// [`PNG_XMP_ITXT_KEYWORD`].
///
/// Exposed for streaming chunk seekers in `stratomicon-core` that skip `IDAT` payloads without
/// loading full PNG pixel streams into RAM.
///
/// # Errors
///
/// Returns [`ImageXmpError::Xmp`] when an uncompressed XMP payload exceeds [`MAX_XMP_PACKET_BYTES`].
pub fn parse_png_itxt_xmp_chunk(chunk_data: &[u8]) -> Result<ExtractedImageXmp, ImageXmpError> {
    let Some(keyword_nul) = chunk_data.iter().position(|&b| b == 0) else {
        return Ok(ExtractedImageXmp::None);
    };
    if &chunk_data[..keyword_nul] != PNG_XMP_ITXT_KEYWORD {
        return Ok(ExtractedImageXmp::None);
    }
    let Some(&compression_flag) = chunk_data.get(keyword_nul + 1) else {
        return Ok(ExtractedImageXmp::None);
    };
    let Some(&compression_method) = chunk_data.get(keyword_nul + 2) else {
        return Ok(ExtractedImageXmp::None);
    };
    let mut cursor = keyword_nul + 3;
    // Skip language_tag + NUL.
    let Some(lang_nul) = chunk_data
        .get(cursor..)
        .and_then(|s| s.iter().position(|&b| b == 0))
    else {
        return Ok(ExtractedImageXmp::None);
    };
    cursor += lang_nul + 1;
    // Skip translated_keyword + NUL.
    let Some(trans_nul) = chunk_data
        .get(cursor..)
        .and_then(|s| s.iter().position(|&b| b == 0))
    else {
        return Ok(ExtractedImageXmp::None);
    };
    cursor += trans_nul + 1;

    let payload = chunk_data.get(cursor..).unwrap_or_default();
    match (compression_flag, compression_method) {
        (0, 0) => {
            if payload.len() > MAX_XMP_PACKET_BYTES {
                return Err(ImageXmpError::Xmp(XmpError::PacketTooLarge));
            }
            Ok(ExtractedImageXmp::RawXml(payload.to_vec()))
        }
        (1, 0) => {
            if payload.len() > MAX_XMP_PACKET_BYTES {
                return Err(ImageXmpError::Xmp(XmpError::PacketTooLarge));
            }
            Ok(ExtractedImageXmp::CompressedPngZlib(payload.to_vec()))
        }
        _ => Ok(ExtractedImageXmp::None),
    }
}

/// Returns the preferred Immich-style companion sidecar path (`"assets/photo.jpg"` ->
/// `"assets/photo.jpg.xmp"`).
#[must_use]
pub fn preferred_xmp_sidecar_path(image_relative_path: &str) -> String {
    let mut sidecar = String::with_capacity(image_relative_path.len().saturating_add(4));
    sidecar.push_str(image_relative_path);
    sidecar.push_str(".xmp");
    sidecar
}

/// Resolves the vault-relative taggable image paired with `xmp_relative_path` using `path_exists`.
///
/// Checks preferred `<image>.<ext>.xmp` first, then unambiguous fallback `<stem>.xmp` (returning
/// `None` when multiple taggable images share the same stem to prevent ambiguity).
#[must_use]
pub fn resolve_paired_image_for_xmp<F>(
    xmp_relative_path: &str,
    mut path_exists: F,
) -> Option<String>
where
    F: FnMut(&str) -> bool,
{
    if !is_xmp_sidecar_path(xmp_relative_path) {
        return None;
    }
    let without_xmp_len = xmp_relative_path.len().saturating_sub(4);
    let without_xmp = xmp_relative_path.get(..without_xmp_len)?;
    if is_taggable_image_path(without_xmp) && path_exists(without_xmp) {
        return Some(without_xmp.to_owned());
    }

    let mut matched: Option<String> = None;
    let mut candidate = String::with_capacity(without_xmp.len().saturating_add(6));
    for ext in TAGGABLE_IMAGE_EXTENSIONS {
        candidate.clear();
        candidate.push_str(without_xmp);
        candidate.push_str(ext);
        if path_exists(&candidate) {
            if matched.is_some() {
                return None;
            }
            matched = Some(candidate.clone());
        }
    }
    matched
}

/// Losslessly splices (inserts, replaces, or removes when `None`) an embedded XMP packet inside
/// `JPEG`, `PNG`, `WebP`, or `SVG` image bytes without re-encoding pixels.
///
/// Returns [`ImageXmpError::UnsupportedContainer`] for formats without safe lossless embedded XMP
/// support (`.bmp`, `.ico`, `.avif`, `.gif`) so callers can cleanly fall back to `.xmp` sidecars.
///
/// # Errors
///
/// Returns [`ImageXmpError`] when `bytes` is oversized/corrupt, the format is unsupported, or
/// `xmp_packet` violates container size or XML security rules.
pub fn splice_embedded_xmp(
    bytes: &[u8],
    xmp_packet: Option<&[u8]>,
) -> Result<Vec<u8>, ImageXmpError> {
    if bytes.len() > MAX_EMBEDDED_IMAGE_BYTES {
        return Err(ImageXmpError::ContainerTooLarge);
    }
    if let Some(packet) = xmp_packet {
        if packet.len() > MAX_XMP_PACKET_BYTES {
            return Err(ImageXmpError::Xmp(XmpError::PacketTooLarge));
        }
    }
    let output = match detect_image_xmp_container(bytes) {
        ImageXmpContainer::Jpeg => splice_jpeg_xmp(bytes, xmp_packet)?,
        ImageXmpContainer::Png => splice_png_xmp(bytes, xmp_packet)?,
        ImageXmpContainer::Webp => splice_webp_xmp(bytes, xmp_packet)?,
        ImageXmpContainer::Svg => splice_svg_xmp(bytes, xmp_packet)?,
        ImageXmpContainer::Gif | ImageXmpContainer::Unsupported => {
            return Err(ImageXmpError::UnsupportedContainer);
        }
    };
    if output.len() > MAX_EMBEDDED_IMAGE_BYTES {
        return Err(ImageXmpError::ContainerTooLarge);
    }
    Ok(output)
}

/// Extracts an embedded XMP packet from a JPEG `APP1` segment.
fn extract_jpeg_xmp(bytes: &[u8]) -> Result<ExtractedImageXmp, ImageXmpError> {
    let mut cursor: usize = 2;
    let mut segments: usize = 0;

    while cursor.saturating_add(1) < bytes.len() {
        segments = segments.saturating_add(1);
        if segments > MAX_IMAGE_CONTAINER_SCAN_CHUNKS {
            return Err(ImageXmpError::TooManyChunks);
        }
        while cursor < bytes.len() && bytes[cursor] != 0xFF {
            cursor += 1;
        }
        while cursor < bytes.len() && bytes[cursor] == 0xFF {
            cursor += 1;
        }
        let Some(&marker) = bytes.get(cursor) else {
            break;
        };
        cursor += 1;
        if marker == 0xD9 || marker == 0xDA {
            break;
        }
        if matches!(marker, 0x01 | 0xD0..=0xD8) {
            continue;
        }
        let Some(len_bytes) = bytes.get(cursor..cursor.saturating_add(2)) else {
            break;
        };
        let segment_len = usize::from(u16::from_be_bytes([len_bytes[0], len_bytes[1]]));
        if segment_len < 2 {
            return Ok(ExtractedImageXmp::None);
        }
        let Some(segment_end) = cursor.checked_add(segment_len) else {
            break;
        };
        if segment_end > bytes.len() {
            break;
        }
        if marker == 0xE1 {
            let payload = &bytes[cursor + 2..segment_end];
            if let Some(xmp_payload) = payload.strip_prefix(JPEG_XMP_HEADER) {
                if xmp_payload.len() > MAX_XMP_PACKET_BYTES {
                    return Err(ImageXmpError::Xmp(XmpError::PacketTooLarge));
                }
                return Ok(ExtractedImageXmp::RawXml(xmp_payload.to_vec()));
            }
        }
        cursor = segment_end;
    }

    Ok(ExtractedImageXmp::None)
}

/// Losslessly splices an `APP1` XMP segment into a JPEG byte stream without touching scan data.
fn splice_jpeg_xmp(bytes: &[u8], xmp_packet: Option<&[u8]>) -> Result<Vec<u8>, ImageXmpError> {
    if bytes.len() < 4 || bytes[0] != 0xFF || bytes[1] != 0xD8 {
        return Err(ImageXmpError::CorruptContainer);
    }
    if let Some(packet) = xmp_packet {
        if packet.len() > MAX_JPEG_APP1_XMP_BYTES {
            return Err(ImageXmpError::XmpPacketTooLargeForContainer);
        }
    }

    let mut leading_segments: Vec<&[u8]> = Vec::new();
    let mut after_app_segments: Vec<&[u8]> = Vec::new();
    let mut seen_non_app0_app1 = false;
    let mut cursor: usize = 2;
    let mut segments: usize = 0;
    let mut tail_start: Option<usize> = None;

    while cursor < bytes.len() {
        segments = segments.saturating_add(1);
        if segments > MAX_IMAGE_CONTAINER_SCAN_CHUNKS {
            return Err(ImageXmpError::TooManyChunks);
        }
        let seg_start = cursor;
        if bytes[cursor] != 0xFF {
            return Err(ImageXmpError::CorruptContainer);
        }
        while cursor < bytes.len() && bytes[cursor] == 0xFF {
            cursor += 1;
        }
        let Some(&marker) = bytes.get(cursor) else {
            return Err(ImageXmpError::CorruptContainer);
        };
        cursor += 1;

        if marker == 0xDA || marker == 0xD9 {
            tail_start = Some(seg_start);
            break;
        }
        if matches!(marker, 0x01 | 0xD0..=0xD8) {
            let slice = &bytes[seg_start..cursor];
            if seen_non_app0_app1 {
                after_app_segments.push(slice);
            } else {
                leading_segments.push(slice);
            }
            continue;
        }

        let Some(len_bytes) = bytes.get(cursor..cursor.saturating_add(2)) else {
            return Err(ImageXmpError::CorruptContainer);
        };
        let segment_len = usize::from(u16::from_be_bytes([len_bytes[0], len_bytes[1]]));
        if segment_len < 2 {
            return Err(ImageXmpError::CorruptContainer);
        }
        let Some(segment_end) = cursor.checked_add(segment_len) else {
            return Err(ImageXmpError::CorruptContainer);
        };
        if segment_end > bytes.len() {
            return Err(ImageXmpError::CorruptContainer);
        }

        let payload = &bytes[cursor + 2..segment_end];
        if marker == 0xE1 {
            if payload.starts_with(JPEG_EXTENDED_XMP_HEADER) {
                return Err(ImageXmpError::XmpPacketTooLargeForContainer);
            }
            if payload.starts_with(JPEG_XMP_HEADER) {
                cursor = segment_end;
                continue;
            }
        }

        let full_segment = &bytes[seg_start..segment_end];
        if !seen_non_app0_app1 && (marker == 0xE0 || marker == 0xE1) {
            leading_segments.push(full_segment);
        } else {
            seen_non_app0_app1 = true;
            after_app_segments.push(full_segment);
        }
        cursor = segment_end;
    }

    let extra_len = xmp_packet.map_or(0, |pkt| 4 + JPEG_XMP_HEADER.len() + pkt.len());
    let mut output = Vec::with_capacity(bytes.len().saturating_add(extra_len));
    output.extend_from_slice(&[0xFF, 0xD8]);
    for seg in leading_segments {
        output.extend_from_slice(seg);
    }
    if let Some(packet) = xmp_packet {
        let total_len = 2_usize
            .checked_add(JPEG_XMP_HEADER.len())
            .and_then(|v| v.checked_add(packet.len()))
            .ok_or(ImageXmpError::XmpPacketTooLargeForContainer)?;
        let len_u16 =
            u16::try_from(total_len).map_err(|_| ImageXmpError::XmpPacketTooLargeForContainer)?;
        output.extend_from_slice(&[0xFF, 0xE1]);
        output.extend_from_slice(&len_u16.to_be_bytes());
        output.extend_from_slice(JPEG_XMP_HEADER);
        output.extend_from_slice(packet);
    }
    for seg in after_app_segments {
        output.extend_from_slice(seg);
    }
    if let Some(pos) = tail_start {
        output.extend_from_slice(&bytes[pos..]);
    }
    Ok(output)
}

/// Extracts an embedded XMP `iTXt` chunk from PNG bytes (tolerant of truncated trailing pixel buffers).
fn extract_png_xmp(bytes: &[u8]) -> Result<ExtractedImageXmp, ImageXmpError> {
    let mut offset: usize = 8;
    let mut chunks: usize = 0;

    while offset.saturating_add(8) <= bytes.len() {
        chunks = chunks.saturating_add(1);
        if chunks > MAX_IMAGE_CONTAINER_SCAN_CHUNKS {
            return Err(ImageXmpError::TooManyChunks);
        }
        let chunk_len = u32::from_be_bytes([
            bytes[offset],
            bytes[offset + 1],
            bytes[offset + 2],
            bytes[offset + 3],
        ]) as usize;
        let chunk_type = &bytes[offset + 4..offset + 8];
        let Some(data_start) = offset.checked_add(8) else {
            break;
        };
        let Some(data_end) = data_start.checked_add(chunk_len) else {
            break;
        };
        let Some(next_offset) = data_end.checked_add(4) else {
            break;
        };
        if next_offset > bytes.len() {
            break;
        }
        if chunk_type == b"iTXt" {
            let parsed = parse_png_itxt_xmp_chunk(&bytes[data_start..data_end])?;
            if parsed != ExtractedImageXmp::None {
                return Ok(parsed);
            }
        }
        if chunk_type == b"IEND" {
            break;
        }
        offset = next_offset;
    }

    Ok(ExtractedImageXmp::None)
}

/// Losslessly splices an uncompressed PNG `iTXt` XMP chunk directly after `IHDR`.
fn splice_png_xmp(bytes: &[u8], xmp_packet: Option<&[u8]>) -> Result<Vec<u8>, ImageXmpError> {
    if bytes.len() < 33 || bytes[..8] != PNG_SIGNATURE {
        return Err(ImageXmpError::CorruptContainer);
    }

    let mut output = Vec::with_capacity(
        bytes
            .len()
            .saturating_add(xmp_packet.map_or(0, |pkt| pkt.len() + 40)),
    );
    output.extend_from_slice(&PNG_SIGNATURE);

    let mut offset: usize = 8;
    let mut chunks: usize = 0;
    let mut saw_ihdr = false;
    let mut saw_iend = false;

    while offset < bytes.len() {
        chunks = chunks.saturating_add(1);
        if chunks > MAX_IMAGE_CONTAINER_SCAN_CHUNKS {
            return Err(ImageXmpError::TooManyChunks);
        }
        let Some(header) = bytes.get(offset..offset.saturating_add(8)) else {
            return Err(ImageXmpError::CorruptContainer);
        };
        let chunk_len = u32::from_be_bytes([header[0], header[1], header[2], header[3]]) as usize;
        let chunk_type = [header[4], header[5], header[6], header[7]];
        let data_start = offset
            .checked_add(8)
            .ok_or(ImageXmpError::CorruptContainer)?;
        let data_end = data_start
            .checked_add(chunk_len)
            .ok_or(ImageXmpError::CorruptContainer)?;
        let next_offset = data_end
            .checked_add(4)
            .ok_or(ImageXmpError::CorruptContainer)?;
        if next_offset > bytes.len() {
            return Err(ImageXmpError::CorruptContainer);
        }

        if chunks == 1 {
            if &chunk_type != b"IHDR" || chunk_len != 13 {
                return Err(ImageXmpError::CorruptContainer);
            }
            saw_ihdr = true;
            output.extend_from_slice(&bytes[offset..next_offset]);
            if let Some(packet) = xmp_packet {
                append_png_xmp_itxt_chunk(&mut output, packet)?;
            }
            offset = next_offset;
            continue;
        }

        let is_existing_xmp_itxt = &chunk_type == b"iTXt"
            && bytes[data_start..data_end]
                .strip_prefix(PNG_XMP_ITXT_KEYWORD)
                .is_some_and(|rest| rest.first() == Some(&0));
        if !is_existing_xmp_itxt {
            output.extend_from_slice(&bytes[offset..next_offset]);
        }

        if &chunk_type == b"IEND" {
            saw_iend = true;
            offset = next_offset;
            break;
        }
        offset = next_offset;
    }

    if !saw_ihdr || !saw_iend || offset != bytes.len() {
        return Err(ImageXmpError::CorruptContainer);
    }
    Ok(output)
}

/// Appends a valid uncompressed PNG `iTXt` chunk with IEEE CRC32 for `xmp_packet`.
fn append_png_xmp_itxt_chunk(output: &mut Vec<u8>, xmp_packet: &[u8]) -> Result<(), ImageXmpError> {
    let mut data = Vec::with_capacity(PNG_XMP_ITXT_KEYWORD.len() + 5 + xmp_packet.len());
    data.extend_from_slice(PNG_XMP_ITXT_KEYWORD);
    // NUL + compression_flag(0) + compression_method(0) + empty lang NUL + empty translated NUL.
    data.extend_from_slice(&[0, 0, 0, 0, 0]);
    data.extend_from_slice(xmp_packet);

    let len_u32 =
        u32::try_from(data.len()).map_err(|_| ImageXmpError::XmpPacketTooLargeForContainer)?;
    output.extend_from_slice(&len_u32.to_be_bytes());
    let crc_start = output.len();
    output.extend_from_slice(b"iTXt");
    output.extend_from_slice(&data);
    let crc = crc32_ieee(&output[crc_start..]);
    output.extend_from_slice(&crc.to_be_bytes());
    Ok(())
}

/// Extracts an embedded `XMP ` chunk from WebP RIFF bytes.
fn extract_webp_xmp(bytes: &[u8]) -> Result<ExtractedImageXmp, ImageXmpError> {
    let mut offset: usize = 12;
    let mut chunks: usize = 0;

    while offset.saturating_add(8) <= bytes.len() {
        chunks = chunks.saturating_add(1);
        if chunks > MAX_IMAGE_CONTAINER_SCAN_CHUNKS {
            return Err(ImageXmpError::TooManyChunks);
        }
        let fourcc = &bytes[offset..offset + 4];
        let chunk_len = u32::from_le_bytes([
            bytes[offset + 4],
            bytes[offset + 5],
            bytes[offset + 6],
            bytes[offset + 7],
        ]) as usize;
        let Some(data_start) = offset.checked_add(8) else {
            break;
        };
        let Some(data_end) = data_start.checked_add(chunk_len) else {
            break;
        };
        let padded_end = data_end.saturating_add(chunk_len & 1);
        if data_end > bytes.len() {
            break;
        }
        if fourcc == b"XMP " {
            if chunk_len > MAX_XMP_PACKET_BYTES {
                return Err(ImageXmpError::Xmp(XmpError::PacketTooLarge));
            }
            return Ok(ExtractedImageXmp::RawXml(
                bytes[data_start..data_end].to_vec(),
            ));
        }
        offset = padded_end;
    }

    Ok(ExtractedImageXmp::None)
}

/// Losslessly splices an `XMP ` RIFF chunk into a WebP container, upgrading simple `VP8 `/`VP8L`
/// streams to `VP8X` with accurate dimensions and alpha flag when adding XMP.
fn splice_webp_xmp(bytes: &[u8], xmp_packet: Option<&[u8]>) -> Result<Vec<u8>, ImageXmpError> {
    if bytes.len() < 20 || &bytes[..4] != b"RIFF" || &bytes[8..12] != b"WEBP" {
        return Err(ImageXmpError::CorruptContainer);
    }
    let riff_declared = u32::from_le_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]) as usize;
    let riff_end = 8_usize
        .checked_add(riff_declared)
        .ok_or(ImageXmpError::CorruptContainer)?;
    if riff_end > bytes.len() || riff_end < 12 {
        return Err(ImageXmpError::CorruptContainer);
    }

    let mut kept_chunks: Vec<([u8; 4], Vec<u8>)> = Vec::new();
    let mut offset: usize = 12;
    let mut count: usize = 0;

    while offset < riff_end {
        count = count.saturating_add(1);
        if count > MAX_IMAGE_CONTAINER_SCAN_CHUNKS {
            return Err(ImageXmpError::TooManyChunks);
        }
        let Some(header) = bytes.get(offset..offset.saturating_add(8)) else {
            return Err(ImageXmpError::CorruptContainer);
        };
        let fourcc = [header[0], header[1], header[2], header[3]];
        let chunk_len = u32::from_le_bytes([header[4], header[5], header[6], header[7]]) as usize;
        let data_start = offset
            .checked_add(8)
            .ok_or(ImageXmpError::CorruptContainer)?;
        let data_end = data_start
            .checked_add(chunk_len)
            .ok_or(ImageXmpError::CorruptContainer)?;
        if data_end > riff_end {
            return Err(ImageXmpError::CorruptContainer);
        }
        let padded_end = data_end.saturating_add(chunk_len & 1).min(riff_end);

        if &fourcc != b"XMP " {
            kept_chunks.push((fourcc, bytes[data_start..data_end].to_vec()));
        }
        offset = padded_end;
    }

    if kept_chunks.is_empty() {
        return Err(ImageXmpError::CorruptContainer);
    }

    if let Some(packet) = xmp_packet {
        if &kept_chunks[0].0 == b"VP8X" {
            if kept_chunks[0].1.len() != 10 {
                return Err(ImageXmpError::CorruptContainer);
            }
            kept_chunks[0].1[0] |= 0x04;
        } else {
            let (width, height, has_alpha) =
                parse_simple_webp_canvas(kept_chunks[0].0, &kept_chunks[0].1)?;
            let vp8x = build_vp8x_payload(width, height, has_alpha, true)?;
            kept_chunks.insert(0, (*b"VP8X", vp8x));
        }
        kept_chunks.push((*b"XMP ", packet.to_vec()));
    } else if &kept_chunks[0].0 == b"VP8X" && kept_chunks[0].1.len() == 10 {
        kept_chunks[0].1[0] &= !0x04;
    }

    let mut output = Vec::with_capacity(
        bytes
            .len()
            .saturating_add(xmp_packet.map_or(0, |p| p.len() + 32)),
    );
    output.extend_from_slice(b"RIFF\0\0\0\0WEBP");
    for (fourcc, data) in kept_chunks {
        let len_u32 = u32::try_from(data.len()).map_err(|_| ImageXmpError::ContainerTooLarge)?;
        output.extend_from_slice(&fourcc);
        output.extend_from_slice(&len_u32.to_le_bytes());
        output.extend_from_slice(&data);
        if (data.len() & 1) == 1 {
            output.push(0);
        }
    }

    let new_riff_size = u32::try_from(output.len().saturating_sub(8))
        .map_err(|_| ImageXmpError::ContainerTooLarge)?;
    output[4..8].copy_from_slice(&new_riff_size.to_le_bytes());
    Ok(output)
}

/// Parses canvas dimensions and alpha presence from a simple `VP8 ` or `VP8L` WebP chunk.
fn parse_simple_webp_canvas(
    fourcc: [u8; 4],
    data: &[u8],
) -> Result<(u32, u32, bool), ImageXmpError> {
    if &fourcc == b"VP8L" {
        if data.len() < 5 || data[0] != 0x2F {
            return Err(ImageXmpError::CorruptContainer);
        }
        let packed = u32::from_le_bytes([data[1], data[2], data[3], data[4]]);
        let width = (packed & 0x3FFF).saturating_add(1);
        let height = ((packed >> 14) & 0x3FFF).saturating_add(1);
        let has_alpha = (packed & (1_u32 << 28)) != 0;
        return Ok((width, height, has_alpha));
    }
    if &fourcc == b"VP8 " {
        if data.len() < 10 || data[3] != 0x9D || data[4] != 0x01 || data[5] != 0x2A {
            return Err(ImageXmpError::CorruptContainer);
        }
        let width = u32::from(u16::from_le_bytes([data[6], data[7]]) & 0x3FFF);
        let height = u32::from(u16::from_le_bytes([data[8], data[9]]) & 0x3FFF);
        if width == 0 || height == 0 {
            return Err(ImageXmpError::CorruptContainer);
        }
        return Ok((width, height, false));
    }
    Err(ImageXmpError::CorruptContainer)
}

/// Builds a 10-byte WebP `VP8X` extended header chunk payload.
fn build_vp8x_payload(
    width: u32,
    height: u32,
    has_alpha: bool,
    has_xmp: bool,
) -> Result<Vec<u8>, ImageXmpError> {
    if width == 0 || height == 0 || width > 0x0100_0000 || height > 0x0100_0000 {
        return Err(ImageXmpError::CorruptContainer);
    }
    let flags = (u8::from(has_alpha) << 4) | (u8::from(has_xmp) << 2);
    let w = (width - 1).to_le_bytes();
    let h = (height - 1).to_le_bytes();
    Ok(vec![flags, 0, 0, 0, w[0], w[1], w[2], h[0], h[1], h[2]])
}

/// Extracts an embedded XMP Application Extension from GIF bytes (read-only).
fn extract_gif_xmp(bytes: &[u8]) -> Result<ExtractedImageXmp, ImageXmpError> {
    if bytes.len() < 13 {
        return Ok(ExtractedImageXmp::None);
    }
    let packed = bytes[10];
    let mut cursor: usize = 13;
    if (packed & 0x80) != 0 {
        let entries = 1_usize << (usize::from(packed & 0x07) + 1);
        let Some(next) = entries.checked_mul(3).and_then(|n| cursor.checked_add(n)) else {
            return Ok(ExtractedImageXmp::None);
        };
        cursor = next;
    }

    let mut blocks: usize = 0;
    while cursor < bytes.len() {
        blocks = blocks.saturating_add(1);
        if blocks > MAX_IMAGE_CONTAINER_SCAN_CHUNKS {
            return Err(ImageXmpError::TooManyChunks);
        }
        match bytes[cursor] {
            0x21 => {
                if bytes.get(cursor + 1) == Some(&0xFF)
                    && bytes.get(cursor + 2) == Some(&0x0B)
                    && bytes.get(cursor + 3..cursor + 14) == Some(GIF_XMP_APP_ID)
                {
                    let data_start = cursor + 14;
                    let max_end = bytes
                        .len()
                        .min(data_start.saturating_add(MAX_XMP_PACKET_BYTES + 260));
                    let window = &bytes[data_start..max_end];
                    if let Some(end_offset) = find_gif_xmp_packet_end(window) {
                        let xmp_slice = &window[..end_offset];
                        if xmp_slice.len() > MAX_XMP_PACKET_BYTES {
                            return Err(ImageXmpError::Xmp(XmpError::PacketTooLarge));
                        }
                        return Ok(ExtractedImageXmp::RawXml(xmp_slice.to_vec()));
                    }
                    return Ok(ExtractedImageXmp::None);
                }
                let Some(next) = skip_gif_sub_blocks(bytes, cursor + 2) else {
                    break;
                };
                cursor = next;
            }
            0x2C => {
                let Some(desc_end) = cursor.checked_add(10) else {
                    break;
                };
                if desc_end > bytes.len() {
                    break;
                }
                let local_packed = bytes[cursor + 9];
                cursor = desc_end;
                if (local_packed & 0x80) != 0 {
                    let entries = 1_usize << (usize::from(local_packed & 0x07) + 1);
                    let Some(next) = entries.checked_mul(3).and_then(|n| cursor.checked_add(n))
                    else {
                        break;
                    };
                    cursor = next;
                }
                let Some(next) = skip_gif_sub_blocks(bytes, cursor + 1) else {
                    break;
                };
                cursor = next;
            }
            _ => break,
        }
    }

    Ok(ExtractedImageXmp::None)
}

/// Finds the end byte of a UTF-8 XMP packet inside a GIF XMP Application Extension before its
/// 258-byte magic trailer (`0x01, 0xFF, 0xFE, ..., 0x00, 0x00`).
fn find_gif_xmp_packet_end(window: &[u8]) -> Option<usize> {
    if let Some(pos) = find_subslice(window, b"</x:xmpmeta>") {
        return Some(pos + b"</x:xmpmeta>".len());
    }
    if let Some(pos) = find_subslice(window, b"</rdf:RDF>") {
        return Some(pos + b"</rdf:RDF>".len());
    }
    None
}

/// Skips a GIF sub-block chain terminated by a zero-length block.
fn skip_gif_sub_blocks(bytes: &[u8], mut cursor: usize) -> Option<usize> {
    while cursor < bytes.len() {
        let len = usize::from(bytes[cursor]);
        cursor = cursor.checked_add(1)?;
        if len == 0 {
            return Some(cursor);
        }
        cursor = cursor.checked_add(len)?;
    }
    None
}

/// Returns true when leading bytes represent a UTF-8 SVG document (including DOCTYPE-prefixed SVG).
fn looks_like_svg(bytes: &[u8]) -> bool {
    let prefix_len = bytes.len().min(4096);
    let Ok(prefix) = std::str::from_utf8(&bytes[..prefix_len]) else {
        return false;
    };
    let trimmed = prefix
        .strip_prefix('\u{FEFF}')
        .unwrap_or(prefix)
        .trim_start();
    if trimmed.starts_with("<svg") {
        return true;
    }
    let starts_with_xml_preamble = trimmed.starts_with("<?xml")
        || trimmed.starts_with("<!--")
        || trimmed
            .get(..9)
            .is_some_and(|head| head.eq_ignore_ascii_case("<!doctype"));
    starts_with_xml_preamble && trimmed.contains("<svg")
}

/// Extracts an embedded XMP packet from an SVG `<metadata>` or `<x:xmpmeta>` block.
fn extract_svg_xmp(bytes: &[u8]) -> Result<ExtractedImageXmp, ImageXmpError> {
    if bytes.len() > MAX_EMBEDDED_IMAGE_BYTES {
        return Err(ImageXmpError::ContainerTooLarge);
    }
    let Ok(text) = std::str::from_utf8(bytes) else {
        return Ok(ExtractedImageXmp::None);
    };
    if contains_forbidden_doctype(bytes) {
        return Err(ImageXmpError::Xmp(XmpError::ForbiddenXmlConstruct));
    }
    if let Some((start, end)) = find_svg_xmp_range(text) {
        let slice = &text.as_bytes()[start..end];
        if slice.len() > MAX_XMP_PACKET_BYTES {
            return Err(ImageXmpError::Xmp(XmpError::PacketTooLarge));
        }
        return Ok(ExtractedImageXmp::RawXml(slice.to_vec()));
    }
    Ok(ExtractedImageXmp::None)
}

/// Losslessly splices an XMP `<metadata>` block right after the opening `<svg ...>` tag.
fn splice_svg_xmp(bytes: &[u8], xmp_packet: Option<&[u8]>) -> Result<Vec<u8>, ImageXmpError> {
    if contains_forbidden_doctype(bytes) {
        return Err(ImageXmpError::Xmp(XmpError::ForbiddenXmlConstruct));
    }
    let text = std::str::from_utf8(bytes).map_err(|_| ImageXmpError::CorruptContainer)?;
    let mut cleaned = strip_svg_xmp_block(text);

    let Some(svg_start) = cleaned.find("<svg") else {
        return Err(ImageXmpError::CorruptContainer);
    };
    let Some(svg_rest) = cleaned.get(svg_start..) else {
        return Err(ImageXmpError::CorruptContainer);
    };
    let Some(gt_rel) = find_xml_tag_gt(svg_rest) else {
        return Err(ImageXmpError::CorruptContainer);
    };

    let Some(packet_bytes) = xmp_packet else {
        return Ok(cleaned.into_bytes());
    };
    if contains_forbidden_doctype(packet_bytes) {
        return Err(ImageXmpError::Xmp(XmpError::ForbiddenXmlConstruct));
    }
    let packet_str = std::str::from_utf8(packet_bytes).map_err(|_| XmpError::InvalidUtf8)?;
    let inner_xmp = strip_xpacket_pis(packet_str).trim();
    if inner_xmp.is_empty() {
        return Ok(cleaned.into_bytes());
    }

    let tag_text = &svg_rest[..=gt_rel];
    let is_self_closing = tag_text.ends_with("/>");
    let insert_xml = format!("\n  <metadata>\n{inner_xmp}\n  </metadata>\n");

    if is_self_closing {
        let close_pos = svg_start + gt_rel - 1;
        cleaned.replace_range(
            close_pos..=(svg_start + gt_rel),
            &format!(">{insert_xml}</svg>"),
        );
    } else {
        let insert_pos = svg_start + gt_rel + 1;
        cleaned.insert_str(insert_pos, &insert_xml);
    }

    Ok(cleaned.into_bytes())
}

/// Removes an existing XMP block (and an enclosing empty `<metadata>` element) from an SVG string.
fn strip_svg_xmp_block(text: &str) -> String {
    let Some((xmp_start, xmp_end)) = find_svg_xmp_range(text) else {
        return text.to_owned();
    };
    let before = &text[..xmp_start];
    let after = &text[xmp_end..];

    if let (Some(meta_open), Some(meta_close)) =
        (before.rfind("<metadata"), after.find("</metadata>"))
    {
        let between_open_and_xmp = &before[meta_open..];
        let between_xmp_and_close = &after[..meta_close];
        if let Some(meta_gt) = find_xml_tag_gt(between_open_and_xmp) {
            if between_open_and_xmp[meta_gt + 1..].trim().is_empty()
                && between_xmp_and_close.trim().is_empty()
            {
                let mut result = String::with_capacity(text.len());
                result.push_str(before[..meta_open].trim_end_matches([' ', '\t']));
                let rest = &after[meta_close + "</metadata>".len()..];
                let rest = rest
                    .strip_prefix("\r\n")
                    .or_else(|| rest.strip_prefix('\n'))
                    .unwrap_or(rest);
                result.push_str(rest);
                return result;
            }
        }
    }

    let mut result = String::with_capacity(text.len());
    result.push_str(before);
    result.push_str(after);
    result
}

/// Locates `<x:xmpmeta ...>...</x:xmpmeta>` or `<rdf:RDF ...>...</rdf:RDF>` inside an SVG string.
fn find_svg_xmp_range(text: &str) -> Option<(usize, usize)> {
    if let Some(start) = text.find("<x:xmpmeta") {
        if let Some(end_rel) = text[start..].find("</x:xmpmeta>") {
            return Some((start, start + end_rel + "</x:xmpmeta>".len()));
        }
    }
    if let Some(meta_start) = text.find("<metadata") {
        if let Some(meta_end_rel) = text[meta_start..].find("</metadata>") {
            let meta_slice = &text[meta_start..meta_start + meta_end_rel];
            if let Some(rdf_rel) = meta_slice.find("<rdf:RDF") {
                if let Some(rdf_end_rel) = meta_slice[rdf_rel..].find("</rdf:RDF>") {
                    let abs_start = meta_start + rdf_rel;
                    let abs_end = abs_start + rdf_end_rel + "</rdf:RDF>".len();
                    return Some((abs_start, abs_end));
                }
            }
        }
    }
    None
}

/// Strips leading/trailing `<?xpacket ...?>` processing instructions for SVG `<metadata>` embedding.
fn strip_xpacket_pis(packet: &str) -> &str {
    let mut slice = packet.strip_prefix('\u{FEFF}').unwrap_or(packet).trim();
    if slice.starts_with("<?xpacket") {
        if let Some(end) = slice.find("?>") {
            slice = slice[end + 2..].trim();
        }
    }
    if let Some(trailer_pos) = slice.rfind("<?xpacket") {
        if slice[trailer_pos..].ends_with("?>") {
            slice = slice[..trailer_pos].trim();
        }
    }
    slice
}

/// Finds closing `>` of a single XML tag respecting quoted attributes.
fn find_xml_tag_gt(slice: &str) -> Option<usize> {
    let mut quote: Option<u8> = None;
    for (index, &byte) in slice.as_bytes().iter().enumerate().skip(1) {
        match quote {
            Some(q) if byte == q => quote = None,
            None if byte == b'"' || byte == b'\'' => quote = Some(byte),
            None if byte == b'>' => return Some(index),
            Some(_) | None => {}
        }
    }
    None
}

/// Case-insensitively detects `<!DOCTYPE` or `<!ENTITY` declarations in XML bytes.
fn contains_forbidden_doctype(bytes: &[u8]) -> bool {
    bytes
        .windows(9)
        .any(|w| w.eq_ignore_ascii_case(b"<!doctype"))
        || bytes
            .windows(8)
            .any(|w| w.eq_ignore_ascii_case(b"<!entity"))
}

/// Finds the first occurrence of `needle` in `haystack`.
fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || needle.len() > haystack.len() {
        return None;
    }
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::thumbnail::inspect_image_header;
    use crate::xmp::{extract_tags_from_xmp_bytes, render_canonical_xmp_packet};

    fn minimal_jpeg() -> Vec<u8> {
        let mut bytes = vec![0xFF, 0xD8];
        // APP0 JFIF segment
        bytes.extend_from_slice(&[0xFF, 0xE0, 0x00, 0x07, b'J', b'F', b'I', b'F', 0x00]);
        // SOF0 4x3 image
        bytes.extend_from_slice(&[
            0xFF, 0xC0, 0x00, 0x0B, 0x08, 0x00, 0x03, 0x00, 0x04, 0x01, 0x01, 0x11, 0x00,
        ]);
        // SOS + dummy entropy scan + EOI
        bytes.extend_from_slice(&[0xFF, 0xDA, 0x00, 0x04, 0x00, 0x00, 0x12, 0x34, 0xFF, 0xD9]);
        bytes
    }

    fn make_png_chunk(chunk_type: [u8; 4], data: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        let len = u32::try_from(data.len()).expect("len");
        out.extend_from_slice(&len.to_be_bytes());
        out.extend_from_slice(&chunk_type);
        out.extend_from_slice(data);
        let mut crc_input = Vec::with_capacity(4 + data.len());
        crc_input.extend_from_slice(&chunk_type);
        crc_input.extend_from_slice(data);
        out.extend_from_slice(&crc32_ieee(&crc_input).to_be_bytes());
        out
    }

    fn minimal_png() -> Vec<u8> {
        let mut bytes = PNG_SIGNATURE.to_vec();
        let ihdr = [
            0, 0, 0, 2, // width = 2
            0, 0, 0, 2, // height = 2
            8, 2, 0, 0, 0,
        ];
        bytes.extend_from_slice(&make_png_chunk(*b"IHDR", &ihdr));
        bytes.extend_from_slice(&make_png_chunk(*b"IDAT", &[0x08, 0x1D, 0x01, 0x00]));
        bytes.extend_from_slice(&make_png_chunk(*b"IEND", &[]));
        bytes
    }

    fn minimal_vp8l_webp() -> Vec<u8> {
        // Simple lossless 4x3 WebP with alpha bit set.
        let packed: u32 = (4 - 1) | ((3 - 1) << 14) | (1 << 28);
        let mut vp8l = vec![0x2F];
        vp8l.extend_from_slice(&packed.to_le_bytes());
        vp8l.push(0x00);
        let mut out = b"RIFF\0\0\0\0WEBP".to_vec();
        out.extend_from_slice(b"VP8L");
        let len = u32::try_from(vp8l.len()).expect("len");
        out.extend_from_slice(&len.to_le_bytes());
        out.extend_from_slice(&vp8l);
        let riff_size = u32::try_from(out.len() - 8).expect("riff");
        out[4..8].copy_from_slice(&riff_size.to_le_bytes());
        out
    }

    #[test]
    fn jpeg_lossless_splice_and_extract_roundtrips_without_altering_scan_data() {
        let jpeg = minimal_jpeg();
        let packet = render_canonical_xmp_packet(&["Nature/Alps".to_owned()])
            .expect("render")
            .expect("packet");
        let patched = splice_embedded_xmp(&jpeg, Some(&packet)).expect("splice");
        assert!(patched.ends_with(&[0x12, 0x34, 0xFF, 0xD9]));
        let header = inspect_image_header(&patched).expect("valid jpeg header");
        assert_eq!((header.width, header.height), (4, 3));

        let xml = match extract_embedded_xmp(&patched).expect("extract") {
            ExtractedImageXmp::RawXml(xml) => Some(xml),
            _ => None,
        }
        .expect("expected RawXml from JPEG");
        let tags = extract_tags_from_xmp_bytes(&xml).expect("parse xmp");
        assert_eq!(tags.tags, vec!["Nature/Alps".to_owned()]);

        // Removing XMP restores exact original JPEG bytes.
        let stripped = splice_embedded_xmp(&patched, None).expect("strip");
        assert_eq!(stripped, jpeg);
    }

    #[test]
    fn png_lossless_splice_and_extract_roundtrips_and_places_itxt_after_ihdr() {
        let png = minimal_png();
        let packet = render_canonical_xmp_packet(&["Screenshots/UI".to_owned()])
            .expect("render")
            .expect("packet");
        let patched = splice_embedded_xmp(&png, Some(&packet)).expect("splice");
        assert_eq!(&patched[33 + 4..33 + 8], b"iTXt");
        let header = inspect_image_header(&patched).expect("valid png header");
        assert_eq!((header.width, header.height), (2, 2));

        let xml = match extract_embedded_xmp(&patched).expect("extract") {
            ExtractedImageXmp::RawXml(xml) => Some(xml),
            _ => None,
        }
        .expect("expected RawXml from PNG");
        assert_eq!(
            extract_tags_from_xmp_bytes(&xml).expect("parse").tags,
            vec!["Screenshots/UI".to_owned()]
        );

        let stripped = splice_embedded_xmp(&patched, None).expect("strip");
        assert_eq!(stripped, png);
    }

    #[test]
    fn webp_lossless_splice_upgrades_simple_vp8l_to_vp8x_preserving_alpha_and_dims() {
        let webp = minimal_vp8l_webp();
        let packet = render_canonical_xmp_packet(&["Assets/Icons/App".to_owned()])
            .expect("render")
            .expect("packet");
        let patched = splice_embedded_xmp(&webp, Some(&packet)).expect("splice");
        assert_eq!(&patched[12..16], b"VP8X");
        // Both alpha (0x10) and XMP (0x04) bits must be set.
        assert_eq!(patched[20] & 0x14, 0x14);
        let header = inspect_image_header(&patched).expect("valid webp header");
        assert_eq!((header.width, header.height), (4, 3));

        let xml = match extract_embedded_xmp(&patched).expect("extract") {
            ExtractedImageXmp::RawXml(xml) => Some(xml),
            _ => None,
        }
        .expect("expected RawXml from WebP");
        assert_eq!(
            extract_tags_from_xmp_bytes(&xml).expect("parse").tags,
            vec!["Assets/Icons/App".to_owned()]
        );

        let stripped = splice_embedded_xmp(&patched, None).expect("strip");
        assert_eq!(stripped[20] & 0x04, 0);
        assert_eq!(
            extract_embedded_xmp(&stripped).expect("extract"),
            ExtractedImageXmp::None
        );
    }

    #[test]
    fn svg_lossless_splice_and_extract_roundtrips_and_blocks_doctype() {
        let svg = b"<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 10 10\"><rect width=\"10\" height=\"10\"/></svg>";
        let packet = render_canonical_xmp_packet(&["Diagrams/Core".to_owned()])
            .expect("render")
            .expect("packet");
        let patched = splice_embedded_xmp(svg, Some(&packet)).expect("splice");
        let xml = match extract_embedded_xmp(&patched).expect("extract") {
            ExtractedImageXmp::RawXml(xml) => Some(xml),
            _ => None,
        }
        .expect("expected RawXml from SVG");
        assert_eq!(
            extract_tags_from_xmp_bytes(&xml).expect("parse").tags,
            vec!["Diagrams/Core".to_owned()]
        );

        let stripped = splice_embedded_xmp(&patched, None).expect("strip");
        assert_eq!(
            extract_embedded_xmp(&stripped).expect("extract"),
            ExtractedImageXmp::None
        );

        let malicious_svg = b"<!DOCTYPE svg [<!ENTITY x \"y\">]><svg></svg>";
        assert_eq!(
            extract_embedded_xmp(malicious_svg),
            Err(ImageXmpError::Xmp(XmpError::ForbiddenXmlConstruct))
        );
    }

    #[test]
    fn gif_extracts_embedded_xmp_and_unsupported_containers_return_unsupported_on_splice() {
        let packet = render_canonical_xmp_packet(&["Memes/Cats".to_owned()])
            .expect("render")
            .expect("packet");
        let mut gif = b"GIF89a".to_vec();
        gif.extend_from_slice(&[1, 0, 1, 0, 0, 0, 0]); // LSD without GCT
        gif.extend_from_slice(&[0x21, 0xFF, 0x0B]);
        gif.extend_from_slice(GIF_XMP_APP_ID);
        gif.extend_from_slice(&packet);
        gif.extend_from_slice(&[0x01, 0xFF, 0x00, 0x00, 0x3B]);

        let xml = match extract_embedded_xmp(&gif).expect("extract gif") {
            ExtractedImageXmp::RawXml(xml) => Some(xml),
            _ => None,
        }
        .expect("expected RawXml from GIF");
        assert_eq!(
            extract_tags_from_xmp_bytes(&xml).expect("parse").tags,
            vec!["Memes/Cats".to_owned()]
        );
        assert_eq!(
            splice_embedded_xmp(&gif, Some(&packet)),
            Err(ImageXmpError::UnsupportedContainer)
        );
        assert_eq!(
            splice_embedded_xmp(b"BM\x00\x00\x00\x00", Some(&packet)),
            Err(ImageXmpError::UnsupportedContainer)
        );
    }

    #[test]
    fn sidecar_path_resolution_handles_preferred_fallback_and_ambiguous_stems() {
        assert_eq!(
            preferred_xmp_sidecar_path("assets/photo.jpg"),
            "assets/photo.jpg.xmp"
        );
        assert_eq!(
            fallback_xmp_sidecar_path("assets/photo.jpg"),
            Some("assets/photo.xmp".to_owned())
        );
        assert!(is_taggable_image_path("assets/photo.JPG"));
        assert!(!is_taggable_image_path("notes/doc.nom"));
        assert!(is_xmp_sidecar_path("assets/photo.jpg.xmp"));

        // Preferred pairing matches exact <image>.<ext>.xmp.
        assert_eq!(
            resolve_paired_image_for_xmp("assets/photo.jpg.xmp", |p| p == "assets/photo.jpg"),
            Some("assets/photo.jpg".to_owned())
        );

        // Fallback pairing resolves unique stem match.
        assert_eq!(
            resolve_paired_image_for_xmp("assets/photo.xmp", |p| p == "assets/photo.png"),
            Some("assets/photo.png".to_owned())
        );

        // Ambiguous fallback stem (both .jpg and .png exist) returns None safely.
        assert_eq!(
            resolve_paired_image_for_xmp("assets/photo.xmp", |p| {
                p == "assets/photo.jpg" || p == "assets/photo.png"
            }),
            None
        );
    }

    #[test]
    fn png_compressed_itxt_and_jpeg_extended_xmp_edge_cases_are_handled_safely() {
        let mut compressed_itxt = PNG_XMP_ITXT_KEYWORD.to_vec();
        compressed_itxt.extend_from_slice(&[0, 1, 0, 0, 0, 0x78, 0x9C, 0x03, 0x00]);
        assert_eq!(
            parse_png_itxt_xmp_chunk(&compressed_itxt),
            Ok(ExtractedImageXmp::CompressedPngZlib(vec![
                0x78, 0x9C, 0x03, 0x00
            ]))
        );

        let mut ext_jpeg = vec![0xFF, 0xD8];
        let ext_len = u16::try_from(2 + JPEG_EXTENDED_XMP_HEADER.len() + 4).expect("len");
        ext_jpeg.extend_from_slice(&[0xFF, 0xE1]);
        ext_jpeg.extend_from_slice(&ext_len.to_be_bytes());
        ext_jpeg.extend_from_slice(JPEG_EXTENDED_XMP_HEADER);
        ext_jpeg.extend_from_slice(b"ABCD");
        ext_jpeg.extend_from_slice(&[0xFF, 0xD9]);
        let packet = render_canonical_xmp_packet(&["Test".to_owned()])
            .expect("render")
            .expect("packet");
        assert_eq!(
            splice_embedded_xmp(&ext_jpeg, Some(&packet)),
            Err(ImageXmpError::XmpPacketTooLargeForContainer)
        );
    }
}
