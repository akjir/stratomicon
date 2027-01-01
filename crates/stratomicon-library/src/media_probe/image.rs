// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure header inspection for raster and vector image containers (`PNG`/`APNG`, `JPEG`, `WebP`,
//! `GIF`, `BMP`, `ICO`, and bounded `SVG`).

use crate::media_probe::types::{MediaProbeImageInfo, MediaProbeKind, MediaProbeReport};

/// Maximum leading byte span inspected for GIF multi-frame animation and transparency detection.
const MAX_GIF_SCAN_BYTES: usize = 64 * 1024;

/// Maximum leading byte span scanned for JPEG SOF markers.
const MAX_JPEG_SCAN_BYTES: usize = 64 * 1024;

/// Maximum leading byte span scanned when matching a root `<svg` opening element.
const MAX_SVG_PREFIX_SCAN_BYTES: usize = 8 * 1024;

/// Canonical 8-byte PNG signature.
const PNG_SIGNATURE: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];

/// Attempts to recognize and probe a non-ISOBMFF raster or vector image container.
///
/// Returns `true` when `bytes` matched a known image signature and populated `report`.
pub(crate) fn try_probe_image_bytes(bytes: &[u8], report: &mut MediaProbeReport) -> bool {
    if bytes.starts_with(&PNG_SIGNATURE) {
        probe_png(bytes, report);
        return true;
    }
    if bytes.len() >= 2 && bytes[0] == 0xFF && bytes[1] == 0xD8 {
        probe_jpeg(bytes, report);
        return true;
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        probe_webp(bytes, report);
        return true;
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        probe_gif(bytes, report);
        return true;
    }
    if bytes.len() >= 26 && &bytes[0..2] == b"BM" && probe_bmp(bytes, report) {
        return true;
    }
    if bytes.len() >= 6 && bytes[0..4] == [0x00, 0x00, 0x01, 0x00] {
        probe_ico(bytes, report);
        return true;
    }
    try_probe_svg(bytes, report)
}

/// Inspects a BMP (`BM`) header (`BITMAPCOREHEADER` or `BITMAPINFOHEADER`).
fn probe_bmp(bytes: &[u8], report: &mut MediaProbeReport) -> bool {
    let dib_size = u32::from_le_bytes([bytes[14], bytes[15], bytes[16], bytes[17]]);
    if !matches!(dib_size, 12 | 40 | 52 | 56 | 108 | 124) {
        return false;
    }
    report.set_container("bmp");
    report.detected_mime = Some("image/bmp".to_owned());
    report.media_kind = MediaProbeKind::Image;

    let (width, height, bit_depth, compression) = if dib_size == 12 {
        let raw_w = u32::from(u16::from_le_bytes([bytes[18], bytes[19]]));
        let raw_h = u32::from(u16::from_le_bytes([bytes[20], bytes[21]]));
        let bpp = u16::from_le_bytes([bytes[24], bytes[25]]);
        (raw_w, raw_h, bpp, "Uncompressed")
    } else if bytes.len() >= 34 {
        let raw_w = i32::from_le_bytes([bytes[18], bytes[19], bytes[20], bytes[21]]);
        let raw_h = i32::from_le_bytes([bytes[22], bytes[23], bytes[24], bytes[25]]);
        let bpp = u16::from_le_bytes([bytes[28], bytes[29]]);
        let comp_code = u32::from_le_bytes([bytes[30], bytes[31], bytes[32], bytes[33]]);
        let comp_name = match comp_code {
            0 => "Uncompressed",
            1 => "RLE8",
            2 => "RLE4",
            3 => "Bitfields",
            _ => "BMP Compressed",
        };
        if raw_w <= 0 || raw_h == 0 {
            report.push_issue("corrupt_container_structure");
            return true;
        }
        (raw_w.unsigned_abs(), raw_h.unsigned_abs(), bpp, comp_name)
    } else {
        report.push_issue("truncated_header");
        return true;
    };

    let color_space = match bit_depth {
        1 | 4 | 8 => "Indexed",
        32 => "RGBA",
        _ => "RGB",
    };
    report.image = Some(MediaProbeImageInfo {
        animated: false,
        bit_depth: u8::try_from(bit_depth).ok().filter(|&bits| bits > 0),
        color_space: Some(color_space.to_owned()),
        compression: Some(compression.to_owned()),
        format: "bmp".to_owned(),
        frame_count_hint: None,
        has_alpha: Some(bit_depth == 32),
        height: (height > 0).then_some(height),
        width: (width > 0).then_some(width),
    });
    true
}

