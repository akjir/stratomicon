// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Minimal zero-`unsafe` RGBA-to-PNG encoder backed by `flate2` for WASM `thumbnail_provider`
//! guests that return raw RGBA8888 pixel buffers instead of pre-encoded PNG bytes.

use std::io::{Error as IoError, ErrorKind as IoErrorKind, Result as IoResult, Write};

use flate2::write::ZlibEncoder;
use flate2::Compression;
use stratomicon_library::{crc32_ieee, MAX_THUMBNAIL_BYTES, MAX_THUMBNAIL_OUTPUT_EDGE_PX};

use crate::error::PluginError;

/// Cap on initial zlib output buffer allocation so incompressible thumbnails grow incrementally.
const INITIAL_IDAT_CAPACITY_CAP_BYTES: usize = 64 * 1024;

/// Maximum compressed `IDAT` payload bytes that still fit inside [`MAX_THUMBNAIL_BYTES`] with
/// PNG signature, `IHDR`, `IDAT`, and `IEND` framing (`57 <= 64` bytes overhead).
const MAX_IDAT_PAYLOAD_BYTES: usize = MAX_THUMBNAIL_BYTES - 64;

/// Canonical 8-byte PNG signature.
const PNG_SIGNATURE: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];

/// Bounded [`Write`] sink capping compressed `IDAT` output at `max_bytes` so incompressible RGBA
/// buffers fail immediately without allocating more than [`MAX_THUMBNAIL_BYTES`].
struct BoundedVecWriter {
    buffer: Vec<u8>,
    max_bytes: usize,
}

impl BoundedVecWriter {
    /// Creates a bounded writer pre-sized to `min(initial_capacity, max_bytes)`.
    fn new(initial_capacity: usize, max_bytes: usize) -> Self {
        Self {
            buffer: Vec::with_capacity(initial_capacity.min(max_bytes)),
            max_bytes,
        }
    }

    /// Consumes this writer and returns its accumulated byte buffer.
    fn into_inner(self) -> Vec<u8> {
        self.buffer
    }
}

impl Write for BoundedVecWriter {
    fn write(&mut self, data: &[u8]) -> IoResult<usize> {
        let Some(new_len) = self.buffer.len().checked_add(data.len()) else {
            return Err(IoError::new(
                IoErrorKind::InvalidData,
                "encoded thumbnail PNG exceeds maximum allowed byte size",
            ));
        };
        if new_len > self.max_bytes {
            return Err(IoError::new(
                IoErrorKind::InvalidData,
                "encoded thumbnail PNG exceeds maximum allowed byte size",
            ));
        }
        if new_len > self.buffer.capacity() {
            let doubled = self.buffer.capacity().saturating_mul(2).max(new_len);
            let target_cap = doubled.min(self.max_bytes);
            self.buffer.reserve_exact(target_cap - self.buffer.len());
        }
        self.buffer.extend_from_slice(data);
        Ok(data.len())
    }

    fn flush(&mut self) -> IoResult<()> {
        Ok(())
    }
}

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
    let initial_capacity = (raw_scanlines_len / 4).min(INITIAL_IDAT_CAPACITY_CAP_BYTES);
    let mut encoder = ZlibEncoder::new(
        BoundedVecWriter::new(initial_capacity, MAX_IDAT_PAYLOAD_BYTES),
        Compression::fast(),
    );
    for row in rgba.chunks_exact(row_bytes) {
        encoder
            .write_all(&[0_u8])
            .and_then(|()| encoder.write_all(row))
            .map_err(|error| {
                if error.kind() == IoErrorKind::InvalidData {
                    PluginError::WasmExecutionFailed {
                        reason: "encoded thumbnail PNG exceeds maximum allowed byte size".into(),
                    }
                } else {
                    PluginError::WasmExecutionFailed {
                        reason: "failed to compress thumbnail RGBA scanlines".into(),
                    }
                }
            })?;
    }
    let idat_payload = encoder
        .finish()
        .map_err(|error| {
            if error.kind() == IoErrorKind::InvalidData {
                PluginError::WasmExecutionFailed {
                    reason: "encoded thumbnail PNG exceeds maximum allowed byte size".into(),
                }
            } else {
                PluginError::WasmExecutionFailed {
                    reason: "failed to finalize thumbnail PNG stream".into(),
                }
            }
        })?
        .into_inner();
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

    #[test]
    fn bounded_vec_writer_and_incompressible_rgba_fail_fast_at_max_thumbnail_bytes() {
        let mut writer = BoundedVecWriter::new(16, 100);
        writer.write_all(&[1_u8; 60]).expect("write within limit");
        assert!(
            writer.buffer.capacity() <= 100,
            "bounded writer must never grow capacity past max_bytes"
        );
        writer.write_all(&[2_u8; 40]).expect("exact limit write");
        assert_eq!(writer.buffer.len(), 100);
        assert_eq!(writer.buffer.capacity(), 100);
        let overflow = writer
            .write_all(&[3_u8])
            .expect_err("write past max_bytes must fail immediately");
        assert_eq!(overflow.kind(), IoErrorKind::InvalidData);
        assert_eq!(writer.into_inner().len(), 100);

        // 1400x1000 high-entropy RGBA (~5.6 MiB raw) cannot compress under 4 MiB and must fail fast.
        let width: u32 = 1400;
        let height: u32 = 1000;
        let total_bytes = usize::try_from(width * height * 4).expect("pixel count fits usize");
        let mut noise = vec![0_u8; total_bytes];
        let mut state: u64 = 0x9E37_79B9_7F4A_7C15;
        for chunk in noise.chunks_mut(8) {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            let bytes = state.to_le_bytes();
            chunk.copy_from_slice(&bytes[..chunk.len()]);
        }

        let error = encode_rgba_to_png(width, height, &noise)
            .expect_err("incompressible RGBA exceeding 4 MiB compressed must fail fast");
        assert!(
            matches!(
                &error,
                PluginError::WasmExecutionFailed { reason }
                    if reason.contains("exceeds maximum allowed byte size")
            ),
            "expected size-cap WasmExecutionFailed, got {error:?}"
        );
    }
}
