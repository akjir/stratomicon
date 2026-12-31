// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Lossless JPEG `APP1` embedded XMP extraction and splicing without decoding scan data.

use crate::image_xmp::types::{ExtractedImageXmp, ImageXmpError, MAX_IMAGE_CONTAINER_SCAN_CHUNKS};
use crate::xmp::{XmpError, MAX_XMP_PACKET_BYTES};

/// Maximum XMP payload size permitted inside a standard single-segment JPEG `APP1` marker
/// (`65_533 - 29` bytes excluding the 2-byte length and 29-byte Adobe XAP header).
pub const MAX_JPEG_APP1_XMP_BYTES: usize = 65_533 - JPEG_XMP_HEADER.len();

/// Extended XMP JPEG `APP1` namespace header (multi-segment XMP that cannot be safely truncated).
const JPEG_EXTENDED_XMP_HEADER: &[u8] = b"http://ns.adobe.com/xmp/extension/\0";

/// Standard JPEG `APP1` XMP namespace header (`29` bytes including NUL terminator).
const JPEG_XMP_HEADER: &[u8] = b"http://ns.adobe.com/xap/1.0/\0";

/// Extracts an embedded XMP packet from a JPEG `APP1` segment.
pub(super) fn extract_jpeg_xmp(bytes: &[u8]) -> Result<ExtractedImageXmp, ImageXmpError> {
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
pub(super) fn splice_jpeg_xmp(
    bytes: &[u8],
    xmp_packet: Option<&[u8]>,
) -> Result<Vec<u8>, ImageXmpError> {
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

#[cfg(test)]
mod tests {
    use crate::image_xmp::{extract_embedded_xmp, splice_embedded_xmp};
    use crate::thumbnail::inspect_image_header;
    use crate::xmp::{extract_tags_from_xmp_bytes, render_canonical_xmp_packet};

    use super::*;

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
    fn jpeg_extended_xmp_rejects_truncating_splice() {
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