/// Inspects a GIF (`GIF87a` / `GIF89a`) header for dimensions, bit depth, alpha, and animation.
fn probe_gif(bytes: &[u8], report: &mut MediaProbeReport) {
    report.set_container("gif");
    report.container_brand = Some(if bytes.starts_with(b"GIF89a") {
        "gif89a".to_owned()
    } else {
        "gif87a".to_owned()
    });
    report.detected_mime = Some("image/gif".to_owned());
    report.media_kind = MediaProbeKind::Image;

    if bytes.len() < 13 {
        report.push_issue("truncated_header");
        return;
    }
    let width = u32::from(u16::from_le_bytes([bytes[6], bytes[7]]));
    let height = u32::from(u16::from_le_bytes([bytes[8], bytes[9]]));
    let packed = bytes[10];
    let color_bits = ((packed >> 4) & 0x07).saturating_add(1);
    let mut cursor: usize = 13;
    if (packed & 0x80) != 0 {
        let entries = 1_usize << (usize::from(packed & 0x07) + 1);
        if let Some(after_gct) = entries
            .checked_mul(3)
            .and_then(|size| cursor.checked_add(size))
        {
            cursor = after_gct;
        }
    }

    let scan_limit = bytes.len().min(MAX_GIF_SCAN_BYTES);
    let mut frame_count: u32 = 0;
    let mut has_transparency = false;

    while cursor < scan_limit {
        match bytes[cursor] {
            0x2C => {
                frame_count = frame_count.saturating_add(1);
                let Some(desc_end) = cursor.checked_add(10) else {
                    break;
                };
                if desc_end > scan_limit {
                    break;
                }
                let local_packed = bytes[cursor + 9];
                cursor = desc_end;
                if (local_packed & 0x80) != 0 {
                    let entries = 1_usize << (usize::from(local_packed & 0x07) + 1);
                    let Some(after_lct) = entries
                        .checked_mul(3)
                        .and_then(|size| cursor.checked_add(size))
                    else {
                        break;
                    };
                    cursor = after_lct;
                }
                let Some(after_min) = cursor.checked_add(1) else {
                    break;
                };
                let Some(after_blocks) = skip_gif_sub_blocks(bytes, after_min, scan_limit) else {
                    break;
                };
                cursor = after_blocks;
            }
            0x21 => {
                // Graphic Control Extension (0xF9) byte 3 bit 0 declares transparent color index.
                if bytes.get(cursor + 1) == Some(&0xF9)
                    && bytes.get(cursor + 2) == Some(&0x04)
                    && bytes
                        .get(cursor + 3)
                        .is_some_and(|&flags| (flags & 0x01) != 0)
                {
                    has_transparency = true;
                }
                let Some(after_header) = cursor.checked_add(2) else {
                    break;
                };
                let Some(after_blocks) = skip_gif_sub_blocks(bytes, after_header, scan_limit)
                else {
                    break;
                };
                cursor = after_blocks;
            }
            _ => break,
        }
    }

    report.image = Some(MediaProbeImageInfo {
        animated: frame_count >= 2,
        bit_depth: Some(color_bits),
        color_space: Some("Indexed".to_owned()),
        compression: Some("LZW".to_owned()),
        format: "gif".to_owned(),
        frame_count_hint: (frame_count > 0).then_some(frame_count),
        has_alpha: Some(has_transparency),
        height: (height > 0).then_some(height),
        width: (width > 0).then_some(width),
    });
}

