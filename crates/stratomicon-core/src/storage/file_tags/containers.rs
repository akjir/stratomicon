// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Bounded streaming container XMP extractors (`PNG`, `WebP`, `ISO BMFF`/`QuickTime`, `JPEG`,
//! `GIF`, `SVG`) skipping pixel and media streams without loading full files into memory.

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

use flate2::read::ZlibDecoder;
use stratomicon_library::{
    detect_image_xmp_container, extract_embedded_xmp, extract_tags_from_xmp_bytes,
    looks_like_isobmff, parse_png_itxt_xmp_chunk, ExtractedImageXmp, ImageXmpContainer,
    ISO_BMFF_XMP_UUID, MAX_IMAGE_CONTAINER_SCAN_CHUNKS, MAX_XMP_PACKET_BYTES,
};

use crate::fs_util::open_regular_file_nofollow;

/// Maximum leading bytes read when sniffing JPEG/GIF embedded XMP headers (`64 KiB`).
const HEADER_SNIFF_BYTES: usize = 64 * 1024;

/// Canonical 8-byte PNG signature used by the chunk-seeking reader.
const PNG_SIGNATURE: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];

/// Maximum bytes read when scanning an SVG file for embedded XMP (`256 KiB`).
const SVG_HEADER_SNIFF_BYTES: usize = 256 * 1024;

/// Extracts embedded XMP tags from a media file using streaming chunk seeking for PNG/WebP/ISO BMFF
/// and bounded header prefix reads for JPEG/GIF/SVG (never loading full multi-MB pixel streams).
pub(super) fn extract_embedded_image_tags_streaming(
    image_abs: &Path,
    image_rel: &str,
) -> Vec<String> {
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
        if !is_svg
            && !matches!(
                detect_image_xmp_container(&magic[..magic_len]),
                ImageXmpContainer::Jpeg | ImageXmpContainer::Gif
            )
        {
            return Vec::new();
        }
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

/// Inflates a compressed PNG `iTXt` zlib XMP payload enforcing [`MAX_XMP_PACKET_BYTES`] strictly.
pub(super) fn inflate_zlib_bounded(compressed: &[u8]) -> Option<Vec<u8>> {
    let decoder = ZlibDecoder::new(compressed);
    let mut out = Vec::new();
    let limit = u64::try_from(MAX_XMP_PACKET_BYTES.saturating_add(1)).unwrap_or(u64::MAX);
    decoder.take(limit).read_to_end(&mut out).ok()?;
    if out.len() > MAX_XMP_PACKET_BYTES {
        return None;
    }
    Some(out)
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

/// Seeks across ISO BMFF / `QuickTime` boxes (`MP4`, `M4V`, `MOV`) skipping `mdat` media payloads
/// to locate an Adobe top-level `uuid` XMP box or `QuickTime` `moov -> udta -> XMP_` atom without
/// reading multi-megabyte video frames into RAM.
fn seek_isobmff_xmp_box(file: &mut File, file_size: u64) -> ExtractedImageXmp {
    let mut boxes_scanned: usize = 0;
    seek_isobmff_range(file, 0, file_size, 0, &mut boxes_scanned)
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
            .and_then(|value| value.checked_add(chunk_len))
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
        let Some(data_end) = offset
            .checked_add(8)
            .and_then(|value| value.checked_add(chunk_len))
        else {
            break;
        };
        let Some(next_offset) = offset
            .checked_add(8)
            .and_then(|value| value.checked_add(padded_len))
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
