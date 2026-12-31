// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure, `std`-only embedded XMP extraction and lossless container splicing across image formats
//! (`JPEG`, `PNG`, `WebP`, `GIF` read-only, `SVG`) and read-only ISO BMFF video containers
//! (`MP4`, `M4V`, `MOV`), plus Immich-compatible `.xmp` sidecar path resolution.

use std::error::Error;
use std::fmt::{Display, Formatter, Result as FmtResult};

use crate::path::{
    extract_relative_file_name, extract_relative_parent_folder, join_relative_path,
    split_file_name_stem_extension,
};
use crate::thumbnail::crc32_ieee;
use crate::xmp::{XmpError, MAX_XMP_PACKET_BYTES};

/// Adobe XMP Specification Part 3 top-level ISO BMFF `uuid` box identifier (`BE7ACFCB-97A9-42E8-9C71-999491E3AFAC`).
pub const ISO_BMFF_XMP_UUID: [u8; 16] = [
    0xBE, 0x7A, 0xCF, 0xCB, 0x97, 0xA9, 0x42, 0xE8, 0x9C, 0x71, 0x99, 0x94, 0x91, 0xE3, 0xAF, 0xAC,
];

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

/// Canonical lowercase dot-prefixed image extensions supported by Stratomicon's tagging flow.
pub const TAGGABLE_IMAGE_EXTENSIONS: &[&str] = &[
    ".avif", ".bmp", ".gif", ".ico", ".jpeg", ".jpg", ".png", ".svg", ".webp",
];

/// Canonical lowercase dot-prefixed media (image and video) extensions supported by Stratomicon's XMP tagging flow.
pub const TAGGABLE_MEDIA_EXTENSIONS: &[&str] = &[
    ".avif", ".bmp", ".gif", ".ico", ".jpeg", ".jpg", ".m4v", ".mkv", ".mov", ".mp4", ".ogv",
    ".png", ".svg", ".webm", ".webp",
];

/// Canonical lowercase dot-prefixed video extensions supported by Stratomicon's XMP tagging flow.
pub const TAGGABLE_VIDEO_EXTENSIONS: &[&str] = &[".m4v", ".mkv", ".mov", ".mp4", ".ogv", ".webm"];

/// Canonical 4-byte EBML root element identifier (`WebM` / `Matroska`).
const EBML_MAGIC_ID: [u8; 4] = [0x1A, 0x45, 0xDF, 0xA3];

/// Default Matroska/WebM `TimestampScale` in nanoseconds (`1 ms`).
const DEFAULT_EBML_TIMESTAMP_SCALE_NS: u64 = 1_000_000;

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

/// Supported media container classification for embedded XMP read/write capabilities.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ImageXmpContainer {
    /// GIF container (read-only embedded XMP extraction; writes use `.xmp` sidecar).
    Gif,
    /// ISO BMFF / `QuickTime` container (`MP4`, `M4V`, `MOV`; read-only `uuid`/`moov.udta.XMP_` extraction; writes use `.xmp` sidecar).
    IsoBmff,
    /// JPEG container (lossless `APP1` XMP read and write).
    Jpeg,
    /// PNG container (lossless `iTXt` XMP read and write).
    Png,
    /// SVG XML container (lossless `<metadata>` XMP read and write).
    Svg,
    /// Container without safe lossless embedded XMP support (such as `.bmp`, `.ico`, `.avif`, `.webm`, `.mkv`, `.ogv`).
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

/// Parsed ISO BMFF box header framing returned by [`parse_isobmff_box_header_streaming`].
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct IsoBmffBoxStep {
    /// Four-character ISO BMFF box type identifier (for example `*b"moov"` or `*b"mdat"`).
    pub box_type: [u8; 4],
    /// Byte length of the box header (`8` for 32-bit/EOF boxes, `16` for 64-bit `largesize`).
    pub header_len: usize,
    /// Byte length of the box payload immediately following the header.
    pub payload_len: u64,
}

/// Header-only video container metadata (duration and natural frame dimensions) extracted
/// without decoding media samples.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct VideoHeaderMetadata {
    /// Total playback duration in milliseconds, when declared by the container header.
    pub duration_ms: Option<u64>,
    /// Natural video frame height in pixels, when declared by the container header.
    pub height: Option<u32>,
    /// Natural video frame width in pixels, when declared by the container header.
    pub width: Option<u32>,
}

/// Decoded EBML VINT element payload size.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum EbmlElementSize {
    Known(u64),
    Unknown,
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
    if looks_like_isobmff(bytes) {
        return ImageXmpContainer::IsoBmff;
    }
    if looks_like_svg(bytes) {
        return ImageXmpContainer::Svg;
    }
    ImageXmpContainer::Unsupported
}

/// Extracts an embedded XMP packet from leading or full media bytes without decoding pixels or frames.
///
/// Tolerates truncated trailing payloads (such as when scanning a leading `64 KiB` header buffer)
/// while strictly enforcing chunk and XMP packet size caps.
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
        ImageXmpContainer::IsoBmff => extract_isobmff_xmp(bytes),
        ImageXmpContainer::Svg => extract_svg_xmp(bytes),
        ImageXmpContainer::Unsupported => Ok(ExtractedImageXmp::None),
    }
}

/// Returns the fallback Immich-style sidecar path replacing the media extension with `.xmp`
/// (`"assets/photo.jpg"` -> `Some("assets/photo.xmp")`, `"clips/demo.mp4"` -> `Some("clips/demo.xmp")`),
/// or `None` when the path is not taggable or has no stem.
#[must_use]
pub fn fallback_xmp_sidecar_path(media_relative_path: &str) -> Option<String> {
    if !is_taggable_media_path(media_relative_path) {
        return None;
    }
    let file_name = extract_relative_file_name(media_relative_path);
    let (stem, extension) = split_file_name_stem_extension(file_name);
    if stem.is_empty() || extension.is_empty() {
        return None;
    }
    let parent = extract_relative_parent_folder(media_relative_path);
    let sidecar_name = format!("{stem}.xmp");
    Some(join_relative_path(parent, &sidecar_name))
}

/// Inspects leading EBML (`WebM` / `Matroska`) container bytes without decoding frames,
/// returning duration from `Segment -> Info` (`TimestampScale` + `Duration`) and natural video
/// dimensions from the first video `Tracks -> TrackEntry -> Video` (`PixelWidth` / `PixelHeight`).
#[must_use]
pub fn inspect_ebml_video_header(bytes: &[u8]) -> Option<VideoHeaderMetadata> {
    if !bytes.starts_with(&EBML_MAGIC_ID) {
        return None;
    }

    let mut elements_scanned: usize = 0;
    let (segment_start, segment_end) = find_ebml_segment_range(bytes, &mut elements_scanned)?;
    let mut metadata = VideoHeaderMetadata::default();
    let mut offset = segment_start;

    while offset < segment_end {
        elements_scanned = elements_scanned.saturating_add(1);
        if elements_scanned > MAX_IMAGE_CONTAINER_SCAN_CHUNKS {
            break;
        }
        let Some((element_id, payload_size, payload_start)) =
            read_ebml_element_header(bytes, offset, segment_end)
        else {
            break;
        };

        let payload_end = match payload_size {
            EbmlElementSize::Known(size) => usize::try_from(size)
                .ok()
                .and_then(|len| payload_start.checked_add(len))
                .map_or(segment_end, |end| end.min(segment_end)),
            EbmlElementSize::Unknown => {
                // Unknown-size Cluster or trailing container cannot be skipped safely.
                if element_id == 0x1549_A966 {
                    parse_ebml_info_section(
                        bytes,
                        payload_start,
                        segment_end,
                        &mut elements_scanned,
                        &mut metadata,
                    );
                } else if element_id == 0x1654_AE6B {
                    parse_ebml_tracks_section(
                        bytes,
                        payload_start,
                        segment_end,
                        &mut elements_scanned,
                        &mut metadata,
                    );
                }
                break;
            }
        };

        match element_id {
            0x1549_A966 => {
                parse_ebml_info_section(
                    bytes,
                    payload_start,
                    payload_end,
                    &mut elements_scanned,
                    &mut metadata,
                );
            }
            0x1654_AE6B => {
                parse_ebml_tracks_section(
                    bytes,
                    payload_start,
                    payload_end,
                    &mut elements_scanned,
                    &mut metadata,
                );
            }
            0x1F43_B675
                if metadata.duration_ms.is_some()
                    && metadata.width.is_some()
                    && metadata.height.is_some() =>
            {
                break;
            }
            _ => {}
        }

        if metadata.duration_ms.is_some() && metadata.width.is_some() && metadata.height.is_some() {
            break;
        }
        if payload_end <= offset {
            break;
        }
        offset = payload_end;
    }

    (metadata.duration_ms.is_some() || metadata.width.is_some() || metadata.height.is_some())
        .then_some(metadata)
}