/// Inspects a Windows ICO (`00 00 01 00`) directory for entry count and largest dimensions.
fn probe_ico(bytes: &[u8], report: &mut MediaProbeReport) {
    report.set_container("ico");
    report.detected_mime = Some("image/x-icon".to_owned());
    report.media_kind = MediaProbeKind::Image;

    let entry_count = usize::from(u16::from_le_bytes([bytes[4], bytes[5]]));
    if entry_count == 0 {
        report.push_issue("corrupt_container_structure");
        return;
    }
    let mut best_area: u64 = 0;
    let mut best_width: Option<u32> = None;
    let mut best_height: Option<u32> = None;
    let mut best_bpp: Option<u8> = None;
    let max_entries = entry_count.min(64);

    for index in 0..max_entries {
        let entry_start = 6 + index * 16;
        let Some(entry) = bytes.get(entry_start..entry_start + 16) else {
            break;
        };
        let width = if entry[0] == 0 {
            256_u32
        } else {
            u32::from(entry[0])
        };
        let height = if entry[1] == 0 {
            256_u32
        } else {
            u32::from(entry[1])
        };
        let bpp = u16::from_le_bytes([entry[6], entry[7]]);
        let area = u64::from(width) * u64::from(height);
        if area >= best_area {
            best_area = area;
            best_width = Some(width);
            best_height = Some(height);
            best_bpp = u8::try_from(bpp).ok().filter(|&bits| bits > 0);
        }
    }

    report.image = Some(MediaProbeImageInfo {
        animated: false,
        bit_depth: best_bpp,
        color_space: Some("RGBA".to_owned()),
        compression: Some("ICO".to_owned()),
        format: "ico".to_owned(),
        frame_count_hint: u32::try_from(entry_count).ok(),
        has_alpha: Some(true),
        height: best_height,
        width: best_width,
    });
}

/// Inspects a JPEG stream for its first Start-Of-Frame marker (`SOF0`/`SOF2`/etc.).
fn probe_jpeg(bytes: &[u8], report: &mut MediaProbeReport) {
    report.set_container("jpeg");
    report.detected_mime = Some("image/jpeg".to_owned());
    report.media_kind = MediaProbeKind::Image;

    let scan_limit = bytes.len().min(MAX_JPEG_SCAN_BYTES);
    let mut cursor: usize = 2;

    while cursor.saturating_add(1) < scan_limit {
        while cursor < scan_limit && bytes[cursor] != 0xFF {
            cursor += 1;
        }
        while cursor < scan_limit && bytes[cursor] == 0xFF {
            cursor += 1;
        }
        if cursor >= scan_limit {
            break;
        }
        let marker = bytes[cursor];
        cursor += 1;
        if marker == 0xD9 || marker == 0xDA {
            break;
        }
        if matches!(marker, 0x01 | 0xD0..=0xD8) {
            continue;
        }
        let Some(len_slice) = bytes.get(cursor..cursor.saturating_add(2)) else {
            report.push_issue("truncated_header");
            return;
        };
        let segment_len = usize::from(u16::from_be_bytes([len_slice[0], len_slice[1]]));
        if segment_len < 2 {
            report.push_issue("corrupt_container_structure");
            return;
        }
        let is_sof = matches!(
            marker,
            0xC0..=0xC3 | 0xC5..=0xC7 | 0xC9..=0xCB | 0xCD..=0xCF
        );
        if is_sof {
            let Some(sof) = bytes.get(cursor + 2..cursor + 8) else {
                report.push_issue("truncated_header");
                return;
            };
            let precision = sof[0];
            let height = u32::from(u16::from_be_bytes([sof[1], sof[2]]));
            let width = u32::from(u16::from_be_bytes([sof[3], sof[4]]));
            let components = sof[5];
            let compression = match marker {
                0xC0 => "Baseline JPEG",
                0xC1 | 0xC9 => "Extended Sequential JPEG",
                0xC2 | 0xCA => "Progressive JPEG",
                0xC3 | 0xC7 | 0xCB | 0xCF => "Lossless JPEG",
                _ => "JPEG",
            };
            let color_space = match components {
                1 => "Grayscale",
                3 => "YCbCr",
                4 => "CMYK",
                _ => "Unknown",
            };
            report.image = Some(MediaProbeImageInfo {
                animated: false,
                bit_depth: (precision > 0).then_some(precision),
                color_space: Some(color_space.to_owned()),
                compression: Some(compression.to_owned()),
                format: "jpeg".to_owned(),
                frame_count_hint: None,
                has_alpha: Some(false),
                height: (height > 0).then_some(height),
                width: (width > 0).then_some(width),
            });
            return;
        }
        let Some(next_cursor) = cursor.checked_add(segment_len) else {
            break;
        };
        cursor = next_cursor;
    }

    report.push_issue("truncated_header");
}

