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

/// Outcome of sniffing a bounded UTF-8 XML/HTML prefix (`<= 8 KiB`) for SVG or active HTML.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum SvgSniffKind {
    /// Input is an SVG containing a forbidden `<!DOCTYPE` or `<!ENTITY` declaration.
    ForbiddenXmlConstruct,
    /// Input begins with active HTML (`<!DOCTYPE html`, `<html`, `<script`).
    HtmlOrScript,
    /// Input does not represent an SVG or active HTML document.
    NotSvg,
    /// Input begins with a clean `<svg` root opening tag.
    Svg,
}

/// Outcome of scanning an XML prolog for a root `<svg` opening element.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum SvgPrologOutcome {
    /// Input is an SVG containing a forbidden `<!DOCTYPE` or `<!ENTITY` declaration.
    ForbiddenXmlConstruct,
    /// Input begins with active HTML (`<!DOCTYPE html`, `<html`, `<script`).
    HtmlOrScript,
    /// Input does not represent an SVG root document.
    NotSvg,
    /// Found a safe `<svg` opening tag at this UTF-8 byte offset within the trimmed prefix.
    SvgStart(usize),
}

/// Classifies a bounded UTF-8 leading prefix (`<= 8 KiB`, skipping BOM, XML PIs, and comments)
/// as clean `<svg`, forbidden-XML SVG, active HTML/script, or non-markup.
#[must_use]
pub(crate) fn sniff_svg_or_html_prefix(bytes: &[u8]) -> SvgSniffKind {
    let Some(trimmed) = decode_bounded_xml_prefix(bytes) else {
        return SvgSniffKind::NotSvg;
    };
    match find_svg_opening_tag(trimmed) {
        SvgPrologOutcome::SvgStart(start) => {
            if contains_forbidden_xml_construct_ascii(&trimmed.as_bytes()[start..]) {
                SvgSniffKind::ForbiddenXmlConstruct
            } else {
                SvgSniffKind::Svg
            }
        }
        SvgPrologOutcome::ForbiddenXmlConstruct => SvgSniffKind::ForbiddenXmlConstruct,
        SvgPrologOutcome::HtmlOrScript => SvgSniffKind::HtmlOrScript,
        SvgPrologOutcome::NotSvg => SvgSniffKind::NotSvg,
    }
}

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
    if bytes.len() >= 6 && bytes[0..4] == [0x00, 0x00, 0x01, 0x00] && probe_ico(bytes, report) {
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
fn probe_ico(bytes: &[u8], report: &mut MediaProbeReport) -> bool {
    let entry_count = usize::from(u16::from_le_bytes([bytes[4], bytes[5]]));
    if entry_count == 0 || entry_count > 256 || bytes.get(9).is_some_and(|&reserved| reserved != 0)
    {
        return false;
    }
    report.set_container("ico");
    report.detected_mime = Some("image/x-icon".to_owned());
    report.media_kind = MediaProbeKind::Image;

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
    true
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
    if width == 0 || height == 0 {
        report.push_issue("corrupt_container_structure");
        return;
    }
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

/// Decodes a bounded UTF-8 prefix (`<= MAX_SVG_PREFIX_SCAN_BYTES`), stripping an optional UTF-8 BOM
/// and leading whitespace, returning `None` for NUL bytes, invalid UTF-8, or non-tag text.
fn decode_bounded_xml_prefix(bytes: &[u8]) -> Option<&str> {
    let prefix_len = bytes.len().min(MAX_SVG_PREFIX_SCAN_BYTES);
    let prefix = &bytes[..prefix_len];
    if prefix.contains(&0) {
        return None;
    }
    let text = match std::str::from_utf8(prefix) {
        Ok(valid) => valid,
        Err(error) if error.error_len().is_none() && prefix_len < bytes.len() => {
            let valid_prefix = prefix.get(..error.valid_up_to())?;
            std::str::from_utf8(valid_prefix).ok()?
        }
        Err(_) => return None,
    };
    let trimmed = text.strip_prefix('\u{FEFF}').unwrap_or(text).trim_start();
    trimmed.starts_with('<').then_some(trimmed)
}

/// Attempts bounded text inspection for an `<svg ...>` root tag without expanding XML entities.
fn try_probe_svg(bytes: &[u8], report: &mut MediaProbeReport) -> bool {
    let Some(trimmed) = decode_bounded_xml_prefix(bytes) else {
        return false;
    };

    let svg_start = match find_svg_opening_tag(trimmed) {
        SvgPrologOutcome::NotSvg | SvgPrologOutcome::HtmlOrScript => return false,
        SvgPrologOutcome::ForbiddenXmlConstruct => {
            report.set_container("svg");
            report.detected_mime = Some("image/svg+xml".to_owned());
            report.media_kind = MediaProbeKind::Image;
            report.image = None;
            report.push_issue("forbidden_xml_construct");
            return true;
        }
        SvgPrologOutcome::SvgStart(start) => start,
    };
    let rest = &trimmed[svg_start..];
    if contains_forbidden_xml_construct_ascii(rest.as_bytes()) {
        report.set_container("svg");
        report.detected_mime = Some("image/svg+xml".to_owned());
        report.media_kind = MediaProbeKind::Image;
        report.image = None;
        report.push_issue("forbidden_xml_construct");
        return true;
    }
    let tag_end = find_xml_tag_end(rest).unwrap_or(rest.len());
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

/// Returns true when `bytes` contains an ASCII case-insensitive `<!DOCTYPE` or `<!ENTITY` token.
fn contains_forbidden_xml_construct_ascii(bytes: &[u8]) -> bool {
    bytes
        .windows(9)
        .any(|window| window.eq_ignore_ascii_case(b"<!doctype"))
        || bytes
            .windows(8)
            .any(|window| window.eq_ignore_ascii_case(b"<!entity"))
}

/// Locates the root `<svg` tag while skipping XML prolog declarations and comments, rejecting
/// SVGs that declare `<!DOCTYPE` or `<!ENTITY`.
fn find_svg_opening_tag(text: &str) -> SvgPrologOutcome {
    let mut cursor: usize = 0;
    let mut skipped_blocks: usize = 0;
    let mut saw_forbidden_xml = false;
    let mut doctype_targets_svg = false;
    let mut saw_html = false;
    while cursor < text.len() && skipped_blocks < 32 {
        skipped_blocks += 1;
        let Some(slice) = text.get(cursor..) else {
            break;
        };
        let trimmed = slice.trim_start();
        cursor = text.len() - trimmed.len();
        let trimmed_bytes = trimmed.as_bytes();
        if trimmed_bytes.starts_with(b"<?") {
            let Some(end) = trimmed.get(2..).and_then(|rest| rest.find("?>")) else {
                break;
            };
            cursor += 2 + end + 2;
        } else if trimmed_bytes.starts_with(b"<!--") {
            let Some(end) = trimmed.get(4..).and_then(|rest| rest.find("-->")) else {
                break;
            };
            cursor += 4 + end + 3;
        } else if trimmed_bytes
            .get(..9)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case(b"<!doctype"))
        {
            saw_forbidden_xml = true;
            let (close_offset, targets_svg, targets_html) = skip_xml_doctype(trimmed);
            doctype_targets_svg |= targets_svg;
            saw_html |= targets_html;
            let Some(end) = close_offset else {
                return if doctype_targets_svg {
                    SvgPrologOutcome::ForbiddenXmlConstruct
                } else if saw_html {
                    SvgPrologOutcome::HtmlOrScript
                } else {
                    SvgPrologOutcome::NotSvg
                };
            };
            cursor += end;
        } else if trimmed_bytes
            .get(..8)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case(b"<!entity"))
        {
            saw_forbidden_xml = true;
            let Some(end) = find_xml_tag_end(trimmed) else {
                break;
            };
            cursor += end + 1;
        } else if trimmed_bytes
            .get(..4)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case(b"<svg"))
        {
            let next_char = trimmed_bytes.get(4).copied();
            if matches!(next_char, Some(b' ' | b'\t' | b'\r' | b'\n' | b'>' | b'/')) {
                return if saw_forbidden_xml {
                    SvgPrologOutcome::ForbiddenXmlConstruct
                } else {
                    SvgPrologOutcome::SvgStart(cursor)
                };
            }
            return SvgPrologOutcome::NotSvg;
        } else if is_html_or_script_opening_tag(trimmed_bytes) {
            return SvgPrologOutcome::HtmlOrScript;
        } else {
            return if doctype_targets_svg {
                SvgPrologOutcome::ForbiddenXmlConstruct
            } else if saw_html {
                SvgPrologOutcome::HtmlOrScript
            } else {
                SvgPrologOutcome::NotSvg
            };
        }
    }
    if doctype_targets_svg {
        SvgPrologOutcome::ForbiddenXmlConstruct
    } else if saw_html {
        SvgPrologOutcome::HtmlOrScript
    } else {
        SvgPrologOutcome::NotSvg
    }
}