/// Inspects an ISO BMFF `moov` box payload without decoding media samples, extracting playback
/// duration from `mvhd` (`timescale`/`duration`) and natural video dimensions from the first
/// non-zero `trak -> tkhd` (16.16 fixed-point `width`/`height`).
#[must_use]
pub fn inspect_moov_video_header(moov_payload: &[u8]) -> Option<VideoHeaderMetadata> {
    let mut metadata = VideoHeaderMetadata::default();
    let mut boxes_scanned: usize = 0;
    let mut offset: usize = 0;

    while offset < moov_payload.len() {
        boxes_scanned = boxes_scanned.saturating_add(1);
        if boxes_scanned > MAX_IMAGE_CONTAINER_SCAN_CHUNKS {
            break;
        }
        let Some((box_type, payload_start, box_end)) =
            parse_isobmff_box_header(moov_payload, offset, moov_payload.len())
        else {
            break;
        };
        let payload = &moov_payload[payload_start..box_end];
        if &box_type == b"mvhd" && metadata.duration_ms.is_none() {
            metadata.duration_ms = parse_mvhd_duration_ms(payload);
        } else if &box_type == b"trak" && (metadata.width.is_none() || metadata.height.is_none()) {
            if let Some((width, height)) =
                inspect_trak_video_dimensions(payload, &mut boxes_scanned)
            {
                metadata.width = Some(width);
                metadata.height = Some(height);
            }
        }
        if metadata.duration_ms.is_some() && metadata.width.is_some() && metadata.height.is_some() {
            break;
        }
        offset = box_end;
    }

    (metadata.duration_ms.is_some() || metadata.width.is_some() || metadata.height.is_some())
        .then_some(metadata)
}

/// Returns true when `relative_path` has a supported image extension (case-insensitive).
#[must_use]
pub fn is_taggable_image_path(relative_path: &str) -> bool {
    has_ascii_extension_in(relative_path, TAGGABLE_IMAGE_EXTENSIONS)
}

/// Returns true when `relative_path` has a supported taggable image or video extension (case-insensitive).
#[must_use]
pub fn is_taggable_media_path(relative_path: &str) -> bool {
    has_ascii_extension_in(relative_path, TAGGABLE_MEDIA_EXTENSIONS)
}

/// Returns true when `relative_path` has a supported video extension (case-insensitive).
#[must_use]
pub fn is_taggable_video_path(relative_path: &str) -> bool {
    has_ascii_extension_in(relative_path, TAGGABLE_VIDEO_EXTENSIONS)
}

/// Returns true when `relative_path` ends with `.xmp` (case-insensitive).
#[must_use]
pub fn is_xmp_sidecar_path(relative_path: &str) -> bool {
    let file_name = extract_relative_file_name(relative_path);
    let (stem, extension) = split_file_name_stem_extension(file_name);
    !stem.is_empty() && extension.eq_ignore_ascii_case(".xmp")
}

/// Returns true when leading bytes begin with a structurally valid ISO BMFF / `QuickTime` video
/// box header (`ftyp`, `wide`, `moov`, `mdat`, `free`, `skip`, or `uuid`), explicitly excluding
/// AVIF / HEIF still-image brands (`avif`, `avis`, `mif1`).
#[must_use]
pub fn looks_like_isobmff(bytes: &[u8]) -> bool {
    if bytes.len() < 8 {
        return false;
    }
    let raw_size = u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]);
    let box_type = &bytes[4..8];
    if box_type == b"ftyp" {
        if bytes.len() < 12 || !(raw_size == 0 || (16..=1024).contains(&raw_size)) {
            return false;
        }
        if is_excluded_avif_brand(&bytes[8..12]) {
            return false;
        }
        let ftyp_end = if raw_size == 0 {
            bytes.len().min(1024)
        } else {
            usize::try_from(raw_size).unwrap_or(1024).min(bytes.len())
        };
        if ftyp_end >= 20 {
            let (brands, _) = bytes[16..ftyp_end].as_chunks::<4>();
            for brand in brands {
                if is_excluded_avif_brand(brand) {
                    return false;
                }
            }
        }
        return true;
    }
    matches!(
        box_type,
        b"free" | b"mdat" | b"moov" | b"skip" | b"uuid" | b"wide"
    ) && (raw_size == 0 || raw_size == 1 || raw_size >= 8)
}

/// Parses one ISO BMFF box header from a leading 8- or 16-byte buffer for streaming file seekers.
///
/// Handles 32-bit box sizes (`>= 8`), 64-bit `largesize` headers (`size == 1`), and EOF-to-end
/// boxes (`size == 0`, computing `remaining_file_bytes - header_len`). Returns `None` when
/// truncated, malformed, or extending past `remaining_file_bytes`.
#[must_use]
pub fn parse_isobmff_box_header_streaming(
    bytes: &[u8],
    remaining_file_bytes: u64,
) -> Option<IsoBmffBoxStep> {
    if bytes.len() < 8 || remaining_file_bytes < 8 {
        return None;
    }
    let raw_size = u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]);
    let box_type = [bytes[4], bytes[5], bytes[6], bytes[7]];
    match raw_size {
        0 => Some(IsoBmffBoxStep {
            box_type,
            header_len: 8,
            payload_len: remaining_file_bytes.checked_sub(8)?,
        }),
        1 => {
            if bytes.len() < 16 || remaining_file_bytes < 16 {
                return None;
            }
            let large_size = u64::from_be_bytes([
                bytes[8], bytes[9], bytes[10], bytes[11], bytes[12], bytes[13], bytes[14],
                bytes[15],
            ]);
            if large_size < 16 || large_size > remaining_file_bytes {
                return None;
            }
            Some(IsoBmffBoxStep {
                box_type,
                header_len: 16,
                payload_len: large_size - 16,
            })
        }
        size if size >= 8 => {
            let total_size = u64::from(size);
            if total_size > remaining_file_bytes {
                return None;
            }
            Some(IsoBmffBoxStep {
                box_type,
                header_len: 8,
                payload_len: total_size - 8,
            })
        }
        _ => None,
    }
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

/// Resolves the vault-relative taggable media file (image or video) paired with `xmp_relative_path`
/// using `path_exists`.
///
/// Checks preferred `<media>.<ext>.xmp` first, then unambiguous fallback `<stem>.xmp` across all
/// taggable image and video extensions (returning `None` when multiple media files share the stem).
#[must_use]
pub fn resolve_paired_image_for_xmp<F>(xmp_relative_path: &str, path_exists: F) -> Option<String>
where
    F: FnMut(&str) -> bool,
{
    resolve_paired_media_for_xmp(xmp_relative_path, path_exists)
}