/// Inspects a PNG / APNG header (`IHDR`, `tRNS`, `acTL`) for dimensions, color space, alpha, and frames.
fn probe_png(bytes: &[u8], report: &mut MediaProbeReport) {
    report.set_container("png");
    report.detected_mime = Some("image/png".to_owned());
    report.media_kind = MediaProbeKind::Image;

    if bytes.len() < 33 || &bytes[12..16] != b"IHDR" {
        report.push_issue("truncated_header");
        return;
    }
    let ihdr_len = u32::from_be_bytes([bytes[8], bytes[9], bytes[10], bytes[11]]);
    if ihdr_len != 13 {
        report.push_issue("corrupt_container_structure");
        return;
    }
    let width = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
    let height = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
    let bit_depth = bytes[24];
    let color_type = bytes[25];
    let (color_space, mut has_alpha) = match color_type {
        0 => ("Grayscale", false),
        2 => ("RGB", false),
        3 => ("Indexed", false),
        4 => ("Grayscale+Alpha", true),
        6 => ("RGBA", true),
        _ => ("Unknown", false),
    };

    let mut animated = false;
    let mut frame_count_hint: Option<u32> = None;
    let mut offset: usize = 33;
    let mut chunks_scanned: usize = 1;

    while offset.saturating_add(12) <= bytes.len() && chunks_scanned < 64 {
        chunks_scanned += 1;
        let Ok(chunk_len) = usize::try_from(u32::from_be_bytes([
            bytes[offset],
            bytes[offset + 1],
            bytes[offset + 2],
            bytes[offset + 3],
        ])) else {
            break;
        };
        let chunk_type = &bytes[offset + 4..offset + 8];
        if chunk_type == b"tRNS" {
            has_alpha = true;
        } else if chunk_type == b"acTL" && chunk_len == 8 {
            if let Some(frames_slice) = bytes.get(offset + 8..offset + 12) {
                let frame_count = u32::from_be_bytes([
                    frames_slice[0],
                    frames_slice[1],
                    frames_slice[2],
                    frames_slice[3],
                ]);
                if frame_count > 1 {
                    animated = true;
                    frame_count_hint = Some(frame_count);
                }
            }
        } else if chunk_type == b"IDAT" || chunk_type == b"IEND" {
            break;
        }
        let Some(next_offset) = offset
            .checked_add(12)
            .and_then(|after_hdr| after_hdr.checked_add(chunk_len))
        else {
            break;
        };
        offset = next_offset;
    }

    report.image = Some(MediaProbeImageInfo {
        animated,
        bit_depth: (bit_depth > 0).then_some(bit_depth),
        color_space: Some(color_space.to_owned()),
        compression: Some("Deflate".to_owned()),
        format: "png".to_owned(),
        frame_count_hint,
        has_alpha: Some(has_alpha),
        height: (height > 0).then_some(height),
        width: (width > 0).then_some(width),
    });
}

