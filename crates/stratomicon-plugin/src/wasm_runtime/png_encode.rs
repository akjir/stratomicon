// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Minimal zero-`unsafe` RGBA-to-PNG encoder backed by `flate2` for WASM `thumbnail_provider`
//! guests that return raw RGBA8888 pixel buffers instead of pre-encoded PNG bytes.

use std::io::Write;

use flate2::write::ZlibEncoder;
use flate2::Compression;
use stratomicon_library::{crc32_ieee, MAX_THUMBNAIL_BYTES, MAX_THUMBNAIL_OUTPUT_EDGE_PX};

use crate::error::PluginError;

/// Canonical 8-byte PNG signature.
const PNG_SIGNATURE: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];

/// Encodes bounded 8-bit RGBA pixels (`width * height * 4` bytes) into a canonical, metadata-free
/// PNG image verified against [`MAX_THUMBNAIL_OUTPUT_EDGE_PX`] and [`MAX_THUMBNAIL_BYTES`].
///
/// # Errors
///
/// Returns [`PluginError::WasmExecutionFailed`] when dimensions are zero/oversized, the pixel
/// buffer length does not match `width * height * 4`, or compression fails.
pub fn encode_rgba_to_png(width: u32, height: u32, rgba: &[u8]) -> Result<Vec<u8>, PluginError> {
    if width == 0
        || height == 0
        || width > MAX_THUMBNAIL_OUTPUT_EDGE_PX
        || height > MAX_THUMBNAIL_OUTPUT_EDGE_PX
    {
        return Err(PluginError::WasmExecutionFailed {
            reason: "thumbnail RGBA dimensions are zero or exceed allowed bounds".into(),
        });
    }
    let row_bytes = usize::try_from(width)
        .ok()
        .and_then(|value| value.checked_mul(4))
        .ok_or_else(|| PluginError::WasmExecutionFailed {
            reason: "thumbnail RGBA row stride overflow".into(),
        })?;
    let expected_len = usize::try_from(height)
        .ok()
        .and_then(|value| value.checked_mul(row_bytes))
        .ok_or_else(|| PluginError::WasmExecutionFailed {
            reason: "thumbnail RGBA buffer size overflow".into(),
        })?;
    if rgba.len() != expected_len {
        return Err(PluginError::WasmExecutionFailed {
            reason: "thumbnail RGBA buffer length does not match dimensions".into(),
        });
    }

    let raw_scanlines_len = usize::try_from(height)
        .ok()
        .and_then(|value| value.checked_mul(row_bytes.saturating_add(1)))
        .ok_or_else(|| PluginError::WasmExecutionFailed {
            reason: "thumbnail PNG scanline size overflow".into(),
        })?;
    let mut encoder = ZlibEncoder::new(
        Vec::with_capacity(raw_scanlines_len / 2),
        Compression::fast(),
    );
    for row in rgba.chunks_exact(row_bytes) {
        encoder
            .write_all(&[0_u8])
            .and_then(|()| encoder.write_all(row))
            .map_err(|_| PluginError::WasmExecutionFailed {
                reason: "failed to compress thumbnail RGBA scanlines".into(),
            })?;
    }
    let idat_payload = encoder
        .finish()
        .map_err(|_| PluginError::WasmExecutionFailed {
            reason: "failed to finalize thumbnail PNG stream".into(),
        })?;
    if idat_payload.len().saturating_add(64) > MAX_THUMBNAIL_BYTES {
        return Err(PluginError::WasmExecutionFailed {
            reason: "encoded thumbnail PNG exceeds maximum allowed byte size".into(),
        });
    }

    let mut ihdr = [0_u8; 13];
    ihdr[0..4].copy_from_slice(&width.to_be_bytes());
    ihdr[4..8].copy_from_slice(&height.to_be_bytes());
    ihdr[8] = 8;
    ihdr[9] = 6;

    let mut png = Vec::with_capacity(PNG_SIGNATURE.len() + 25 + 12 + idat_payload.len() + 12);
    png.extend_from_slice(&PNG_SIGNATURE);
    append_png_chunk(&mut png, *b"IHDR", &ihdr)?;
    append_png_chunk(&mut png, *b"IDAT", &idat_payload)?;
    append_png_chunk(&mut png, *b"IEND", &[])?;
    Ok(png)
}

/// Appends one length-prefixed PNG chunk with its IEEE CRC32 checksum to `output`.
fn append_png_chunk(
    output: &mut Vec<u8>,
    chunk_type: [u8; 4],
    data: &[u8],
) -> Result<(), PluginError> {
    let length = u32::try_from(data.len()).map_err(|_| PluginError::WasmExecutionFailed {
        reason: "PNG chunk exceeds u32 length bound".into(),
    })?;
    output.extend_from_slice(&length.to_be_bytes());
    let crc_start = output.len();
    output.extend_from_slice(&chunk_type);
    output.extend_from_slice(data);
    let crc = crc32_ieee(&output[crc_start..]);
    output.extend_from_slice(&crc.to_be_bytes());
    Ok(())
}

#[cfg(test)]
mod tests {
    use stratomicon_library::{sanitize_png_thumbnail, MAX_STANDARD_THUMBNAIL_BYTES};

    use super::*;

    #[test]
    fn encode_rgba_to_png_produces_sanitized_valid_png_and_rejects_bad_lengths() {
        let rgba = [
            255_u8, 0, 0, 255, 0, 255, 0, 128, 0, 0, 255, 255, 255, 255, 255, 0,
        ];
        let png = encode_rgba_to_png(2, 2, &rgba).expect("valid 2x2 RGBA must encode");
        let validated = sanitize_png_thumbnail(&png, MAX_STANDARD_THUMBNAIL_BYTES)
            .expect("encoded PNG must pass strict host sanitizer");
        assert_eq!((validated.width, validated.height), (2, 2));

        assert!(encode_rgba_to_png(0, 2, &[]).is_err());
        assert!(encode_rgba_to_png(2, 2, &[0_u8; 12]).is_err());
        assert!(encode_rgba_to_png(MAX_THUMBNAIL_OUTPUT_EDGE_PX + 1, 1, &[]).is_err());
    }
}