/// Resolves the vault-relative taggable media file (image or video) paired with `xmp_relative_path`
/// using `path_exists`.
///
/// Checks preferred `<media>.<ext>.xmp` first, then unambiguous fallback `<stem>.xmp` (returning
/// `None` when multiple taggable media files share the same stem to prevent ambiguity).
#[must_use]
pub fn resolve_paired_media_for_xmp<F>(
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
    if is_taggable_media_path(without_xmp) && path_exists(without_xmp) {
        return Some(without_xmp.to_owned());
    }

    let mut matched: Option<String> = None;
    let mut candidate = String::with_capacity(without_xmp.len().saturating_add(6));
    candidate.push_str(without_xmp);
    for ext in TAGGABLE_MEDIA_EXTENSIONS {
        candidate.truncate(without_xmp.len());
        candidate.push_str(ext);
        if path_exists(&candidate) {
            if matched.is_some() {
                return None;
            }
            matched = Some(candidate.clone());
            continue;
        }
        candidate.truncate(without_xmp.len());
        for byte in ext.bytes() {
            candidate.push(char::from(byte.to_ascii_uppercase()));
        }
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
        ImageXmpContainer::Gif | ImageXmpContainer::IsoBmff | ImageXmpContainer::Unsupported => {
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

    let mut kept_chunks: Vec<([u8; 4], &[u8])> = Vec::new();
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
            kept_chunks.push((fourcc, &bytes[data_start..data_end]));
        }
        offset = padded_end;
    }

    if kept_chunks.is_empty() {
        return Err(ImageXmpError::CorruptContainer);
    }

    let mut synthesized_vp8x: Option<[u8; 10]> = None;
    let mut skip_first_chunk = false;

    if let Some(packet) = xmp_packet {
        if &kept_chunks[0].0 == b"VP8X" {
            let existing_vp8x = kept_chunks[0].1;
            if existing_vp8x.len() != 10 {
                return Err(ImageXmpError::CorruptContainer);
            }
            let mut updated = [0_u8; 10];
            updated.copy_from_slice(existing_vp8x);
            updated[0] |= 0x04;
            synthesized_vp8x = Some(updated);
            skip_first_chunk = true;
        } else {
            let (width, height, has_alpha) =
                parse_simple_webp_canvas(kept_chunks[0].0, kept_chunks[0].1)?;
            synthesized_vp8x = Some(build_vp8x_payload(width, height, has_alpha, true)?);
        }
        kept_chunks.push((*b"XMP ", packet));
    } else if &kept_chunks[0].0 == b"VP8X" && kept_chunks[0].1.len() == 10 {
        let mut updated = [0_u8; 10];
        updated.copy_from_slice(kept_chunks[0].1);
        updated[0] &= !0x04;
        synthesized_vp8x = Some(updated);
        skip_first_chunk = true;
    }

    let mut output = Vec::with_capacity(
        bytes
            .len()
            .saturating_add(xmp_packet.map_or(0, |p| p.len() + 32)),
    );
    output.extend_from_slice(b"RIFF\0\0\0\0WEBP");
    if let Some(vp8x) = synthesized_vp8x.as_ref() {
        append_webp_chunk(&mut output, *b"VP8X", vp8x)?;
    }
    let start_index = usize::from(skip_first_chunk);
    for (fourcc, data) in kept_chunks.into_iter().skip(start_index) {
        append_webp_chunk(&mut output, fourcc, data)?;
    }

    let new_riff_size = u32::try_from(output.len().saturating_sub(8))
        .map_err(|_| ImageXmpError::ContainerTooLarge)?;
    output[4..8].copy_from_slice(&new_riff_size.to_le_bytes());
    Ok(output)
}