/// Inspects a WebP container (`VP8 `, `VP8L`, `VP8X`) for dimensions, compression, alpha, and animation.
fn probe_webp(bytes: &[u8], report: &mut MediaProbeReport) {
    report.set_container("webp");
    report.detected_mime = Some("image/webp".to_owned());
    report.media_kind = MediaProbeKind::Image;

    if bytes.len() < 30 {
        report.push_issue("truncated_header");
        return;
    }
    let chunk_id = &bytes[12..16];
    let info = if chunk_id == b"VP8X" {
        let flags = bytes[20];
        let animated = (flags & 0x02) != 0;
        let has_alpha = (flags & 0x10) != 0;
        let width = u32::from_le_bytes([bytes[24], bytes[25], bytes[26], 0]).saturating_add(1);
        let height = u32::from_le_bytes([bytes[27], bytes[28], bytes[29], 0]).saturating_add(1);
        MediaProbeImageInfo {
            animated,
            bit_depth: Some(8),
            color_space: Some(if has_alpha { "RGBA" } else { "RGB" }.to_owned()),
            compression: Some("WebP Extended".to_owned()),
            format: "webp".to_owned(),
            frame_count_hint: None,
            has_alpha: Some(has_alpha),
            height: Some(height),
            width: Some(width),
        }
    } else if chunk_id == b"VP8L" && bytes[20] == 0x2F {
        let packed = u32::from_le_bytes([bytes[21], bytes[22], bytes[23], bytes[24]]);
        let width = (packed & 0x3FFF).saturating_add(1);
        let height = ((packed >> 14) & 0x3FFF).saturating_add(1);
        let has_alpha = ((packed >> 28) & 0x01) != 0;
        MediaProbeImageInfo {
            animated: false,
            bit_depth: Some(8),
            color_space: Some(if has_alpha { "RGBA" } else { "RGB" }.to_owned()),
            compression: Some("VP8L Lossless".to_owned()),
            format: "webp".to_owned(),
            frame_count_hint: None,
            has_alpha: Some(has_alpha),
            height: Some(height),
            width: Some(width),
        }
    } else if chunk_id == b"VP8 " && bytes[23] == 0x9D && bytes[24] == 0x01 && bytes[25] == 0x2A {
        let width = u32::from(u16::from_le_bytes([bytes[26], bytes[27]]) & 0x3FFF);
        let height = u32::from(u16::from_le_bytes([bytes[28], bytes[29]]) & 0x3FFF);
        MediaProbeImageInfo {
            animated: false,
            bit_depth: Some(8),
            color_space: Some("YCbCr".to_owned()),
            compression: Some("VP8 Lossy".to_owned()),
            format: "webp".to_owned(),
            frame_count_hint: None,
            has_alpha: Some(false),
            height: (height > 0).then_some(height),
            width: (width > 0).then_some(width),
        }
    } else {
        report.push_issue("corrupt_container_structure");
        return;
    };
    report.image = Some(info);
}

/// Attempts bounded text inspection for an `<svg ...>` root tag without expanding XML entities.
fn try_probe_svg(bytes: &[u8], report: &mut MediaProbeReport) -> bool {
    let prefix_len = bytes.len().min(MAX_SVG_PREFIX_SCAN_BYTES);
    let prefix = &bytes[..prefix_len];
    if prefix.contains(&0) {
        return false;
    }
    let Ok(text) = std::str::from_utf8(prefix) else {
        return false;
    };
    let trimmed = text.strip_prefix('\u{FEFF}').unwrap_or(text).trim_start();
    if !trimmed.starts_with('<') {
        return false;
    }

    let Some(svg_start) = find_svg_opening_tag(trimmed) else {
        return false;
    };
    let rest = &trimmed[svg_start..];
    let tag_end = rest.find('>').unwrap_or(rest.len());
    let opening_tag = &rest[..tag_end];

    let (mut width, mut height) = parse_svg_viewbox(opening_tag).unwrap_or((None, None));
    if let Some(attr_w) = parse_svg_numeric_attr(opening_tag, "width") {
        width = Some(attr_w);
    }
    if let Some(attr_h) = parse_svg_numeric_attr(opening_tag, "height") {
        height = Some(attr_h);
    }

    report.set_container("svg");
    report.detected_mime = Some("image/svg+xml".to_owned());
    report.media_kind = MediaProbeKind::Image;
    report.image = Some(MediaProbeImageInfo {
        animated: false,
        bit_depth: None,
        color_space: Some("Vector".to_owned()),
        compression: Some("SVG XML".to_owned()),
        format: "svg".to_owned(),
        frame_count_hint: None,
        has_alpha: Some(true),
        height,
        width,
    });
    true
}

/// Locates the root `<svg` tag while skipping XML prolog declarations, comments, and `DOCTYPE`.
fn find_svg_opening_tag(text: &str) -> Option<usize> {
    let mut cursor: usize = 0;
    let mut skipped_blocks: usize = 0;
    while cursor < text.len() && skipped_blocks < 32 {
        skipped_blocks += 1;
        let slice = &text[cursor..];
        let trimmed = slice.trim_start();
        cursor = text.len() - trimmed.len();
        if trimmed.starts_with("<?") {
            let end = trimmed.find("?>")?;
            cursor += end + 2;
        } else if trimmed.starts_with("<!--") {
            let end = trimmed.find("-->")?;
            cursor += end + 3;
        } else if trimmed.len() >= 9 && trimmed[..9].eq_ignore_ascii_case("<!doctype") {
            let end = trimmed.find('>')?;
            cursor += end + 1;
        } else if trimmed.len() >= 4 && trimmed[..4].eq_ignore_ascii_case("<svg") {
            let next_char = trimmed.as_bytes().get(4).copied();
            if matches!(next_char, Some(b' ' | b'\t' | b'\r' | b'\n' | b'>' | b'/')) {
                return Some(cursor);
            }
            return None;
        } else {
            return None;
        }
    }
    None
}

