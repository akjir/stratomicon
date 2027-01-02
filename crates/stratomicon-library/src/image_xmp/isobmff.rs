// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Read-only ISO BMFF / `QuickTime` (`MP4`, `M4V`, `MOV`) box framing and embedded XMP
//! extraction (`uuid` and `moov -> udta -> XMP_` atoms).

use crate::image_xmp::types::{ExtractedImageXmp, ImageXmpError, MAX_IMAGE_CONTAINER_SCAN_CHUNKS};
use crate::media_probe::parse_isobmff_box_header;
use crate::xmp::{XmpError, MAX_XMP_PACKET_BYTES};

pub use crate::media_probe::{
    looks_like_isobmff, parse_isobmff_box_header_streaming, IsoBmffBoxStep,
};

/// Adobe XMP Specification Part 3 top-level ISO BMFF `uuid` box identifier (`BE7ACFCB-97A9-42E8-9C71-999491E3AFAC`).
pub const ISO_BMFF_XMP_UUID: [u8; 16] = [
    0xBE, 0x7A, 0xCF, 0xCB, 0x97, 0xA9, 0x42, 0xE8, 0x9C, 0x71, 0x99, 0x94, 0x91, 0xE3, 0xAF, 0xAC,
];

/// Extracts an embedded XMP packet from an ISO BMFF / `QuickTime` container (`MP4`, `M4V`, `MOV`, `3GP`)
/// by scanning top-level Adobe `uuid` XMP boxes and `QuickTime` `moov -> udta -> XMP_` atoms.
pub(super) fn extract_isobmff_xmp(bytes: &[u8]) -> Result<ExtractedImageXmp, ImageXmpError> {
    let mut boxes_scanned: usize = 0;
    scan_isobmff_box_range(bytes, 0, bytes.len(), 0, &mut boxes_scanned)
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

/// Trims trailing NUL (`0x00`) padding bytes commonly appended to ISO BMFF XMP payloads.
fn trim_trailing_nuls(bytes: &[u8]) -> &[u8] {
    let end = bytes
        .iter()
        .rposition(|&byte| byte != 0)
        .map_or(0, |index| index + 1);
    &bytes[..end]
}

#[cfg(test)]
mod tests {
    use crate::image_xmp::{
        detect_image_xmp_container, extract_embedded_xmp, splice_embedded_xmp, ImageXmpContainer,
    };
    use crate::xmp::{extract_tags_from_xmp_bytes, render_canonical_xmp_packet};

    use super::*;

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
}