/// Appends one RIFF chunk with little-endian length and even-byte padding to `output`.
fn append_webp_chunk(
    output: &mut Vec<u8>,
    fourcc: [u8; 4],
    data: &[u8],
) -> Result<(), ImageXmpError> {
    let len_u32 = u32::try_from(data.len()).map_err(|_| ImageXmpError::ContainerTooLarge)?;
    output.extend_from_slice(&fourcc);
    output.extend_from_slice(&len_u32.to_le_bytes());
    output.extend_from_slice(data);
    if (data.len() & 1) == 1 {
        output.push(0);
    }
    Ok(())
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

/// Builds a 10-byte WebP `VP8X` extended header chunk payload on the stack.
fn build_vp8x_payload(
    width: u32,
    height: u32,
    has_alpha: bool,
    has_xmp: bool,
) -> Result<[u8; 10], ImageXmpError> {
    if width == 0 || height == 0 || width > 0x0100_0000 || height > 0x0100_0000 {
        return Err(ImageXmpError::CorruptContainer);
    }
    let flags = (u8::from(has_alpha) << 4) | (u8::from(has_xmp) << 2);
    let width_le = (width - 1).to_le_bytes();
    let height_le = (height - 1).to_le_bytes();
    Ok([
        flags,
        0,
        0,
        0,
        width_le[0],
        width_le[1],
        width_le[2],
        height_le[0],
        height_le[1],
        height_le[2],
    ])
}

/// Returns true when a 4-byte ISO BMFF brand identifies an AVIF or HEIF still-image container.
fn is_excluded_avif_brand(brand: &[u8]) -> bool {
    matches!(brand, b"avif" | b"avis" | b"mif1")
}

/// Trims trailing NUL (`0x00`) padding bytes commonly appended to ISO BMFF XMP payloads.
fn trim_trailing_nuls(bytes: &[u8]) -> &[u8] {
    let end = bytes
        .iter()
        .rposition(|&byte| byte != 0)
        .map_or(0, |index| index + 1);
    &bytes[..end]
}

/// Parses duration in milliseconds from an ISO BMFF `mvhd` box payload (version 0 or 1).
fn parse_mvhd_duration_ms(payload: &[u8]) -> Option<u64> {
    let version = *payload.first()?;
    let (timescale, duration): (u32, u64) = match version {
        0 => {
            if payload.len() < 20 {
                return None;
            }
            let scale = u32::from_be_bytes([payload[12], payload[13], payload[14], payload[15]]);
            let raw_duration =
                u32::from_be_bytes([payload[16], payload[17], payload[18], payload[19]]);
            if raw_duration == u32::MAX {
                return None;
            }
            (scale, u64::from(raw_duration))
        }
        1 => {
            if payload.len() < 32 {
                return None;
            }
            let scale = u32::from_be_bytes([payload[20], payload[21], payload[22], payload[23]]);
            let raw_duration = u64::from_be_bytes([
                payload[24],
                payload[25],
                payload[26],
                payload[27],
                payload[28],
                payload[29],
                payload[30],
                payload[31],
            ]);
            if raw_duration == u64::MAX {
                return None;
            }
            (scale, raw_duration)
        }
        _ => return None,
    };
    if timescale == 0 || duration == 0 {
        return None;
    }
    let scale_u128 = u128::from(timescale);
    let ms_u128 = u128::from(duration)
        .checked_mul(1_000)?
        .checked_add(scale_u128 / 2)?
        / scale_u128;
    u64::try_from(ms_u128).ok()
}

/// Scans direct children of a `trak` box for a `tkhd` box carrying non-zero 16.16 dimensions.
fn inspect_trak_video_dimensions(
    trak_payload: &[u8],
    boxes_scanned: &mut usize,
) -> Option<(u32, u32)> {
    let mut offset: usize = 0;
    while offset < trak_payload.len() {
        *boxes_scanned = boxes_scanned.saturating_add(1);
        if *boxes_scanned > MAX_IMAGE_CONTAINER_SCAN_CHUNKS {
            return None;
        }
        let (box_type, payload_start, box_end) =
            parse_isobmff_box_header(trak_payload, offset, trak_payload.len())?;
        if &box_type == b"tkhd" {
            return parse_tkhd_dimensions(&trak_payload[payload_start..box_end]);
        }
        offset = box_end;
    }
    None
}

/// Parses 16.16 fixed-point integer `(width, height)` from a `tkhd` payload (version 0 or 1).
fn parse_tkhd_dimensions(payload: &[u8]) -> Option<(u32, u32)> {
    let version = *payload.first()?;
    let dim_offset = match version {
        0 => 76_usize,
        1 => 88_usize,
        _ => return None,
    };
    let slice = payload.get(dim_offset..dim_offset + 8)?;
    let width = u32::from(u16::from_be_bytes([slice[0], slice[1]]));
    let height = u32::from(u16::from_be_bytes([slice[4], slice[5]]));
    (width > 0 && height > 0).then_some((width, height))
}

/// Locates the payload byte range of the root EBML `Segment` (`0x1853_8067`) element.
fn find_ebml_segment_range(bytes: &[u8], elements_scanned: &mut usize) -> Option<(usize, usize)> {
    let mut offset: usize = 0;
    while offset < bytes.len() {
        *elements_scanned = elements_scanned.saturating_add(1);
        if *elements_scanned > MAX_IMAGE_CONTAINER_SCAN_CHUNKS {
            return None;
        }
        let (element_id, payload_size, payload_start) =
            read_ebml_element_header(bytes, offset, bytes.len())?;
        if element_id == 0x1853_8067 {
            let segment_end = match payload_size {
                EbmlElementSize::Known(size) => usize::try_from(size)
                    .ok()
                    .and_then(|len| payload_start.checked_add(len))
                    .map_or(bytes.len(), |end| end.min(bytes.len())),
                EbmlElementSize::Unknown => bytes.len(),
            };
            return Some((payload_start, segment_end));
        }
        let EbmlElementSize::Known(size) = payload_size else {
            return None;
        };
        let next = usize::try_from(size)
            .ok()
            .and_then(|len| payload_start.checked_add(len))?;
        if next <= offset || next > bytes.len() {
            return None;
        }
        offset = next;
    }
    None
}

/// Parses `TimestampScale` and `Duration` from an EBML `Segment -> Info` section.
fn parse_ebml_info_section(
    bytes: &[u8],
    start: usize,
    end: usize,
    elements_scanned: &mut usize,
    metadata: &mut VideoHeaderMetadata,
) {
    let mut timestamp_scale_ns = DEFAULT_EBML_TIMESTAMP_SCALE_NS;
    let mut duration_ticks: Option<f64> = None;
    let mut offset = start;

    while offset < end {
        *elements_scanned = elements_scanned.saturating_add(1);
        if *elements_scanned > MAX_IMAGE_CONTAINER_SCAN_CHUNKS {
            break;
        }
        let Some((element_id, EbmlElementSize::Known(size), payload_start)) =
            read_ebml_element_header(bytes, offset, end)
        else {
            break;
        };
        let Some(payload_end) = usize::try_from(size)
            .ok()
            .and_then(|len| payload_start.checked_add(len))
        else {
            break;
        };
        if payload_end > end {
            break;
        }
        let payload = &bytes[payload_start..payload_end];
        if element_id == 0x002A_D7B1 {
            if let Some(scale) = read_ebml_uint(payload) {
                if scale > 0 {
                    timestamp_scale_ns = scale;
                }
            }
        } else if element_id == 0x0000_4489 {
            duration_ticks = read_ebml_float(payload);
        }
        offset = payload_end;
    }

    if metadata.duration_ms.is_none() {
        if let Some(ticks) = duration_ticks {
            metadata.duration_ms = ebml_duration_to_ms(ticks, timestamp_scale_ns);
        }
    }
}

/// Parses `PixelWidth` and `PixelHeight` from the first video track inside EBML `Segment -> Tracks`.
fn parse_ebml_tracks_section(
    bytes: &[u8],
    start: usize,
    end: usize,
    elements_scanned: &mut usize,
    metadata: &mut VideoHeaderMetadata,
) {
    let mut offset = start;
    while offset < end && (metadata.width.is_none() || metadata.height.is_none()) {
        *elements_scanned = elements_scanned.saturating_add(1);
        if *elements_scanned > MAX_IMAGE_CONTAINER_SCAN_CHUNKS {
            break;
        }
        let Some((element_id, payload_size, payload_start)) =
            read_ebml_element_header(bytes, offset, end)
        else {
            break;
        };
        let EbmlElementSize::Known(size) = payload_size else {
            break;
        };
        let payload_end = usize::try_from(size)
            .ok()
            .and_then(|len| payload_start.checked_add(len))
            .map_or(end, |value| value.min(end));
        if element_id == 0x0000_00AE {
            if let Some((width, height)) =
                parse_ebml_track_entry(bytes, payload_start, payload_end, elements_scanned)
            {
                metadata.width = Some(width);
                metadata.height = Some(height);
                break;
            }
        }
        if payload_end <= offset {
            break;
        }
        offset = payload_end;
    }
}

/// Parses one EBML `TrackEntry` (`0xAE`) for video track `PixelWidth`/`PixelHeight`.
fn parse_ebml_track_entry(
    bytes: &[u8],
    start: usize,
    end: usize,
    elements_scanned: &mut usize,
) -> Option<(u32, u32)> {
    let mut track_type: Option<u64> = None;
    let mut video_dims: Option<(u32, u32)> = None;
    let mut offset = start;

    while offset < end {
        *elements_scanned = elements_scanned.saturating_add(1);
        if *elements_scanned > MAX_IMAGE_CONTAINER_SCAN_CHUNKS {
            break;
        }
        let Some((element_id, EbmlElementSize::Known(size), payload_start)) =
            read_ebml_element_header(bytes, offset, end)
        else {
            break;
        };
        let payload_end = usize::try_from(size)
            .ok()
            .and_then(|len| payload_start.checked_add(len))
            .map_or(end, |value| value.min(end));
        if element_id == 0x0000_0083 && payload_end <= end {
            track_type = read_ebml_uint(&bytes[payload_start..payload_end]);
        } else if element_id == 0x0000_00E0 && video_dims.is_none() {
            video_dims =
                parse_ebml_video_section(bytes, payload_start, payload_end, elements_scanned);
        }
        if payload_end <= offset {
            break;
        }
        offset = payload_end;
    }

    if track_type.is_none() || track_type == Some(1) {
        video_dims
    } else {
        None
    }
}

/// Parses `PixelWidth` (`0xB0`) and `PixelHeight` (`0xBA`) inside an EBML `Video` (`0xE0`) section.
fn parse_ebml_video_section(
    bytes: &[u8],
    start: usize,
    end: usize,
    elements_scanned: &mut usize,
) -> Option<(u32, u32)> {
    let mut pixel_width: Option<u32> = None;
    let mut pixel_height: Option<u32> = None;
    let mut offset = start;

    while offset < end {
        *elements_scanned = elements_scanned.saturating_add(1);
        if *elements_scanned > MAX_IMAGE_CONTAINER_SCAN_CHUNKS {
            break;
        }
        let Some((element_id, EbmlElementSize::Known(size), payload_start)) =
            read_ebml_element_header(bytes, offset, end)
        else {
            break;
        };
        let Some(payload_end) = usize::try_from(size)
            .ok()
            .and_then(|len| payload_start.checked_add(len))
        else {
            break;
        };
        if payload_end > end {
            break;
        }
        let payload = &bytes[payload_start..payload_end];
        if element_id == 0x0000_00B0 {
            pixel_width = read_ebml_uint(payload)
                .and_then(|value| u32::try_from(value).ok())
                .filter(|&value| value > 0);
        } else if element_id == 0x0000_00BA {
            pixel_height = read_ebml_uint(payload)
                .and_then(|value| u32::try_from(value).ok())
                .filter(|&value| value > 0);
        }
        if pixel_width.is_some() && pixel_height.is_some() {
            break;
        }
        offset = payload_end;
    }

    match (pixel_width, pixel_height) {
        (Some(width), Some(height)) => Some((width, height)),
        _ => None,
    }
}

/// Reads an EBML element `(id, payload_size, payload_start)` within `bytes[offset..limit]`.
fn read_ebml_element_header(
    bytes: &[u8],
    offset: usize,
    limit: usize,
) -> Option<(u32, EbmlElementSize, usize)> {
    let (element_id, size_offset) = read_ebml_id(bytes, offset, limit)?;
    let (payload_size, payload_start) = read_ebml_size(bytes, size_offset, limit)?;
    Some((element_id, payload_size, payload_start))
}

/// Reads a 1-to-4-byte EBML VINT element identifier keeping its marker bit.
fn read_ebml_id(bytes: &[u8], offset: usize, limit: usize) -> Option<(u32, usize)> {
    let &first = bytes.get(offset)?;
    if first == 0 {
        return None;
    }
    let width = usize::try_from(first.leading_zeros()).ok()? + 1;
    if width > 4 {
        return None;
    }
    let end = offset.checked_add(width)?;
    if end > limit {
        return None;
    }
    let mut id: u32 = 0;
    for &byte in &bytes[offset..end] {
        id = (id << 8) | u32::from(byte);
    }
    Some((id, end))
}

/// Reads a 1-to-8-byte EBML VINT payload size stripping its marker bit and detecting unknown sizes.
fn read_ebml_size(bytes: &[u8], offset: usize, limit: usize) -> Option<(EbmlElementSize, usize)> {
    let &first = bytes.get(offset)?;
    if first == 0 {
        return None;
    }
    let width = usize::try_from(first.leading_zeros()).ok()? + 1;
    if width > 8 {
        return None;
    }
    let end = offset.checked_add(width)?;
    if end > limit {
        return None;
    }
    let first_mask = if width == 8 {
        0_u8
    } else {
        (1_u8 << (8 - width)) - 1
    };
    let mut value = u64::from(first & first_mask);
    for &byte in &bytes[offset + 1..end] {
        value = (value << 8) | u64::from(byte);
    }
    let all_ones = (1_u64 << (width * 7)) - 1;
    let size = if value == all_ones {
        EbmlElementSize::Unknown
    } else {
        EbmlElementSize::Known(value)
    };
    Some((size, end))
}

/// Decodes a big-endian EBML unsigned integer (`0..=8` bytes).
fn read_ebml_uint(payload: &[u8]) -> Option<u64> {
    if payload.len() > 8 {
        return None;
    }
    let mut value: u64 = 0;
    for &byte in payload {
        value = (value << 8) | u64::from(byte);
    }
    Some(value)
}

/// Decodes an EBML IEEE-754 big-endian floating-point element (`0`, `4`, or `8` bytes).
fn read_ebml_float(payload: &[u8]) -> Option<f64> {
    let value = match payload.len() {
        0 => 0.0,
        4 => f64::from(f32::from_be_bytes([
            payload[0], payload[1], payload[2], payload[3],
        ])),
        8 => f64::from_be_bytes([
            payload[0], payload[1], payload[2], payload[3], payload[4], payload[5], payload[6],
            payload[7],
        ]),
        _ => return None,
    };
    (value.is_finite() && value >= 0.0).then_some(value)
}

/// Converts a non-negative finite EBML `Duration` scaled by `timestamp_scale_ns / 1_000_000` into
/// rounded milliseconds (`u64`) using pure integer bit decoding with zero lossy float casts.
fn ebml_duration_to_ms(duration_ticks: f64, timestamp_scale_ns: u64) -> Option<u64> {
    if !duration_ticks.is_finite() || duration_ticks <= 0.0 || timestamp_scale_ns == 0 {
        return None;
    }
    let bits = duration_ticks.to_bits();
    if (bits >> 63) != 0 {
        return None;
    }
    let raw_exp = u32::try_from((bits >> 52) & 0x7FF).ok()?;
    let frac = bits & 0x000F_FFFF_FFFF_FFFF;
    let (mantissa, exp2): (u128, i32) = if raw_exp == 0 {
        if frac == 0 {
            return None;
        }
        (u128::from(frac), -1074)
    } else if raw_exp == 0x7FF {
        return None;
    } else {
        let biased = i32::try_from(raw_exp).ok()?;
        (u128::from((1_u64 << 52) | frac), biased - 1075)
    };

    let scaled_num = mantissa.checked_mul(u128::from(timestamp_scale_ns))?;
    let divisor: u128 = 1_000_000;
    let ms_u128 = if exp2 >= 0 {
        let shift = u32::try_from(exp2).ok()?;
        if shift > 107 {
            return None;
        }
        let quotient = (scaled_num / divisor).checked_shl(shift)?;
        let remainder = scaled_num % divisor;
        let extra = (remainder << shift).checked_add(divisor / 2)? / divisor;
        quotient.checked_add(extra)?
    } else {
        let neg_shift = u32::try_from(exp2.checked_neg()?).ok()?;
        if neg_shift >= 128 {
            return Some(0);
        }
        if neg_shift <= 107 {
            let full_div = divisor << neg_shift;
            scaled_num.saturating_add(full_div / 2) / full_div
        } else {
            let pre_shift = neg_shift - 64;
            let shrunk = scaled_num >> pre_shift;
            let full_div = divisor << 64;
            shrunk.saturating_add(full_div / 2) / full_div
        }
    };
    u64::try_from(ms_u128).ok()
}

/// Returns true when `relative_path` ends with an ASCII case-insensitive extension from `allowed`.
fn has_ascii_extension_in(relative_path: &str, allowed: &[&str]) -> bool {
    let file_name = extract_relative_file_name(relative_path);
    let (_, extension) = split_file_name_stem_extension(file_name);
    if extension.is_empty() || !extension.is_ascii() {
        return false;
    }
    allowed
        .iter()
        .any(|known| known.eq_ignore_ascii_case(extension))
}

/// Extracts an embedded XMP packet from an ISO BMFF / `QuickTime` container (`MP4`, `M4V`, `MOV`)
/// by scanning top-level Adobe `uuid` XMP boxes and `QuickTime` `moov -> udta -> XMP_` atoms.
fn extract_isobmff_xmp(bytes: &[u8]) -> Result<ExtractedImageXmp, ImageXmpError> {
    let mut boxes_scanned: usize = 0;
    scan_isobmff_box_range(bytes, 0, bytes.len(), 0, &mut boxes_scanned)
}

/// Parses one ISO BMFF box header inside `bytes[offset..limit]`, returning
/// `(box_type, payload_start, box_end)` or `None` when truncated/malformed.
fn parse_isobmff_box_header(
    bytes: &[u8],
    offset: usize,
    limit: usize,
) -> Option<([u8; 4], usize, usize)> {
    let header = bytes.get(offset..offset.checked_add(8)?)?;
    if offset.checked_add(8)? > limit {
        return None;
    }
    let raw_size = u32::from_be_bytes([header[0], header[1], header[2], header[3]]);
    let box_type = [header[4], header[5], header[6], header[7]];
    let (header_len, box_end) = match raw_size {
        0 => (8_usize, limit),
        1 => {
            let ext_end = offset.checked_add(16)?;
            if ext_end > limit {
                return None;
            }
            let ext = bytes.get(offset + 8..ext_end)?;
            let large_size = u64::from_be_bytes([
                ext[0], ext[1], ext[2], ext[3], ext[4], ext[5], ext[6], ext[7],
            ]);
            if large_size < 16 {
                return None;
            }
            let extended_len = usize::try_from(large_size).ok()?;
            let end = offset.checked_add(extended_len)?;
            (16_usize, end)
        }
        size if size >= 8 => {
            let end = offset.checked_add(size as usize)?;
            (8_usize, end)
        }
        _ => return None,
    };
    if box_end > limit || box_end <= offset {
        return None;
    }
    let payload_start = offset.checked_add(header_len)?;
    if payload_start > box_end {
        return None;
    }
    Some((box_type, payload_start, box_end))
}

/// Walks ISO BMFF boxes within `bytes[start..limit]` up to depth 2 (`root` -> `moov` -> `udta`).
fn scan_isobmff_box_range(
    bytes: &[u8],
    start: usize,
    limit: usize,
    depth: u8,
    boxes_scanned: &mut usize,
) -> Result<ExtractedImageXmp, ImageXmpError> {
    let mut offset = start;
    while offset < limit {
        *boxes_scanned = boxes_scanned.saturating_add(1);
        if *boxes_scanned > MAX_IMAGE_CONTAINER_SCAN_CHUNKS {
            return Err(ImageXmpError::TooManyChunks);
        }
        let Some((box_type, payload_start, box_end)) =
            parse_isobmff_box_header(bytes, offset, limit)
        else {
            break;
        };
        let payload = &bytes[payload_start..box_end];

        if (depth == 0 || depth == 2) && &box_type == b"uuid" {
            if let Some(xmp_slice) = payload.strip_prefix(&ISO_BMFF_XMP_UUID) {
                let trimmed = trim_trailing_nuls(xmp_slice);
                if trimmed.len() > MAX_XMP_PACKET_BYTES {
                    return Err(ImageXmpError::Xmp(XmpError::PacketTooLarge));
                }
                if !trimmed.is_empty() {
                    return Ok(ExtractedImageXmp::RawXml(trimmed.to_vec()));
                }
            }
        } else if depth == 0 && &box_type == b"moov" {
            let nested = scan_isobmff_box_range(bytes, payload_start, box_end, 1, boxes_scanned)?;
            if nested != ExtractedImageXmp::None {
                return Ok(nested);
            }
        } else if depth == 1 && &box_type == b"udta" {
            let nested = scan_isobmff_box_range(bytes, payload_start, box_end, 2, boxes_scanned)?;
            if nested != ExtractedImageXmp::None {
                return Ok(nested);
            }
        } else if depth == 2 && &box_type == b"XMP_" {
            let trimmed = trim_trailing_nuls(payload);
            if trimmed.len() > MAX_XMP_PACKET_BYTES {
                return Err(ImageXmpError::Xmp(XmpError::PacketTooLarge));
            }
            if !trimmed.is_empty() {
                return Ok(ExtractedImageXmp::RawXml(trimmed.to_vec()));
            }
        }

        offset = box_end;
    }
    Ok(ExtractedImageXmp::None)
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

/// Returns true when leading bytes represent a UTF-8 SVG document (including DOCTYPE-prefixed SVG),
/// safely handling multi-byte UTF-8 sequences split across the 4096-byte inspection prefix.
fn looks_like_svg(bytes: &[u8]) -> bool {
    let prefix_len = bytes.len().min(4096);
    let prefix = match std::str::from_utf8(&bytes[..prefix_len]) {
        Ok(valid) => valid,
        Err(error) if error.error_len().is_none() && prefix_len < bytes.len() => {
            let Ok(valid) = std::str::from_utf8(&bytes[..error.valid_up_to()]) else {
                return false;
            };
            valid
        }
        Err(_) => return false,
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

/// Skips optional UTF-8 BOM, ASCII whitespace, XML processing instructions (`<?...?>`), and XML
/// comments (`<!--...-->`) before matching the root `<svg` tag on a valid XML tag boundary.
fn find_svg_root_tag_start(text: &str) -> Option<usize> {
    let mut cursor: usize = if text.starts_with('\u{FEFF}') { 3 } else { 0 };
    let mut preamble_items: usize = 0;

    while cursor < text.len() {
        let rest = text.get(cursor..)?;
        let ws_len = rest
            .as_bytes()
            .iter()
            .take_while(|byte| byte.is_ascii_whitespace())
            .count();
        cursor += ws_len;
        let rest = text.get(cursor..)?;
        if rest.starts_with("<?") {
            preamble_items = preamble_items.saturating_add(1);
            if preamble_items > MAX_IMAGE_CONTAINER_SCAN_CHUNKS {
                return None;
            }
            let end_rel = rest.find("?>")?;
            cursor += end_rel + 2;
            continue;
        }
        if rest.starts_with("<!--") {
            preamble_items = preamble_items.saturating_add(1);
            if preamble_items > MAX_IMAGE_CONTAINER_SCAN_CHUNKS {
                return None;
            }
            let end_rel = rest.find("-->")?;
            cursor += end_rel + 3;
            continue;
        }
        if rest.starts_with("<svg")
            && rest
                .as_bytes()
                .get(4)
                .is_some_and(|&next| next.is_ascii_whitespace() || matches!(next, b'>' | b'/'))
        {
            return Some(cursor);
        }
        return None;
    }
    None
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

    let Some(svg_start) = find_svg_root_tag_start(&cleaned) else {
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

    fn make_isobmff_box(box_type: [u8; 4], payload: &[u8]) -> Vec<u8> {
        let size = u32::try_from(8 + payload.len()).expect("box size");
        let mut out = Vec::with_capacity(8 + payload.len());
        out.extend_from_slice(&size.to_be_bytes());
        out.extend_from_slice(&box_type);
        out.extend_from_slice(payload);
        out
    }

    fn make_isobmff_large_box(box_type: [u8; 4], payload: &[u8]) -> Vec<u8> {
        let size = u64::try_from(16 + payload.len()).expect("large box size");
        let mut out = Vec::with_capacity(16 + payload.len());
        out.extend_from_slice(&1_u32.to_be_bytes());
        out.extend_from_slice(&box_type);
        out.extend_from_slice(&size.to_be_bytes());
        out.extend_from_slice(payload);
        out
    }

    #[test]
    fn isobmff_extracts_adobe_uuid_and_quicktime_udta_xmp_and_rejects_splice() {
        let packet = render_canonical_xmp_packet(&["Videos/Travel/Alps".to_owned()])
            .expect("render")
            .expect("packet");

        // 1. Standard MP4 with ftyp + mdat + 32-bit uuid XMP box.
        let mut uuid_payload = Vec::with_capacity(16 + packet.len());
        uuid_payload.extend_from_slice(&ISO_BMFF_XMP_UUID);
        uuid_payload.extend_from_slice(&packet);
        let mut mp4 = Vec::new();
        mp4.extend_from_slice(&make_isobmff_box(*b"ftyp", b"isom\x00\x00\x02\x00isommp41"));
        mp4.extend_from_slice(&make_isobmff_box(*b"mdat", &[0xAA; 32]));
        mp4.extend_from_slice(&make_isobmff_box(*b"uuid", &uuid_payload));

        assert_eq!(detect_image_xmp_container(&mp4), ImageXmpContainer::IsoBmff);
        let extracted_xml = match extract_embedded_xmp(&mp4).expect("extract mp4 uuid xmp") {
            ExtractedImageXmp::RawXml(xml) => Some(xml),
            _ => None,
        }
        .expect("expected RawXml from MP4 uuid box");
        assert_eq!(
            extract_tags_from_xmp_bytes(&extracted_xml)
                .expect("parse mp4 xmp")
                .tags,
            vec!["Videos/Travel/Alps".to_owned()]
        );
        assert_eq!(
            splice_embedded_xmp(&mp4, Some(&packet)),
            Err(ImageXmpError::UnsupportedContainer)
        );

        // 2. 64-bit largesize box (size == 1) carrying Adobe XMP UUID.
        let mut mp4_large = Vec::new();
        mp4_large.extend_from_slice(&make_isobmff_box(*b"ftyp", b"mp42\x00\x00\x00\x00mp42isom"));
        mp4_large.extend_from_slice(&make_isobmff_large_box(*b"uuid", &uuid_payload));
        let extracted_large = match extract_embedded_xmp(&mp4_large).expect("extract large uuid") {
            ExtractedImageXmp::RawXml(xml) => Some(xml),
            _ => None,
        }
        .expect("expected RawXml from 64-bit uuid box");
        assert_eq!(
            extract_tags_from_xmp_bytes(&extracted_large)
                .expect("parse large xmp")
                .tags,
            vec!["Videos/Travel/Alps".to_owned()]
        );

        // 3. QuickTime MOV with moov -> udta -> XMP_ atom.
        let xmp_atom = make_isobmff_box(*b"XMP_", &packet);
        let udta = make_isobmff_box(*b"udta", &xmp_atom);
        let moov = make_isobmff_box(*b"moov", &udta);
        let mut quicktime_bytes = Vec::new();
        quicktime_bytes.extend_from_slice(&make_isobmff_box(*b"ftyp", b"qt  \x00\x00\x02\x00qt  "));
        quicktime_bytes.extend_from_slice(&moov);
        let extracted_mov =
            match extract_embedded_xmp(&quicktime_bytes).expect("extract mov udta xmp") {
                ExtractedImageXmp::RawXml(xml) => Some(xml),
                _ => None,
            }
            .expect("expected RawXml from QuickTime moov/udta/XMP_");
        assert_eq!(
            extract_tags_from_xmp_bytes(&extracted_mov)
                .expect("parse mov xmp")
                .tags,
            vec!["Videos/Travel/Alps".to_owned()]
        );
    }

    #[test]
    fn isobmff_rejects_oversized_xmp_and_handles_corrupt_or_excessive_boxes_safely() {
        let oversized_xml = vec![b' '; MAX_XMP_PACKET_BYTES + 1];
        let mut uuid_payload = Vec::with_capacity(16 + oversized_xml.len());
        uuid_payload.extend_from_slice(&ISO_BMFF_XMP_UUID);
        uuid_payload.extend_from_slice(&oversized_xml);
        let mut mp4 = Vec::new();
        mp4.extend_from_slice(&make_isobmff_box(*b"ftyp", b"isom\x00\x00\x02\x00isommp41"));
        mp4.extend_from_slice(&make_isobmff_box(*b"uuid", &uuid_payload));
        assert_eq!(
            extract_embedded_xmp(&mp4),
            Err(ImageXmpError::Xmp(XmpError::PacketTooLarge))
        );

        // Corrupt box with size < 8 (size == 4) stops cleanly without infinite loop.
        let mut corrupt = Vec::new();
        corrupt.extend_from_slice(&make_isobmff_box(*b"ftyp", b"isom\x00\x00\x02\x00isommp41"));
        corrupt.extend_from_slice(&[0, 0, 0, 4, b'f', b'r', b'e', b'e']);
        assert_eq!(extract_embedded_xmp(&corrupt), Ok(ExtractedImageXmp::None));

        // Excessive empty free boxes hit MAX_IMAGE_CONTAINER_SCAN_CHUNKS cleanly.
        let mut too_many = Vec::new();
        too_many.extend_from_slice(&make_isobmff_box(*b"ftyp", b"isom\x00\x00\x02\x00isommp41"));
        for _ in 0..=MAX_IMAGE_CONTAINER_SCAN_CHUNKS {
            too_many.extend_from_slice(&make_isobmff_box(*b"free", &[]));
        }
        assert_eq!(
            extract_embedded_xmp(&too_many),
            Err(ImageXmpError::TooManyChunks)
        );
    }

    #[test]
    fn video_sidecar_pairing_resolves_preferred_fallback_and_cross_media_ambiguity() {
        assert!(is_taggable_video_path("clips/demo.MP4"));
        assert!(is_taggable_video_path("clips/demo.webm"));
        assert!(is_taggable_video_path("clips/demo.mov"));
        assert!(is_taggable_video_path("clips/demo.m4v"));
        assert!(is_taggable_video_path("clips/demo.ogv"));
        assert!(is_taggable_video_path("clips/demo.mkv"));
        assert!(!is_taggable_video_path("assets/photo.png"));
        assert!(is_taggable_media_path("clips/demo.mp4"));
        assert!(is_taggable_media_path("assets/photo.png"));

        assert_eq!(
            fallback_xmp_sidecar_path("clips/demo.mp4"),
            Some("clips/demo.xmp".to_owned())
        );
        assert_eq!(
            resolve_paired_media_for_xmp("clips/demo.mp4.xmp", |p| p == "clips/demo.mp4"),
            Some("clips/demo.mp4".to_owned())
        );
        assert_eq!(
            resolve_paired_media_for_xmp("clips/demo.xmp", |p| p == "clips/demo.webm"),
            Some("clips/demo.webm".to_owned())
        );
        // Cross-media stem collision (photo.jpg + photo.mp4) makes fallback photo.xmp ambiguous.
        assert_eq!(
            resolve_paired_media_for_xmp("clips/demo.xmp", |p| {
                p == "clips/demo.jpg" || p == "clips/demo.mp4"
            }),
            None
        );
        // Preferred sidecar photo.mp4.xmp still resolves unambiguously even when photo.jpg exists.
        assert_eq!(
            resolve_paired_media_for_xmp("clips/demo.mp4.xmp", |p| {
                p == "clips/demo.jpg" || p == "clips/demo.mp4"
            }),
            Some("clips/demo.mp4".to_owned())
        );

        // Uppercase camera/video extensions resolve unambiguously while suppressing conflicts.
        assert_eq!(
            resolve_paired_media_for_xmp("camera/IMG_0001.xmp", |p| p == "camera/IMG_0001.JPG"),
            Some("camera/IMG_0001.JPG".to_owned())
        );
        assert_eq!(
            resolve_paired_media_for_xmp("clips/CLIP_0001.xmp", |p| p == "clips/CLIP_0001.MP4"),
            Some("clips/CLIP_0001.MP4".to_owned())
        );
        assert_eq!(
            resolve_paired_media_for_xmp("camera/IMG_0001.xmp", |p| {
                p == "camera/IMG_0001.JPG" || p == "camera/IMG_0001.MP4"
            }),
            None
        );
    }

    #[test]
    fn svg_detection_handles_4096_utf8_boundary_and_splice_skips_preamble_comments_and_pis() {
        let mut svg_boundary = String::from("<svg xmlns=\"http://www.w3.org/2000/svg\"><text>");
        while svg_boundary.len() < 4095 {
            svg_boundary.push('a');
        }
        // Push a 3-byte UTF-8 character (`€`, bytes 4095..4098) crossing the 4096-byte prefix cap.
        svg_boundary.push('\u{20AC}');
        svg_boundary.push_str("</text></svg>");
        assert_eq!(
            detect_image_xmp_container(svg_boundary.as_bytes()),
            ImageXmpContainer::Svg
        );

        let svg_with_preamble = "\u{FEFF}<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
            <!-- exported by <svg-editor> with <svg> sample -->\n\
            <?xml-stylesheet type=\"text/css\" href=\"style.css\"?>\n\
            <svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 10 10\"><rect/></svg>";
        let packet = render_canonical_xmp_packet(&["Graphics/Icons".to_owned()])
            .expect("render")
            .expect("packet");
        let patched =
            splice_embedded_xmp(svg_with_preamble.as_bytes(), Some(&packet)).expect("splice");
        let patched_str = std::str::from_utf8(&patched).expect("utf8");
        assert!(
            patched_str.contains("<!-- exported by <svg-editor> with <svg> sample -->"),
            "comment containing <svg> must stay untouched: {patched_str}"
        );
        let root_svg_pos = patched_str
            .find("<svg xmlns=")
            .expect("root svg tag present");
        let metadata_pos = patched_str.find("<metadata>").expect("metadata present");
        assert!(
            metadata_pos > root_svg_pos,
            "metadata must be inserted after the real root <svg> tag"
        );
        let xml = match extract_embedded_xmp(&patched).expect("extract") {
            ExtractedImageXmp::RawXml(xml) => Some(xml),
            _ => None,
        }
        .expect("expected RawXml");
        assert_eq!(
            extract_tags_from_xmp_bytes(&xml).expect("parse").tags,
            vec!["Graphics/Icons".to_owned()]
        );
    }

    #[test]
    fn isobmff_excludes_avif_brands_trims_trailing_nuls_and_reads_moov_udta_uuid() {
        for brand in [b"avif", b"avis", b"mif1"] {
            let mut ftyp_payload = Vec::new();
            ftyp_payload.extend_from_slice(brand);
            ftyp_payload.extend_from_slice(&[0, 0, 0, 0]);
            ftyp_payload.extend_from_slice(b"miaf");
            let avif_bytes = make_isobmff_box(*b"ftyp", &ftyp_payload);
            assert!(
                !looks_like_isobmff(&avif_bytes),
                "brand `{brand:?}` must not be misclassified as ISO BMFF video"
            );
            assert_eq!(
                detect_image_xmp_container(&avif_bytes),
                ImageXmpContainer::Unsupported
            );
        }

        // Compatible brand `avif` inside generic `ftyp` must also be excluded.
        let compat_avif = make_isobmff_box(*b"ftyp", b"heic\x00\x00\x00\x00mif1avif");
        assert!(!looks_like_isobmff(&compat_avif));

        let packet = render_canonical_xmp_packet(&["Clips/Outdoor".to_owned()])
            .expect("render")
            .expect("packet");

        // Top-level uuid with trailing NUL padding must trim cleanly and parse without MalformedXml.
        let mut padded_uuid = Vec::with_capacity(16 + packet.len() + 4);
        padded_uuid.extend_from_slice(&ISO_BMFF_XMP_UUID);
        padded_uuid.extend_from_slice(&packet);
        padded_uuid.extend_from_slice(&[0, 0, 0, 0]);
        let mut mp4 = make_isobmff_box(*b"ftyp", b"isom\x00\x00\x02\x00isommp41");
        mp4.extend_from_slice(&make_isobmff_box(*b"uuid", &padded_uuid));
        let xml = match extract_embedded_xmp(&mp4).expect("extract padded uuid") {
            ExtractedImageXmp::RawXml(xml) => Some(xml),
            _ => None,
        }
        .expect("expected RawXml");
        assert_eq!(
            extract_tags_from_xmp_bytes(&xml).expect("parse").tags,
            vec!["Clips/Outdoor".to_owned()]
        );

        // Nested moov -> udta -> uuid with trailing NUL padding must also extract cleanly.
        let udta_uuid = make_isobmff_box(*b"uuid", &padded_uuid);
        let udta = make_isobmff_box(*b"udta", &udta_uuid);
        let moov = make_isobmff_box(*b"moov", &udta);
        let mut nested_mp4 = make_isobmff_box(*b"ftyp", b"mp42\x00\x00\x00\x00mp42isom");
        nested_mp4.extend_from_slice(&moov);
        let nested_xml = match extract_embedded_xmp(&nested_mp4).expect("extract moov udta uuid") {
            ExtractedImageXmp::RawXml(xml) => Some(xml),
            _ => None,
        }
        .expect("expected RawXml from moov/udta/uuid");
        assert_eq!(
            extract_tags_from_xmp_bytes(&nested_xml)
                .expect("parse")
                .tags,
            vec!["Clips/Outdoor".to_owned()]
        );
    }

    #[test]
    fn streaming_isobmff_header_and_moov_video_header_parse_v0_v1_and_eof_boxes() {
        // 1. Streaming box header: 32-bit, 64-bit largesize, EOF size==0, and invalid sizes.
        let regular_hdr = [0, 0, 0, 32, b'm', b'o', b'o', b'v'];
        assert_eq!(
            parse_isobmff_box_header_streaming(&regular_hdr, 100),
            Some(IsoBmffBoxStep {
                box_type: *b"moov",
                header_len: 8,
                payload_len: 24,
            })
        );
        let mut large_hdr = vec![0, 0, 0, 1, b'm', b'd', b'a', b't'];
        large_hdr.extend_from_slice(&5_000_000_016_u64.to_be_bytes());
        assert_eq!(
            parse_isobmff_box_header_streaming(&large_hdr, 6_000_000_000),
            Some(IsoBmffBoxStep {
                box_type: *b"mdat",
                header_len: 16,
                payload_len: 5_000_000_000,
            })
        );
        let eof_hdr = [0, 0, 0, 0, b'm', b'd', b'a', b't'];
        assert_eq!(
            parse_isobmff_box_header_streaming(&eof_hdr, 4096),
            Some(IsoBmffBoxStep {
                box_type: *b"mdat",
                header_len: 8,
                payload_len: 4088,
            })
        );
        assert_eq!(
            parse_isobmff_box_header_streaming(&[0, 0, 0, 4, b'f', b'r', b'e', b'e'], 64),
            None
        );

        // 2. moov with v0 mvhd (timescale 1000, duration 12500 -> 12500 ms), audio trak (0x0),
        //    and video trak (1920x1080 in 16.16 fixed-point).
        let mut mvhd_v0 = vec![0_u8; 20];
        mvhd_v0[12..16].copy_from_slice(&1000_u32.to_be_bytes());
        mvhd_v0[16..20].copy_from_slice(&12_500_u32.to_be_bytes());

        let audio_tkhd = vec![0_u8; 84];
        let audio_trak = make_isobmff_box(*b"trak", &make_isobmff_box(*b"tkhd", &audio_tkhd));

        let mut video_tkhd = vec![0_u8; 84];
        video_tkhd[76..78].copy_from_slice(&1920_u16.to_be_bytes());
        video_tkhd[80..82].copy_from_slice(&1080_u16.to_be_bytes());
        let video_trak = make_isobmff_box(*b"trak", &make_isobmff_box(*b"tkhd", &video_tkhd));

        let mut moov_v0 = Vec::new();
        moov_v0.extend_from_slice(&make_isobmff_box(*b"mvhd", &mvhd_v0));
        moov_v0.extend_from_slice(&audio_trak);
        moov_v0.extend_from_slice(&video_trak);
        assert_eq!(
            inspect_moov_video_header(&moov_v0),
            Some(VideoHeaderMetadata {
                duration_ms: Some(12_500),
                height: Some(1080),
                width: Some(1920),
            })
        );

        // 3. moov with v1 64-bit mvhd (timescale 90000, duration 270000 -> 3000 ms) + v1 tkhd (3840x2160).
        let mut mvhd_v1 = vec![0_u8; 32];
        mvhd_v1[0] = 1;
        mvhd_v1[20..24].copy_from_slice(&90_000_u32.to_be_bytes());
        mvhd_v1[24..32].copy_from_slice(&270_000_u64.to_be_bytes());

        let mut tkhd_v1 = vec![0_u8; 96];
        tkhd_v1[0] = 1;
        tkhd_v1[88..90].copy_from_slice(&3840_u16.to_be_bytes());
        tkhd_v1[92..94].copy_from_slice(&2160_u16.to_be_bytes());

        let mut moov_v1 = Vec::new();
        moov_v1.extend_from_slice(&make_isobmff_box(*b"mvhd", &mvhd_v1));
        moov_v1.extend_from_slice(&make_isobmff_box(
            *b"trak",
            &make_isobmff_box(*b"tkhd", &tkhd_v1),
        ));
        assert_eq!(
            inspect_moov_video_header(&moov_v1),
            Some(VideoHeaderMetadata {
                duration_ms: Some(3_000),
                height: Some(2160),
                width: Some(3840),
            })
        );
    }

    fn ebml_vint_size(len: usize) -> Vec<u8> {
        if len < 0x7F {
            let byte = u8::try_from(len).unwrap_or(0) | 0x80;
            vec![byte]
        } else {
            let val = u16::try_from(len).unwrap_or(0) | 0x4000;
            val.to_be_bytes().to_vec()
        }
    }

    fn ebml_element(id: &[u8], payload: &[u8]) -> Vec<u8> {
        let mut out = Vec::with_capacity(id.len() + 2 + payload.len());
        out.extend_from_slice(id);
        out.extend_from_slice(&ebml_vint_size(payload.len()));
        out.extend_from_slice(payload);
        out
    }

    #[test]
    fn ebml_video_header_parses_webm_duration_and_video_pixel_dimensions() {
        let ebml_header = ebml_element(&EBML_MAGIC_ID, &[0x42, 0x82, 0x84, b'w', b'e', b'b', b'm']);

        let mut info_payload = Vec::new();
        // TimestampScale = 1_000_000 ns (1 ms)
        info_payload.extend_from_slice(&ebml_element(
            &[0x2A, 0xD7, 0xB1],
            &1_000_000_u32.to_be_bytes(),
        ));
        // Duration = 8450.0 ticks (8450 ms) as IEEE-754 f64
        info_payload.extend_from_slice(&ebml_element(&[0x44, 0x89], &8450.0_f64.to_be_bytes()));
        let info_el = ebml_element(&[0x15, 0x49, 0xA9, 0x66], &info_payload);

        // Audio track entry (TrackType = 2) before video track entry (TrackType = 1)
        let audio_entry = ebml_element(&[0xAE], &ebml_element(&[0x83], &[2]));

        let mut video_payload = Vec::new();
        video_payload.extend_from_slice(&ebml_element(&[0xB0], &1280_u16.to_be_bytes()));
        video_payload.extend_from_slice(&ebml_element(&[0xBA], &720_u16.to_be_bytes()));
        let mut video_track_payload = Vec::new();
        video_track_payload.extend_from_slice(&ebml_element(&[0x83], &[1]));
        video_track_payload.extend_from_slice(&ebml_element(&[0xE0], &video_payload));
        let video_entry = ebml_element(&[0xAE], &video_track_payload);

        let mut tracks_payload = Vec::new();
        tracks_payload.extend_from_slice(&audio_entry);
        tracks_payload.extend_from_slice(&video_entry);
        let tracks_el = ebml_element(&[0x16, 0x54, 0xAE, 0x6B], &tracks_payload);

        // Segment with unknown/streaming size (0x01FFFFFFFFFFFFFF)
        let mut webm = Vec::new();
        webm.extend_from_slice(&ebml_header);
        webm.extend_from_slice(&[0x18, 0x53, 0x80, 0x67]);
        webm.extend_from_slice(&[0x01, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF]);
        webm.extend_from_slice(&info_el);
        webm.extend_from_slice(&tracks_el);

        assert_eq!(
            inspect_ebml_video_header(&webm),
            Some(VideoHeaderMetadata {
                duration_ms: Some(8_450),
                height: Some(720),
                width: Some(1280),
            })
        );
        assert_eq!(inspect_ebml_video_header(b"not-ebml"), None);
    }
}
