// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Lossless PNG `iTXt` embedded XMP chunk extraction and splicing without decoding pixel streams.

use crate::image_xmp::types::{ExtractedImageXmp, ImageXmpError, MAX_IMAGE_CONTAINER_SCAN_CHUNKS};
use crate::thumbnail::crc32_ieee;
use crate::xmp::{XmpError, MAX_XMP_PACKET_BYTES};

/// PNG `iTXt` chunk keyword identifying an embedded XMP packet (`XML:com.adobe.xmp`).
pub const PNG_XMP_ITXT_KEYWORD: &[u8] = b"XML:com.adobe.xmp";

/// Canonical 8-byte PNG signature.
pub(super) const PNG_SIGNATURE: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];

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

/// Extracts an embedded XMP `iTXt` chunk from PNG bytes (tolerant of truncated trailing pixel buffers).
pub(super) fn extract_png_xmp(bytes: &[u8]) -> Result<ExtractedImageXmp, ImageXmpError> {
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
pub(super) fn splice_png_xmp(
    bytes: &[u8],
    xmp_packet: Option<&[u8]>,
) -> Result<Vec<u8>, ImageXmpError> {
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

#[cfg(test)]
mod tests {
    use crate::image_xmp::{extract_embedded_xmp, splice_embedded_xmp};
    use crate::thumbnail::inspect_image_header;
    use crate::xmp::{extract_tags_from_xmp_bytes, render_canonical_xmp_packet};

    use super::*;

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
    fn png_compressed_itxt_returns_zlib_payload_for_core_inflation() {
        let mut compressed_itxt = PNG_XMP_ITXT_KEYWORD.to_vec();
        compressed_itxt.extend_from_slice(&[0, 1, 0, 0, 0, 0x78, 0x9C, 0x03, 0x00]);
        assert_eq!(
            parse_png_itxt_xmp_chunk(&compressed_itxt),
            Ok(ExtractedImageXmp::CompressedPngZlib(vec![
                0x78, 0x9C, 0x03, 0x00
            ]))
        );
    }
}