/// Returns true when `trimmed_bytes` begins with an active `<html` or `<script` opening tag.
fn is_html_or_script_opening_tag(trimmed_bytes: &[u8]) -> bool {
    let matches_tag = |tag: &[u8]| {
        trimmed_bytes
            .get(..tag.len())
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case(tag))
            && matches!(
                trimmed_bytes.get(tag.len()).copied(),
                Some(b' ' | b'\t' | b'\r' | b'\n' | b'>' | b'/')
            )
    };
    matches_tag(b"<html") || matches_tag(b"<script")
}

/// Finds the byte offset of the closing `>` of an XML tag while ignoring `>` inside quotes.
fn find_xml_tag_end(slice: &str) -> Option<usize> {
    let mut active_quote: Option<u8> = None;
    for (index, &byte) in slice.as_bytes().iter().enumerate() {
        if let Some(quote) = active_quote {
            if byte == quote {
                active_quote = None;
            }
        } else if byte == b'"' || byte == b'\'' {
            active_quote = Some(byte);
        } else if byte == b'>' {
            return Some(index);
        }
    }
    None
}

/// Scans past a `<!DOCTYPE ...>` declaration (including any `[...]` internal subset), returning
/// `(byte_len_including_close, targets_svg_root, targets_html_root)`.
fn skip_xml_doctype(trimmed: &str) -> (Option<usize>, bool, bool) {
    let bytes = trimmed.as_bytes();
    let after_keyword = bytes.get(9..).unwrap_or_default();
    let mut name_start = 0;
    while name_start < after_keyword.len() && after_keyword[name_start].is_ascii_whitespace() {
        name_start += 1;
    }
    let name_tail = after_keyword.get(name_start..).unwrap_or_default();
    let targets_svg = name_tail.get(..3).is_some_and(|prefix| {
        prefix.eq_ignore_ascii_case(b"svg")
            && matches!(
                name_tail.get(3).copied(),
                None | Some(b' ' | b'\t' | b'\r' | b'\n' | b'[' | b'>')
            )
    });
    let targets_html = name_tail.get(..4).is_some_and(|prefix| {
        prefix.eq_ignore_ascii_case(b"html")
            && matches!(
                name_tail.get(4).copied(),
                None | Some(b' ' | b'\t' | b'\r' | b'\n' | b'[' | b'>')
            )
    });

    let mut active_quote: Option<u8> = None;
    let mut bracket_depth: usize = 0;
    for (index, &byte) in bytes.iter().enumerate().skip(9) {
        if let Some(quote) = active_quote {
            if byte == quote {
                active_quote = None;
            }
        } else if byte == b'"' || byte == b'\'' {
            active_quote = Some(byte);
        } else if byte == b'[' {
            bracket_depth = bracket_depth.saturating_add(1);
        } else if byte == b']' {
            bracket_depth = bracket_depth.saturating_sub(1);
        } else if byte == b'>' && bracket_depth == 0 {
            return (Some(index + 1), targets_svg, targets_html);
        }
    }
    (None, targets_svg, targets_html)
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

#[cfg(test)]
mod tests {
    use crate::media_probe::probe_media_bytes;

    use super::*;

    #[test]
    fn svg_probe_handles_multibyte_utf8_prefix_boundaries_without_panicking() {
        let four_byte_boundary = b"<a\xE2\x82\xAC>";
        let report_short = probe_media_bytes(
            four_byte_boundary,
            u64::try_from(four_byte_boundary.len()).expect("len fits u64"),
            ".svg",
            "image/svg+xml",
        );
        assert!(report_short
            .issues
            .iter()
            .any(|issue| issue == "unrecognized_container"));

        let nine_byte_boundary = b"<123456\xE2\x82\xAC";
        let report_nine = probe_media_bytes(
            nine_byte_boundary,
            u64::try_from(nine_byte_boundary.len()).expect("len fits u64"),
            ".svg",
            "image/svg+xml",
        );
        assert!(report_nine
            .issues
            .iter()
            .any(|issue| issue == "unrecognized_container"));
    }

    #[test]
    fn svg_probe_handles_split_utf8_sequence_across_8kib_prefix_boundary() {
        let header = b"<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"640\" height=\"480\"><!--";
        let pad_len = MAX_SVG_PREFIX_SCAN_BYTES - header.len() - 2;
        let mut svg = Vec::with_capacity(MAX_SVG_PREFIX_SCAN_BYTES + 32);
        svg.extend_from_slice(header);
        svg.resize(header.len() + pad_len, b'x');
        // 3-byte UTF-8 sequence '€' starts at byte 8190 and spans across the 8192-byte prefix cut.
        svg.extend_from_slice("€--></svg>".as_bytes());
        assert_eq!(svg[MAX_SVG_PREFIX_SCAN_BYTES - 2], 0xE2);
        assert_eq!(svg[MAX_SVG_PREFIX_SCAN_BYTES - 1], 0x82);
        assert_eq!(svg[MAX_SVG_PREFIX_SCAN_BYTES], 0xAC);

        let report = probe_media_bytes(
            &svg,
            u64::try_from(svg.len()).expect("len fits u64"),
            ".svg",
            "image/svg+xml",
        );
        assert_eq!(report.container, "svg");
        let image = report.image.expect("svg image info");
        assert_eq!(image.width, Some(640));
        assert_eq!(image.height, Some(480));
    }

    #[test]
    fn svg_probe_scans_opening_tag_with_quote_aware_closing_bracket() {
        let svg = b"<svg data-expr=\"a > b\" title='x > y' width=\"320\" height=\"240\"></svg>";
        let report = probe_media_bytes(
            svg,
            u64::try_from(svg.len()).expect("len fits u64"),
            ".svg",
            "image/svg+xml",
        );
        let image = report.image.expect("svg image info");
        assert_eq!(image.width, Some(320));
        assert_eq!(image.height, Some(240));
    }

    #[test]
    fn svg_probe_rejects_doctype_and_entity_svgs_while_ignoring_html_doctype() {
        let doctype_svg = b"<!DOCTYPE svg PUBLIC \"-//W3C//DTD SVG 1.1//EN\" \"http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd\"><svg width=\"100\" height=\"100\"></svg>";
        let report_doctype = probe_media_bytes(
            doctype_svg,
            u64::try_from(doctype_svg.len()).expect("len fits u64"),
            ".svg",
            "image/svg+xml",
        );
        assert_eq!(report_doctype.container, "svg");
        assert!(report_doctype.image.is_none());
        assert!(report_doctype
            .issues
            .iter()
            .any(|issue| issue == "forbidden_xml_construct"));

        let entity_svg = b"<!DOCTYPE svg [ <!ENTITY xxe SYSTEM \"file:///etc/passwd\"> ]><svg width=\"100\" height=\"100\">&xxe;</svg>";
        let report_entity = probe_media_bytes(
            entity_svg,
            u64::try_from(entity_svg.len()).expect("len fits u64"),
            ".svg",
            "image/svg+xml",
        );
        assert_eq!(report_entity.container, "svg");
        assert!(report_entity.image.is_none());
        assert!(report_entity
            .issues
            .iter()
            .any(|issue| issue == "forbidden_xml_construct"));

        let html = b"<!doctype html><html><body>404</body></html>";
        let report_html = probe_media_bytes(
            html,
            u64::try_from(html.len()).expect("len fits u64"),
            ".html",
            "text/html",
        );
        assert!(report_html
            .issues
            .iter()
            .any(|issue| issue == "unrecognized_container"));
        assert!(!report_html
            .issues
            .iter()
            .any(|issue| issue == "forbidden_xml_construct"));
    }
}