/// Extracts an integer pixel dimension from an attribute like `width="1200"` or `width="1200px"`.
fn parse_svg_numeric_attr(tag: &str, attr_name: &str) -> Option<u32> {
    let value = extract_svg_attr_value(tag, attr_name)?;
    let trimmed = value
        .trim()
        .strip_suffix("px")
        .unwrap_or(value.trim())
        .trim();
    if trimmed.is_empty() || trimmed.ends_with('%') {
        return None;
    }
    parse_positive_decimal_u32(trimmed)
}

/// Extracts `(width, height)` from a `viewBox="minX minY width height"` attribute.
fn parse_svg_viewbox(tag: &str) -> Option<(Option<u32>, Option<u32>)> {
    let raw = extract_svg_attr_value(tag, "viewBox")?;
    let mut tokens = raw
        .split(|ch: char| ch.is_ascii_whitespace() || ch == ',')
        .filter(|part| !part.is_empty());
    let _min_x = tokens.next()?;
    let _min_y = tokens.next()?;
    let width = parse_positive_decimal_u32(tokens.next()?);
    let height = parse_positive_decimal_u32(tokens.next()?);
    Some((width, height))
}

/// Finds a quoted attribute value by exact ASCII name inside an SVG opening tag.
fn extract_svg_attr_value<'a>(tag: &'a str, target_name: &str) -> Option<&'a str> {
    let bytes = tag.as_bytes();
    let name_bytes = target_name.as_bytes();
    let mut cursor: usize = 0;

    while cursor < bytes.len() {
        while cursor < bytes.len() && !bytes[cursor].is_ascii_whitespace() {
            cursor += 1;
        }
        while cursor < bytes.len() && bytes[cursor].is_ascii_whitespace() {
            cursor += 1;
        }
        let attr_start = cursor;
        while cursor < bytes.len()
            && !bytes[cursor].is_ascii_whitespace()
            && bytes[cursor] != b'='
            && bytes[cursor] != b'>'
        {
            cursor += 1;
        }
        let attr_slice = &bytes[attr_start..cursor];
        while cursor < bytes.len() && bytes[cursor].is_ascii_whitespace() {
            cursor += 1;
        }
        if bytes.get(cursor) != Some(&b'=') {
            continue;
        }
        cursor += 1;
        while cursor < bytes.len() && bytes[cursor].is_ascii_whitespace() {
            cursor += 1;
        }
        let &quote = bytes.get(cursor)?;
        if quote != b'"' && quote != b'\'' {
            continue;
        }
        cursor += 1;
        let val_start = cursor;
        while cursor < bytes.len() && bytes[cursor] != quote {
            cursor += 1;
        }
        let val_end = cursor;
        if cursor < bytes.len() {
            cursor += 1;
        }
        if attr_slice.eq_ignore_ascii_case(name_bytes) {
            return tag.get(val_start..val_end);
        }
    }
    None
}

/// Parses a positive integer or decimal string (truncating optional fractional digits) into `u32`.
fn parse_positive_decimal_u32(raw: &str) -> Option<u32> {
    let integer_part = raw.split('.').next().unwrap_or("");
    if integer_part.is_empty() || !integer_part.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    integer_part.parse::<u32>().ok().filter(|&value| value > 0)
}

/// Skips a chain of GIF data sub-blocks terminated by a `0x00` length byte.
fn skip_gif_sub_blocks(bytes: &[u8], mut cursor: usize, limit: usize) -> Option<usize> {
    while cursor < limit {
        let block_len = usize::from(bytes[cursor]);
        cursor = cursor.checked_add(1)?;
        if block_len == 0 {
            return Some(cursor);
        }
        cursor = cursor.checked_add(block_len)?;
        if cursor > limit {
            return None;
        }
    }
    None
}
