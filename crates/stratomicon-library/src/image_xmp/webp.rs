// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Lossless WebP RIFF `XMP ` chunk extraction and `VP8X`-upgrading container splicing.

use crate::image_xmp::types::{ExtractedImageXmp, ImageXmpError, MAX_IMAGE_CONTAINER_SCAN_CHUNKS};
use crate::xmp::{XmpError, MAX_XMP_PACKET_BYTES};

/// Extracts an embedded `XMP ` chunk from WebP RIFF bytes.
pub(super) fn extract_webp_xmp(bytes: &[u8]) -> Result<ExtractedImageXmp, ImageXmpError> {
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
pub(super) fn splice_webp_xmp(
    bytes: &[u8],
    xmp_packet: Option<&[u8]>,
) -> Result<Vec<u8>, ImageXmpError> {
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

#[cfg(test)]
mod tests {
    use crate::image_xmp::{extract_embedded_xmp, splice_embedded_xmp};
    use crate::thumbnail::inspect_image_header;
    use crate::xmp::{extract_tags_from_xmp_bytes, render_canonical_xmp_packet};

    use super::*;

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
}
