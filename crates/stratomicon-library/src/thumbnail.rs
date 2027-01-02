// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure `std`-only thumbnail buckets, deterministic cache keys, RFC 8089 `file://` URI encoding,
//! freedesktop.org thumbnail cache MD5 keying, strict PNG validation/metadata stripping, and
//! allocation-free raster image header inspection (including animation detection).

use std::error::Error;
use std::fmt::{Display, Formatter, Result as FmtResult, Write as _};

use crate::sha256::{encode_hex_lower, Sha256};

/// Domain-separation prefix for thumbnail disk cache keys (`P-CRYPTO-KEY-SEP`).
pub const THUMBNAIL_CACHE_KEY_DOMAIN: &[u8] = b"stratomicon-thumbnail-cache-v1";

/// Maximum permitted encoded byte length for `sm`, `md`, and `lg` raster thumbnails (`2 MiB`).
pub const MAX_STANDARD_THUMBNAIL_BYTES: usize = 2 * 1024 * 1024;

/// Maximum permitted encoded byte length for `xl` raster thumbnails (`4 MiB`).
pub const MAX_THUMBNAIL_BYTES: usize = 4 * 1024 * 1024;

/// Maximum permitted width or height in pixels for a validated thumbnail bitmap.
pub const MAX_THUMBNAIL_OUTPUT_EDGE_PX: u32 = 2048;

/// Maximum number of PNG chunks scanned during validation or metadata extraction.
pub const MAX_THUMBNAIL_PNG_CHUNKS: usize = 2048;

/// Precomputed slicing-by-8 IEEE 802.3 CRC32 lookup tables generated at compile time.
const CRC32_IEEE_TABLES: [[u32; 256]; 8] = build_crc32_ieee_tables();

/// Maximum leading byte span inspected when scanning GIF frames for animation detection.
const MAX_GIF_ANIMATION_SCAN_BYTES: usize = 128 * 1024;

/// Maximum leading byte span inspected when scanning JPEG markers for SOF dimensions.
const MAX_JPEG_HEADER_SCAN_BYTES: usize = 64 * 1024;

/// Maximum byte length accepted for a single PNG `tEXt` metadata chunk (`4 KiB`).
const MAX_PNG_TEXT_CHUNK_BYTES: usize = 4096;

/// Maximum decoded pixel footprint (`width * height * channels * bytes_per_channel`) permitted
/// for a validated thumbnail PNG (`16 MiB`).
const MAX_THUMBNAIL_DECODED_BYTES: u64 = 16 * 1024 * 1024;

/// Canonical 8-byte PNG file signature.
const PNG_SIGNATURE: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];

/// RFC 1321 per-round shift counts for freedesktop.org thumbnail URI MD5 keying.
const MD5_SHIFTS: [u32; 64] = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9,
    14, 20, 5, 9, 14, 20, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 6, 10, 15,
    21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];

/// RFC 1321 sine-derived round constants `floor(2^32 * abs(sin(i + 1)))`.
const MD5_CONSTANTS: [u32; 64] = [
    0xD76A_A478,
    0xE8C7_B756,
    0x2420_70DB,
    0xC1BD_CEEE,
    0xF57C_0FAF,
    0x4787_C62A,
    0xA830_4613,
    0xFD46_9501,
    0x6980_98D8,
    0x8B44_F7AF,
    0xFFFF_5BB1,
    0x895C_D7BE,
    0x6B90_1122,
    0xFD98_7193,
    0xA679_438E,
    0x49B4_0821,
    0xF61E_2562,
    0xC040_B340,
    0x265E_5A51,
    0xE9B6_C7AA,
    0xD62F_105D,
    0x0244_1453,
    0xD8A1_E681,
    0xE7D3_FBC8,
    0x21E1_CDE6,
    0xC337_07D6,
    0xF4D5_0D87,
    0x455A_14ED,
    0xA9E3_E905,
    0xFCEF_A3F8,
    0x676F_02D9,
    0x8D2A_4C8A,
    0xFFFA_3942,
    0x8771_F681,
    0x6D9D_6122,
    0xFDE5_380C,
    0xA4BE_EA44,
    0x4BDE_CFA9,
    0xF6BB_4B60,
    0xBEBF_BC70,
    0x289B_7EC6,
    0xEAA1_27FA,
    0xD4EF_3085,
    0x0488_1D05,
    0xD9D4_D039,
    0xE6DB_99E5,
    0x1FA2_7CF8,
    0xC4AC_5665,
    0xF429_2244,
    0x432A_FF97,
    0xAB94_23A7,
    0xFC93_A039,
    0x655B_59C3,
    0x8F0C_CC92,
    0xFFEF_F47D,
    0x8584_5DD1,
    0x6FA8_7E4F,
    0xFE2C_E6E0,
    0xA301_4314,
    0x4E08_11A1,
    0xF753_7E82,
    0xBD3A_F235,
    0x2AD7_D2BB,
    0xEB86_D391,
];

/// Freedesktop.org Thumbnail Managing Standard `tEXt` metadata parsed from a cached PNG.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct FreedesktopThumbnailMeta {
    /// Source file modification timestamp in Unix seconds (`Thumb::MTime`).
    pub mtime_secs: Option<u64>,
    /// Source file byte size (`Thumb::Size`).
    pub size_bytes: Option<u64>,
    /// Source canonical `file://` URI (`Thumb::URI`).
    pub uri: Option<String>,
}

/// Header-only raster metadata extracted without allocating pixel buffers.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ImageHeaderInfo {
    /// True when the container carries multiple animation frames (`GIF`, `APNG`, or animated `WebP`).
    pub animated: bool,
    /// Canonical lowercase format token (`"gif"`, `"jpeg"`, `"png"`, or `"webp"`).
    pub format: &'static str,
    /// Natural image height in pixels.
    pub height: u32,
    /// Natural image width in pixels.
    pub width: u32,
}

/// Validated, metadata-stripped PNG thumbnail output safe to cache and serve.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SanitizedPng {
    /// Rebuilt canonical PNG bytes containing only safe display chunks.
    pub bytes: Vec<u8>,
    /// Verified image height in pixels.
    pub height: u32,
    /// Verified image width in pixels.
    pub width: u32,
}

/// Discrete thumbnail size bucket preventing arbitrary-dimension cache fragmentation and `DoS`.
#[derive(Clone, Copy, Debug, Eq, Hash, Ord, PartialEq, PartialOrd)]
pub enum ThumbnailBucket {
    /// Small list/tree/picker thumbnail (`64px` max edge).
    Sm,
    /// Medium grid/gallery/Files thumbnail (`256px` max edge).
    Md,
    /// Large card/inspector/picker thumbnail (`512px` max edge).
    Lg,
    /// Extra-large resting document embed preview (`1024px` max edge).
    Xl,
}

impl ThumbnailBucket {
    /// All supported thumbnail buckets in ascending size order.
    pub const ALL: [Self; 4] = [Self::Sm, Self::Md, Self::Lg, Self::Xl];

    /// Returns the canonical lowercase wire identifier (`"sm"`, `"md"`, `"lg"`, or `"xl"`).
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Sm => "sm",
            Self::Md => "md",
            Self::Lg => "lg",
            Self::Xl => "xl",
        }
    }

    /// Returns the freedesktop.org `$XDG_CACHE_HOME/thumbnails/` subdirectory matching this bucket.
    #[must_use]
    pub const fn freedesktop_dir_name(self) -> &'static str {
        match self {
            Self::Sm => "normal",
            Self::Md => "large",
            Self::Lg => "x-large",
            Self::Xl => "xx-large",
        }
    }

    /// Parses a wire bucket name (`"sm"`, `"md"`, `"lg"`, `"xl"`), rejecting unknown tokens.
    #[must_use]
    pub fn from_str_name(raw: &str) -> Option<Self> {
        match raw.trim() {
            "sm" => Some(Self::Sm),
            "md" => Some(Self::Md),
            "lg" => Some(Self::Lg),
            "xl" => Some(Self::Xl),
            _ => None,
        }
    }

    /// Returns the maximum target edge length in pixels for this bucket.
    #[must_use]
    pub const fn max_edge_px(self) -> u32 {
        match self {
            Self::Sm => 64,
            Self::Md => 256,
            Self::Lg => 512,
            Self::Xl => 1024,
        }
    }

    /// Returns the maximum permitted encoded PNG byte length for this bucket.
    #[must_use]
    pub const fn max_output_bytes(self) -> usize {
        match self {
            Self::Sm | Self::Md | Self::Lg => MAX_STANDARD_THUMBNAIL_BYTES,
            Self::Xl => MAX_THUMBNAIL_BYTES,
        }
    }
}

/// Validation failure returned by [`sanitize_png_thumbnail`] or [`read_png_freedesktop_metadata`].
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ThumbnailFormatError {
    /// Chunk CRC32 checksum did not match its computed value.
    BadCrc,
    /// PNG dimensions were zero or exceeded [`MAX_THUMBNAIL_OUTPUT_EDGE_PX`].
    InvalidDimensions,
    /// PNG `IHDR` color type, bit depth, compression, filter, or interlace field was invalid.
    InvalidHeader,
    /// Input lacked the canonical 8-byte PNG signature.
    InvalidSignature,
    /// PNG ended without an `IHDR`, `IDAT`, or terminating `IEND` chunk.
    MissingRequiredChunk,
    /// PNG contained more than [`MAX_THUMBNAIL_PNG_CHUNKS`] chunks.
    TooManyChunks,
    /// Encoded PNG exceeded the permitted byte limit.
    TooLarge,
    /// Bytes appeared after the terminating `IEND` chunk (potential polyglot).
    TrailingBytes,
    /// Chunk header or payload extended past the end of the buffer.
    Truncated,
}

impl Display for ThumbnailFormatError {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        let message = match self {
            Self::BadCrc => "Thumbnail PNG chunk failed CRC32 verification.",
            Self::InvalidDimensions => {
                "Thumbnail PNG dimensions are zero or exceed allowed bounds."
            }
            Self::InvalidHeader => "Thumbnail PNG header contains unsupported format fields.",
            Self::InvalidSignature => "Thumbnail output is not a valid PNG image.",
            Self::MissingRequiredChunk => "Thumbnail PNG is missing required image chunks.",
            Self::TooManyChunks => "Thumbnail PNG exceeds the maximum allowed chunk count.",
            Self::TooLarge => "Thumbnail output exceeds the maximum allowed byte size.",
            Self::TrailingBytes => "Thumbnail PNG contains trailing data after IEND.",
            Self::Truncated => "Thumbnail PNG data is truncated.",
        };
        formatter.write_str(message)
    }
}

impl Error for ThumbnailFormatError {}

/// Strict PNG chunk ordering phase tracked while validating thumbnail chunks.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum PngChunkPhase {
    /// After `IHDR` and before `PLTE`, `tRNS`, and `IDAT`.
    PrePlte,
    /// After `PLTE` or `tRNS` and before the first `IDAT`.
    PreIdat,
    /// Actively reading one or more consecutive `IDAT` chunks.
    InIdat,
    /// After the contiguous `IDAT` run has ended (ancillary post-`IDAT` chunks or `IEND`).
    PostIdat,
}

/// Validated `IHDR` fields used for downstream PNG chunk structural verification.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct PngIhdrInfo {
    color_type: u8,
    height: u32,
    width: u32,
}

/// Computes a deterministic 64-character lowercase SHA-256 hex cache key with length-prefixed
/// domain separation so distinct targets or providers can never collide.
#[must_use]
pub fn compute_thumbnail_cache_key(
    domain_tag: &str,
    canonical_target: &str,
    size_bytes: u64,
    mtime_ns: u128,
    provider_id: &str,
    provider_version: &str,
    bucket: ThumbnailBucket,
) -> String {
    let mut hasher = Sha256::new();
    update_length_prefixed(&mut hasher, THUMBNAIL_CACHE_KEY_DOMAIN);
    update_length_prefixed(&mut hasher, domain_tag.as_bytes());
    update_length_prefixed(&mut hasher, canonical_target.as_bytes());
    hasher.update(&size_bytes.to_le_bytes());
    hasher.update(&mtime_ns.to_le_bytes());
    update_length_prefixed(&mut hasher, provider_id.as_bytes());
    update_length_prefixed(&mut hasher, provider_version.as_bytes());
    update_length_prefixed(&mut hasher, bucket.as_str().as_bytes());
    encode_hex_lower(&hasher.finalize())
}

/// Computes an IEEE 802.3 CRC32 checksum (used for PNG chunk verification and encoding).
#[must_use]
pub fn crc32_ieee(bytes: &[u8]) -> u32 {
    crc32_ieee_update(0xFFFF_FFFF, bytes) ^ 0xFFFF_FFFF
}

/// Encodes an absolute POSIX path byte slice as an RFC 8089 `file://` URI suitable for
/// freedesktop.org `.thumbnailer`, `FileManager1`, and shared thumbnail cache lookup.
#[must_use]
pub fn encode_posix_file_uri_bytes(path_bytes: &[u8]) -> Option<String> {
    if !path_bytes.starts_with(b"/") || path_bytes.contains(&0) {
        return None;
    }
    let mut uri = String::with_capacity("file://".len().saturating_add(path_bytes.len()));
    uri.push_str("file://");
    for &byte in path_bytes {
        let is_unreserved_or_slash =
            byte.is_ascii_alphanumeric() || matches!(byte, b'/' | b'-' | b'.' | b'_' | b'~');
        if is_unreserved_or_slash {
            uri.push(char::from(byte));
        } else {
            let _ = write!(uri, "%{byte:02X}");
        }
    }
    Some(uri)
}

/// Inspects leading raster container headers (`PNG`/`APNG`, `GIF`, `WebP`, `JPEG`) without
/// allocating pixel buffers, returning natural dimensions and animation state.
#[must_use]
pub fn inspect_image_header(bytes: &[u8]) -> Option<ImageHeaderInfo> {
    if bytes.starts_with(&PNG_SIGNATURE) {
        return inspect_png_header(bytes);
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return inspect_gif_header(bytes);
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return inspect_webp_header(bytes);
    }
    if bytes.len() >= 2 && bytes[0] == 0xFF && bytes[1] == 0xD8 {
        return inspect_jpeg_header(bytes);
    }
    None
}

/// Returns true when `bytes` represents a multi-frame animated raster image (`GIF`, `APNG`, or animated `WebP`).
#[must_use]
pub fn is_animated_image_bytes(bytes: &[u8]) -> bool {
    inspect_image_header(bytes).is_some_and(|header| header.animated)
}

/// Returns true when `mime_type` is a safe raster MIME essence capable of native animation.
#[must_use]
pub fn is_potentially_animated_mime(mime_type: &str) -> bool {
    let essence = mime_type.split(';').next().map_or("", str::trim);
    essence.eq_ignore_ascii_case("image/gif")
        || essence.eq_ignore_ascii_case("image/webp")
        || essence.eq_ignore_ascii_case("image/apng")
        || essence.eq_ignore_ascii_case("image/png")
}

/// Computes a 32-character lowercase RFC 1321 MD5 hex digest strictly for freedesktop.org
/// thumbnail cache filenames (`$XDG_CACHE_HOME/thumbnails/<dir>/<md5(file://URI)>.png`).
///
/// Do not use this function for cryptographic security or integrity checks; use [`crate::sha256`].
#[must_use]
pub fn md5_hex_lower(input: &[u8]) -> String {
    let mut state: [u32; 4] = [0x6745_2301, 0xEFCD_AB89, 0x98BA_DCFE, 0x1032_5476];
    let (blocks, remainder) = input.as_chunks::<64>();
    for block in blocks {
        md5_compress(&mut state, block);
    }

    let bit_length = (input.len() as u64).wrapping_mul(8);
    let mut tail = [0_u8; 128];
    tail[..remainder.len()].copy_from_slice(remainder);
    tail[remainder.len()] = 0x80;
    let padded_len = if remainder.len() < 56 { 64 } else { 128 };
    tail[padded_len - 8..padded_len].copy_from_slice(&bit_length.to_le_bytes());
    let (tail_blocks, _) = tail[..padded_len].as_chunks::<64>();
    for block in tail_blocks {
        md5_compress(&mut state, block);
    }

    let mut digest = [0_u8; 16];
    for (index, word) in state.iter().enumerate() {
        digest[index * 4..index * 4 + 4].copy_from_slice(&word.to_le_bytes());
    }
    encode_hex_lower(&digest)
}

/// Extracts freedesktop.org `Thumb::URI`, `Thumb::MTime`, and `Thumb::Size` `tEXt` chunks from a
/// PNG thumbnail without decoding pixel data.
///
/// # Errors
///
/// Returns [`ThumbnailFormatError`] if the PNG signature, chunk framing, or chunk count is invalid.
pub fn read_png_freedesktop_metadata(
    bytes: &[u8],
) -> Result<FreedesktopThumbnailMeta, ThumbnailFormatError> {
    if bytes.len() < PNG_SIGNATURE.len() || bytes[..8] != PNG_SIGNATURE {
        return Err(ThumbnailFormatError::InvalidSignature);
    }
    let mut metadata = FreedesktopThumbnailMeta::default();
    let mut offset: usize = 8;
    let mut chunk_count: usize = 0;

    while offset < bytes.len() {
        chunk_count = chunk_count.saturating_add(1);
        if chunk_count > MAX_THUMBNAIL_PNG_CHUNKS {
            return Err(ThumbnailFormatError::TooManyChunks);
        }
        let Some(header) = bytes.get(offset..offset.saturating_add(8)) else {
            return Err(ThumbnailFormatError::Truncated);
        };
        let chunk_len = u32::from_be_bytes([header[0], header[1], header[2], header[3]]) as usize;
        let chunk_type = [header[4], header[5], header[6], header[7]];
        let data_start = offset
            .checked_add(8)
            .ok_or(ThumbnailFormatError::Truncated)?;
        let data_end = data_start
            .checked_add(chunk_len)
            .ok_or(ThumbnailFormatError::Truncated)?;
        let next_offset = data_end
            .checked_add(4)
            .ok_or(ThumbnailFormatError::Truncated)?;
        let Some(chunk_data) = bytes.get(data_start..data_end) else {
            return Err(ThumbnailFormatError::Truncated);
        };
        if bytes.get(data_end..next_offset).is_none() {
            return Err(ThumbnailFormatError::Truncated);
        }

        if &chunk_type == b"tEXt" && chunk_data.len() <= MAX_PNG_TEXT_CHUNK_BYTES {
            parse_png_text_chunk(chunk_data, &mut metadata);
        } else if &chunk_type == b"IEND" {
            break;
        }
        offset = next_offset;
    }

    Ok(metadata)
}

/// Strictly validates a PNG thumbnail byte buffer and returns a rebuilt metadata-stripped PNG
/// containing only safe display chunks (`IHDR`, `PLTE`, `tRNS`, `sRGB`, `gAMA`, `IDAT`, `IEND`).
///
/// Rejects invalid signatures, bad CRCs, dimension bombs, oversized outputs, missing `IHDR`/`IDAT`/`IEND`,
/// and trailing polyglot bytes after `IEND`.
///
/// # Errors
///
/// Returns [`ThumbnailFormatError`] on any structural, CRC, size, or dimension violation.
pub fn sanitize_png_thumbnail(
    bytes: &[u8],
    max_bytes: usize,
) -> Result<SanitizedPng, ThumbnailFormatError> {
    let effective_limit = max_bytes.min(MAX_THUMBNAIL_BYTES);
    if bytes.len() > effective_limit {
        return Err(ThumbnailFormatError::TooLarge);
    }
    if bytes.len() < PNG_SIGNATURE.len() || bytes[..8] != PNG_SIGNATURE {
        return Err(ThumbnailFormatError::InvalidSignature);
    }

    let mut sanitized = Vec::with_capacity(bytes.len().min(effective_limit));
    sanitized.extend_from_slice(&PNG_SIGNATURE);

    let mut offset: usize = 8;
    let mut chunk_count: usize = 0;
    let mut ihdr_info: Option<PngIhdrInfo> = None;
    let mut phase = PngChunkPhase::PrePlte;
    let mut plte_entries: Option<usize> = None;
    let mut saw_gama = false;
    let mut saw_idat = false;
    let mut saw_iend = false;
    let mut saw_srgb = false;
    let mut saw_trns = false;

    while offset < bytes.len() {
        if saw_iend {
            return Err(ThumbnailFormatError::TrailingBytes);
        }
        chunk_count = chunk_count.saturating_add(1);
        if chunk_count > MAX_THUMBNAIL_PNG_CHUNKS {
            return Err(ThumbnailFormatError::TooManyChunks);
        }

        let Some(header) = bytes.get(offset..offset.saturating_add(8)) else {
            return Err(ThumbnailFormatError::Truncated);
        };
        let chunk_len = u32::from_be_bytes([header[0], header[1], header[2], header[3]]) as usize;
        let chunk_type = [header[4], header[5], header[6], header[7]];
        let data_start = offset
            .checked_add(8)
            .ok_or(ThumbnailFormatError::Truncated)?;
        let data_end = data_start
            .checked_add(chunk_len)
            .ok_or(ThumbnailFormatError::Truncated)?;
        let next_offset = data_end
            .checked_add(4)
            .ok_or(ThumbnailFormatError::Truncated)?;
        let Some(chunk_data) = bytes.get(data_start..data_end) else {
            return Err(ThumbnailFormatError::Truncated);
        };
        let Some(crc_slice) = bytes.get(data_end..next_offset) else {
            return Err(ThumbnailFormatError::Truncated);
        };
        let expected_crc =
            u32::from_be_bytes([crc_slice[0], crc_slice[1], crc_slice[2], crc_slice[3]]);
        let computed_crc = crc32_png_chunk(chunk_type, chunk_data);
        if computed_crc != expected_crc {
            return Err(ThumbnailFormatError::BadCrc);
        }

        if chunk_count == 1 {
            if &chunk_type != b"IHDR" {
                return Err(ThumbnailFormatError::MissingRequiredChunk);
            }
            ihdr_info = Some(parse_and_validate_png_ihdr(chunk_data)?);
        } else {
            let Some(ihdr) = ihdr_info else {
                return Err(ThumbnailFormatError::MissingRequiredChunk);
            };
            match &chunk_type {
                b"IHDR" => return Err(ThumbnailFormatError::InvalidHeader),
                b"sRGB" => {
                    if saw_srgb || phase != PngChunkPhase::PrePlte || chunk_len != 1 {
                        return Err(ThumbnailFormatError::InvalidHeader);
                    }
                    saw_srgb = true;
                }
                b"gAMA" => {
                    if saw_gama || phase != PngChunkPhase::PrePlte || chunk_len != 4 {
                        return Err(ThumbnailFormatError::InvalidHeader);
                    }
                    saw_gama = true;
                }
                b"PLTE" => {
                    if plte_entries.is_some()
                        || saw_trns
                        || phase != PngChunkPhase::PrePlte
                        || !matches!(ihdr.color_type, 2 | 3 | 6)
                        || chunk_len == 0
                        || chunk_len > 768
                        || !chunk_len.is_multiple_of(3)
                    {
                        return Err(ThumbnailFormatError::InvalidHeader);
                    }
                    plte_entries = Some(chunk_len / 3);
                    phase = PngChunkPhase::PreIdat;
                }
                b"tRNS" => {
                    if saw_trns || !matches!(phase, PngChunkPhase::PrePlte | PngChunkPhase::PreIdat)
                    {
                        return Err(ThumbnailFormatError::InvalidHeader);
                    }
                    let valid_trns = match ihdr.color_type {
                        0 => chunk_len == 2,
                        2 => chunk_len == 6,
                        3 => plte_entries
                            .is_some_and(|entries| chunk_len > 0 && chunk_len <= entries),
                        _ => false,
                    };
                    if !valid_trns {
                        return Err(ThumbnailFormatError::InvalidHeader);
                    }
                    saw_trns = true;
                }
                b"IDAT" => {
                    if phase == PngChunkPhase::PostIdat {
                        return Err(ThumbnailFormatError::InvalidHeader);
                    }
                    saw_idat = true;
                    phase = PngChunkPhase::InIdat;
                }
                b"IEND" => {
                    if chunk_len != 0 {
                        return Err(ThumbnailFormatError::InvalidHeader);
                    }
                    saw_iend = true;
                    phase = PngChunkPhase::PostIdat;
                }
                _ => {
                    if phase == PngChunkPhase::InIdat {
                        phase = PngChunkPhase::PostIdat;
                    }
                }
            }
        }

        if is_safe_png_display_chunk(chunk_type) {
            if let Some(full_chunk) = bytes.get(offset..next_offset) {
                sanitized.extend_from_slice(full_chunk);
            }
        }
        offset = next_offset;
    }

    let Some(ihdr) = ihdr_info else {
        return Err(ThumbnailFormatError::MissingRequiredChunk);
    };
    if !saw_idat || !saw_iend || (ihdr.color_type == 3 && plte_entries.is_none()) {
        return Err(ThumbnailFormatError::MissingRequiredChunk);
    }
    if sanitized.len() > effective_limit {
        return Err(ThumbnailFormatError::TooLarge);
    }

    Ok(SanitizedPng {
        bytes: sanitized,
        height: ihdr.height,
        width: ihdr.width,
    })
}

/// Generates the 8x256 slicing-by-8 IEEE 802.3 CRC32 lookup tables at compile time.
const fn build_crc32_ieee_tables() -> [[u32; 256]; 8] {
    let mut tables = [[0_u32; 256]; 8];
    let mut index: usize = 0;
    let mut entry_value: u32 = 0;
    while index < 256 {
        let mut crc = entry_value;
        let mut bit: u8 = 0;
        while bit < 8 {
            let mask = (crc & 1).wrapping_neg();
            crc = (crc >> 1) ^ (0xEDB8_8320 & mask);
            bit += 1;
        }
        tables[0][index] = crc;
        index += 1;
        entry_value += 1;
    }

    let mut table_idx: usize = 1;
    while table_idx < 8 {
        let mut byte_idx: usize = 0;
        while byte_idx < 256 {
            let previous = tables[table_idx - 1][byte_idx];
            tables[table_idx][byte_idx] = (previous >> 8) ^ tables[0][(previous & 0xFF) as usize];
            byte_idx += 1;
        }
        table_idx += 1;
    }
    tables
}

/// Updates an IEEE 802.3 CRC32 accumulator over `bytes` using slicing-by-8 [`CRC32_IEEE_TABLES`].
fn crc32_ieee_update(mut crc: u32, bytes: &[u8]) -> u32 {
    let (chunks, remainder) = bytes.as_chunks::<8>();
    for chunk in chunks {
        let low =
            (crc ^ u32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]])).to_le_bytes();
        crc = CRC32_IEEE_TABLES[7][usize::from(low[0])]
            ^ CRC32_IEEE_TABLES[6][usize::from(low[1])]
            ^ CRC32_IEEE_TABLES[5][usize::from(low[2])]
            ^ CRC32_IEEE_TABLES[4][usize::from(low[3])]
            ^ CRC32_IEEE_TABLES[3][usize::from(chunk[4])]
            ^ CRC32_IEEE_TABLES[2][usize::from(chunk[5])]
            ^ CRC32_IEEE_TABLES[1][usize::from(chunk[6])]
            ^ CRC32_IEEE_TABLES[0][usize::from(chunk[7])];
    }
    for &byte in remainder {
        let table_index = usize::from(crc.to_le_bytes()[0] ^ byte);
        crc = (crc >> 8) ^ CRC32_IEEE_TABLES[0][table_index];
    }
    crc
}

/// Computes the IEEE CRC32 of a PNG chunk (`chunk_type || chunk_data`).
fn crc32_png_chunk(chunk_type: [u8; 4], chunk_data: &[u8]) -> u32 {
    let running = crc32_ieee_update(0xFFFF_FFFF, &chunk_type);
    crc32_ieee_update(running, chunk_data) ^ 0xFFFF_FFFF
}

/// Inspects a GIF header and scans bounded blocks to detect multi-frame animations.
fn inspect_gif_header(bytes: &[u8]) -> Option<ImageHeaderInfo> {
    if bytes.len() < 13 {
        return None;
    }
    let width = u32::from(u16::from_le_bytes([bytes[6], bytes[7]]));
    let height = u32::from(u16::from_le_bytes([bytes[8], bytes[9]]));
    if width == 0 || height == 0 {
        return None;
    }
    let packed = bytes[10];
    let mut cursor: usize = 13;
    if (packed & 0x80) != 0 {
        let color_table_entries = 1_usize << (usize::from(packed & 0x07) + 1);
        if let Some(next_cursor) = color_table_entries
            .checked_mul(3)
            .and_then(|size| cursor.checked_add(size))
        {
            cursor = next_cursor;
        } else {
            return Some(ImageHeaderInfo {
                animated: false,
                format: "gif",
                height,
                width,
            });
        }
    }

    let scan_limit = bytes.len().min(MAX_GIF_ANIMATION_SCAN_BYTES);
    let mut frame_count: u32 = 0;
    while cursor < scan_limit {
        match bytes[cursor] {
            0x2C => {
                frame_count = frame_count.saturating_add(1);
                if frame_count >= 2 {
                    return Some(ImageHeaderInfo {
                        animated: true,
                        format: "gif",
                        height,
                        width,
                    });
                }
                let Some(descriptor_end) = cursor.checked_add(10) else {
                    break;
                };
                if descriptor_end > scan_limit {
                    break;
                }
                let local_packed = bytes[cursor + 9];
                cursor = descriptor_end;
                if (local_packed & 0x80) != 0 {
                    let local_entries = 1_usize << (usize::from(local_packed & 0x07) + 1);
                    let Some(after_table) = local_entries
                        .checked_mul(3)
                        .and_then(|size| cursor.checked_add(size))
                    else {
                        break;
                    };
                    cursor = after_table;
                }
                let Some(after_lzw_min) = cursor.checked_add(1) else {
                    break;
                };
                let Some(after_sub_blocks) = skip_gif_sub_blocks(bytes, after_lzw_min, scan_limit)
                else {
                    break;
                };
                cursor = after_sub_blocks;
            }
            0x21 => {
                let Some(after_ext_header) = cursor.checked_add(2) else {
                    break;
                };
                let Some(after_ext_blocks) =
                    skip_gif_sub_blocks(bytes, after_ext_header, scan_limit)
                else {
                    break;
                };
                cursor = after_ext_blocks;
            }
            _ => break,
        }
    }

    Some(ImageHeaderInfo {
        animated: frame_count >= 2,
        format: "gif",
        height,
        width,
    })
}

/// Inspects a JPEG stream for its first Start-Of-Frame marker to obtain natural dimensions.
fn inspect_jpeg_header(bytes: &[u8]) -> Option<ImageHeaderInfo> {
    let scan_limit = bytes.len().min(MAX_JPEG_HEADER_SCAN_BYTES);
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
        let len_bytes = bytes.get(cursor..cursor.saturating_add(2))?;
        let segment_len = usize::from(u16::from_be_bytes([len_bytes[0], len_bytes[1]]));
        if segment_len < 2 {
            return None;
        }
        let is_sof_marker = matches!(
            marker,
            0xC0..=0xC3 | 0xC5..=0xC7 | 0xC9..=0xCB | 0xCD..=0xCF
        );
        if is_sof_marker {
            let sof_data = bytes.get(cursor + 2..cursor + 7)?;
            let height = u32::from(u16::from_be_bytes([sof_data[1], sof_data[2]]));
            let width = u32::from(u16::from_be_bytes([sof_data[3], sof_data[4]]));
            if width == 0 || height == 0 {
                return None;
            }
            return Some(ImageHeaderInfo {
                animated: false,
                format: "jpeg",
                height,
                width,
            });
        }
        cursor = cursor.checked_add(segment_len)?;
    }
    None
}

/// Inspects a PNG/APNG header for dimensions and an `acTL` animation control chunk before `IDAT`.
fn inspect_png_header(bytes: &[u8]) -> Option<ImageHeaderInfo> {
    if bytes.len() < 33 {
        return None;
    }
    if &bytes[12..16] != b"IHDR" {
        return None;
    }
    let ihdr_len = u32::from_be_bytes([bytes[8], bytes[9], bytes[10], bytes[11]]);
    if ihdr_len != 13 {
        return None;
    }
    let width = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
    let height = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
    if width == 0 || height == 0 {
        return None;
    }

    let mut offset: usize = 33;
    let mut animated = false;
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
        if chunk_type == b"acTL" && chunk_len == 8 {
            if let Some(frames_slice) = bytes.get(offset + 8..offset + 12) {
                let frame_count = u32::from_be_bytes([
                    frames_slice[0],
                    frames_slice[1],
                    frames_slice[2],
                    frames_slice[3],
                ]);
                if frame_count > 1 {
                    animated = true;
                }
            }
            break;
        }
        if chunk_type == b"IDAT" || chunk_type == b"IEND" {
            break;
        }
        let Some(next) = offset
            .checked_add(12)
            .and_then(|after_header| after_header.checked_add(chunk_len))
        else {
            break;
        };
        offset = next;
    }

    Some(ImageHeaderInfo {
        animated,
        format: "png",
        height,
        width,
    })
}

/// Inspects a WebP container (`VP8 `, `VP8L`, `VP8X`) for natural dimensions and animation flag.
fn inspect_webp_header(bytes: &[u8]) -> Option<ImageHeaderInfo> {
    if bytes.len() < 30 {
        return None;
    }
    let chunk_id = &bytes[12..16];
    if chunk_id == b"VP8X" {
        let flags = bytes[20];
        let animated = (flags & 0x02) != 0;
        let width_minus_one = u32::from_le_bytes([bytes[24], bytes[25], bytes[26], 0]);
        let height_minus_one = u32::from_le_bytes([bytes[27], bytes[28], bytes[29], 0]);
        return Some(ImageHeaderInfo {
            animated,
            format: "webp",
            height: height_minus_one.saturating_add(1),
            width: width_minus_one.saturating_add(1),
        });
    }
    if chunk_id == b"VP8L" {
        if bytes.len() < 25 || bytes[20] != 0x2F {
            return None;
        }
        let packed = u32::from_le_bytes([bytes[21], bytes[22], bytes[23], bytes[24]]);
        let width = (packed & 0x3FFF).saturating_add(1);
        let height = ((packed >> 14) & 0x3FFF).saturating_add(1);
        return Some(ImageHeaderInfo {
            animated: false,
            format: "webp",
            height,
            width,
        });
    }
    if chunk_id == b"VP8 " {
        if bytes.len() < 30 || bytes[23] != 0x9D || bytes[24] != 0x01 || bytes[25] != 0x2A {
            return None;
        }
        let width = u32::from(u16::from_le_bytes([bytes[26], bytes[27]]) & 0x3FFF);
        let height = u32::from(u16::from_le_bytes([bytes[28], bytes[29]]) & 0x3FFF);
        if width == 0 || height == 0 {
            return None;
        }
        return Some(ImageHeaderInfo {
            animated: false,
            format: "webp",
            height,
            width,
        });
    }
    None
}

/// Returns true only for critical and color-space/transparency PNG display chunks.
const fn is_safe_png_display_chunk(chunk_type: [u8; 4]) -> bool {
    matches!(
        &chunk_type,
        b"IHDR" | b"PLTE" | b"IDAT" | b"IEND" | b"tRNS" | b"sRGB" | b"gAMA"
    )
}

/// Processes one 64-byte MD5 message block in place.
fn md5_compress(state: &mut [u32; 4], block: &[u8; 64]) {
    let mut words = [0_u32; 16];
    let (word_chunks, _) = block.as_chunks::<4>();
    for (index, chunk) in word_chunks.iter().enumerate() {
        words[index] = u32::from_le_bytes(*chunk);
    }

    let mut reg_a = state[0];
    let mut reg_b = state[1];
    let mut reg_c = state[2];
    let mut reg_d = state[3];

    for round in 0..64_usize {
        let (func, word_index) = match round {
            0..=15 => ((reg_b & reg_c) | ((!reg_b) & reg_d), round),
            16..=31 => ((reg_d & reg_b) | ((!reg_d) & reg_c), (5 * round + 1) % 16),
            32..=47 => (reg_b ^ reg_c ^ reg_d, (3 * round + 5) % 16),
            _ => (reg_c ^ (reg_b | (!reg_d)), (7 * round) % 16),
        };
        let sum = reg_a
            .wrapping_add(func)
            .wrapping_add(MD5_CONSTANTS[round])
            .wrapping_add(words[word_index]);
        reg_a = reg_d;
        reg_d = reg_c;
        reg_c = reg_b;
        reg_b = reg_b.wrapping_add(sum.rotate_left(MD5_SHIFTS[round]));
    }

    state[0] = state[0].wrapping_add(reg_a);
    state[1] = state[1].wrapping_add(reg_b);
    state[2] = state[2].wrapping_add(reg_c);
    state[3] = state[3].wrapping_add(reg_d);
}

/// Validates a 13-byte PNG `IHDR` payload against PNG spec combinations, edge bounds, and the
/// [`MAX_THUMBNAIL_DECODED_BYTES`] decoded pixel footprint cap.
fn parse_and_validate_png_ihdr(data: &[u8]) -> Result<PngIhdrInfo, ThumbnailFormatError> {
    if data.len() != 13 {
        return Err(ThumbnailFormatError::InvalidHeader);
    }
    let width = u32::from_be_bytes([data[0], data[1], data[2], data[3]]);
    let height = u32::from_be_bytes([data[4], data[5], data[6], data[7]]);
    if width == 0
        || height == 0
        || width > MAX_THUMBNAIL_OUTPUT_EDGE_PX
        || height > MAX_THUMBNAIL_OUTPUT_EDGE_PX
    {
        return Err(ThumbnailFormatError::InvalidDimensions);
    }
    let bit_depth = data[8];
    let color_type = data[9];
    let compression = data[10];
    let filter_method = data[11];
    let interlace = data[12];
    let (valid_depth, channels): (bool, u64) = match color_type {
        0 => (matches!(bit_depth, 1 | 2 | 4 | 8 | 16), 1),
        2 => (matches!(bit_depth, 8 | 16), 3),
        3 => (matches!(bit_depth, 1 | 2 | 4 | 8), 1),
        4 => (matches!(bit_depth, 8 | 16), 2),
        6 => (matches!(bit_depth, 8 | 16), 4),
        _ => (false, 0),
    };
    if !valid_depth || compression != 0 || filter_method != 0 || interlace > 1 {
        return Err(ThumbnailFormatError::InvalidHeader);
    }
    let bytes_per_channel = u64::from(bit_depth).div_ceil(8);
    let decoded_bytes = u64::from(width)
        .saturating_mul(u64::from(height))
        .saturating_mul(channels)
        .saturating_mul(bytes_per_channel);
    if decoded_bytes > MAX_THUMBNAIL_DECODED_BYTES {
        return Err(ThumbnailFormatError::InvalidDimensions);
    }
    Ok(PngIhdrInfo {
        color_type,
        height,
        width,
    })
}

/// Parses one `keyword\0value` PNG `tEXt` chunk into [`FreedesktopThumbnailMeta`].
fn parse_png_text_chunk(chunk_data: &[u8], metadata: &mut FreedesktopThumbnailMeta) {
    let Some(separator) = chunk_data.iter().position(|&byte| byte == 0) else {
        return;
    };
    let Ok(keyword) = std::str::from_utf8(&chunk_data[..separator]) else {
        return;
    };
    let Ok(value) = std::str::from_utf8(&chunk_data[separator + 1..]) else {
        return;
    };
    match keyword {
        "Thumb::URI" => metadata.uri = Some(value.to_owned()),
        "Thumb::MTime" => metadata.mtime_secs = value.trim().parse::<u64>().ok(),
        "Thumb::Size" => metadata.size_bytes = value.trim().parse::<u64>().ok(),
        _ => {}
    }
}

/// Advances `cursor` past a sequence of GIF length-prefixed sub-blocks terminated by `0x00`.
fn skip_gif_sub_blocks(bytes: &[u8], mut cursor: usize, limit: usize) -> Option<usize> {
    while cursor < limit {
        let block_len = usize::from(bytes[cursor]);
        cursor = cursor.checked_add(1)?;
        if block_len == 0 {
            return Some(cursor);
        }
        cursor = cursor.checked_add(block_len)?;
    }
    None
}

/// Updates `hasher` with a 64-bit little-endian byte length followed by `slice`.
fn update_length_prefixed(hasher: &mut Sha256, slice: &[u8]) {
    let byte_len = u64::try_from(slice.len()).unwrap_or(u64::MAX);
    hasher.update(&byte_len.to_le_bytes());
    hasher.update(slice);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn build_png_chunk(chunk_type: [u8; 4], data: &[u8]) -> Vec<u8> {
        let mut chunk = Vec::with_capacity(12 + data.len());
        let length = u32::try_from(data.len()).expect("chunk length fits u32");
        chunk.extend_from_slice(&length.to_be_bytes());
        chunk.extend_from_slice(&chunk_type);
        chunk.extend_from_slice(data);
        let crc = crc32_png_chunk(chunk_type, data);
        chunk.extend_from_slice(&crc.to_be_bytes());
        chunk
    }

    fn build_minimal_png(width: u32, height: u32, extra_chunks: &[([u8; 4], &[u8])]) -> Vec<u8> {
        let mut png = Vec::from(PNG_SIGNATURE);
        let mut ihdr = [0_u8; 13];
        ihdr[0..4].copy_from_slice(&width.to_be_bytes());
        ihdr[4..8].copy_from_slice(&height.to_be_bytes());
        ihdr[8] = 8;
        ihdr[9] = 6;
        png.extend_from_slice(&build_png_chunk(*b"IHDR", &ihdr));
        for &(chunk_type, data) in extra_chunks {
            png.extend_from_slice(&build_png_chunk(chunk_type, data));
        }
        png.extend_from_slice(&build_png_chunk(
            *b"IDAT",
            &[0x78, 0x9C, 0x03, 0x00, 0x00, 0x00, 0x00, 0x01],
        ));
        png.extend_from_slice(&build_png_chunk(*b"IEND", &[]));
        png
    }

    #[test]
    fn md5_hex_lower_matches_rfc_1321_reference_vectors() {
        assert_eq!(md5_hex_lower(b""), "d41d8cd98f00b204e9800998ecf8427e");
        assert_eq!(md5_hex_lower(b"a"), "0cc175b9c0f1b6a831c399e269772661");
        assert_eq!(md5_hex_lower(b"abc"), "900150983cd24fb0d6963f7d28e17f72");
        assert_eq!(
            md5_hex_lower(b"message digest"),
            "f96b697d7cb7938d525a2f31aaf161d0"
        );
        assert_eq!(
            md5_hex_lower(b"abcdefghijklmnopqrstuvwxyz"),
            "c3fcd3d76192e4007dfb496cca67e13b"
        );
    }

    #[test]
    fn sanitize_png_strips_ancillary_metadata_and_rejects_bombs_bad_crc_and_trailing_bytes() {
        let with_metadata = build_minimal_png(
            128,
            96,
            &[
                (*b"tEXt", b"Thumb::URI\0file:///secret/path.png"),
                (*b"eXIf", b"Exif\0\0secret-gps"),
                (*b"sRGB", &[0]),
            ],
        );
        let parsed_meta = read_png_freedesktop_metadata(&with_metadata).expect("read tEXt meta");
        assert_eq!(parsed_meta.uri.as_deref(), Some("file:///secret/path.png"));

        let sanitized = sanitize_png_thumbnail(&with_metadata, MAX_STANDARD_THUMBNAIL_BYTES)
            .expect("valid PNG must sanitize");
        assert_eq!(sanitized.width, 128);
        assert_eq!(sanitized.height, 96);
        assert!(
            !sanitized
                .bytes
                .windows(4)
                .any(|window| window == b"tEXt" || window == b"eXIf"),
            "ancillary metadata chunks must be stripped"
        );
        assert!(
            sanitized.bytes.windows(4).any(|window| window == b"sRGB"),
            "safe color-space chunk sRGB must be preserved"
        );

        let mut bad_crc = with_metadata.clone();
        let last_index = bad_crc.len() - 1;
        bad_crc[last_index] ^= 0xFF;
        assert_eq!(
            sanitize_png_thumbnail(&bad_crc, MAX_STANDARD_THUMBNAIL_BYTES),
            Err(ThumbnailFormatError::BadCrc)
        );

        let mut trailing = with_metadata.clone();
        trailing.extend_from_slice(b"<script>alert(1)</script>");
        assert_eq!(
            sanitize_png_thumbnail(&trailing, MAX_STANDARD_THUMBNAIL_BYTES),
            Err(ThumbnailFormatError::TrailingBytes)
        );

        let bomb = build_minimal_png(4096, 4096, &[]);
        assert_eq!(
            sanitize_png_thumbnail(&bomb, MAX_STANDARD_THUMBNAIL_BYTES),
            Err(ThumbnailFormatError::InvalidDimensions)
        );
    }

    #[test]
    fn inspect_image_header_detects_dimensions_and_animation_for_gif_apng_webp_and_jpeg() {
        let mut animated_gif = Vec::new();
        animated_gif.extend_from_slice(b"GIF89a");
        animated_gif.extend_from_slice(&320_u16.to_le_bytes());
        animated_gif.extend_from_slice(&240_u16.to_le_bytes());
        animated_gif.extend_from_slice(&[0x00, 0x00, 0x00]);
        animated_gif.extend_from_slice(&[0x2C, 0, 0, 0, 0, 10, 0, 10, 0, 0, 2, 0]);
        animated_gif.extend_from_slice(&[0x2C, 0, 0, 0, 0, 10, 0, 10, 0, 0, 2, 0]);
        animated_gif.push(0x3B);
        let gif_info = inspect_image_header(&animated_gif).expect("GIF header must parse");
        assert_eq!(gif_info.format, "gif");
        assert_eq!((gif_info.width, gif_info.height), (320, 240));
        assert!(gif_info.animated);
        assert!(is_animated_image_bytes(&animated_gif));

        let apng = build_minimal_png(64, 48, &[(*b"acTL", &[0, 0, 0, 4, 0, 0, 0, 0])]);
        let apng_info = inspect_image_header(&apng).expect("APNG header must parse");
        assert_eq!(apng_info.format, "png");
        assert_eq!((apng_info.width, apng_info.height), (64, 48));
        assert!(apng_info.animated);

        let mut webp_anim = vec![0_u8; 30];
        webp_anim[0..4].copy_from_slice(b"RIFF");
        webp_anim[8..12].copy_from_slice(b"WEBP");
        webp_anim[12..16].copy_from_slice(b"VP8X");
        webp_anim[20] = 0x02;
        webp_anim[24..27].copy_from_slice(&[0xFF, 0x00, 0x00]);
        webp_anim[27..30].copy_from_slice(&[0x7F, 0x00, 0x00]);
        let webp_info = inspect_image_header(&webp_anim).expect("WebP header must parse");
        assert_eq!(webp_info.format, "webp");
        assert_eq!((webp_info.width, webp_info.height), (256, 128));
        assert!(webp_info.animated);

        let jpeg = [
            0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x04, 0x00, 0x00, 0xFF, 0xC0, 0x00, 0x0B, 0x08, 0x01,
            0xE0, 0x02, 0x80, 0x03, 0x01, 0x11, 0x00, 0xFF, 0xD9,
        ];
        let jpeg_info = inspect_image_header(&jpeg).expect("JPEG SOF0 header must parse");
        assert_eq!(jpeg_info.format, "jpeg");
        assert_eq!((jpeg_info.width, jpeg_info.height), (640, 480));
        assert!(!jpeg_info.animated);
    }

    #[test]
    fn cache_keys_and_posix_uris_are_deterministic_and_domain_separated() {
        let key_a = compute_thumbnail_cache_key(
            "vault:abc",
            "assets/photo.png",
            1024,
            999,
            "os:linux",
            "1",
            ThumbnailBucket::Md,
        );
        let key_b = compute_thumbnail_cache_key(
            "vault:abc",
            "assets/photo.png",
            1024,
            999,
            "os:linux",
            "1",
            ThumbnailBucket::Lg,
        );
        assert_eq!(key_a.len(), 64);
        assert_ne!(key_a, key_b);
        assert_eq!(
            encode_posix_file_uri_bytes(b"/tmp/my photo #1.png").as_deref(),
            Some("file:///tmp/my%20photo%20%231.png")
        );
        assert!(encode_posix_file_uri_bytes(b"relative/path.png").is_none());
    }

    #[test]
    fn inspect_gif_header_returns_dimensions_when_truncated_or_single_frame_exceeds_scan_limit() {
        // 1. Single-frame GIF whose LZW sub-blocks exceed MAX_GIF_ANIMATION_SCAN_BYTES (> 128 KiB).
        let mut large_single_frame = Vec::with_capacity(MAX_GIF_ANIMATION_SCAN_BYTES + 4_096);
        large_single_frame.extend_from_slice(b"GIF89a");
        large_single_frame.extend_from_slice(&800_u16.to_le_bytes());
        large_single_frame.extend_from_slice(&600_u16.to_le_bytes());
        large_single_frame.extend_from_slice(&[0x00, 0x00, 0x00]);
        large_single_frame.extend_from_slice(&[0x2C, 0, 0, 0, 0, 0x20, 0x03, 0x58, 0x02, 0x00, 8]);
        while large_single_frame.len() < MAX_GIF_ANIMATION_SCAN_BYTES + 1_024 {
            large_single_frame.push(0xFF);
            large_single_frame.extend_from_slice(&[0xAB; 0xFF]);
        }
        large_single_frame.push(0x00);
        large_single_frame.push(0x3B);

        let large_info = inspect_image_header(&large_single_frame)
            .expect("single-frame GIF > 128 KiB must still return header dimensions");
        assert_eq!(
            large_info,
            ImageHeaderInfo {
                animated: false,
                format: "gif",
                height: 600,
                width: 800,
            }
        );

        // 2. Prefix truncated at 64 KiB mid-sub-block must still return parsed dimensions.
        let truncated_64kib = &large_single_frame[..64 * 1024];
        let truncated_info = inspect_image_header(truncated_64kib)
            .expect("GIF prefix truncated at 64 KiB must still return header dimensions");
        assert_eq!(
            truncated_info,
            ImageHeaderInfo {
                animated: false,
                format: "gif",
                height: 600,
                width: 800,
            }
        );

        // 3. Extension block truncated before its 0x00 terminator must also return header info.
        let mut truncated_extension = Vec::new();
        truncated_extension.extend_from_slice(b"GIF89a");
        truncated_extension.extend_from_slice(&120_u16.to_le_bytes());
        truncated_extension.extend_from_slice(&90_u16.to_le_bytes());
        truncated_extension.extend_from_slice(&[0x00, 0x00, 0x00]);
        truncated_extension.extend_from_slice(&[0x21, 0xFE, 0x80, 0x41, 0x42]);
        let extension_info = inspect_image_header(&truncated_extension)
            .expect("GIF with truncated extension must still return header dimensions");
        assert_eq!(
            extension_info,
            ImageHeaderInfo {
                animated: false,
                format: "gif",
                height: 90,
                width: 120,
            }
        );
    }

    #[test]
    fn crc32_ieee_table_matches_standard_vector_bit_reference_and_multi_chunk_updates() {
        fn bit_reference_crc32(bytes: &[u8]) -> u32 {
            let mut crc: u32 = 0xFFFF_FFFF;
            for &byte in bytes {
                crc ^= u32::from(byte);
                for _ in 0..8 {
                    let mask = (crc & 1).wrapping_neg();
                    crc = (crc >> 1) ^ (0xEDB8_8320 & mask);
                }
            }
            crc ^ 0xFFFF_FFFF
        }

        assert_eq!(crc32_ieee(b""), 0x0000_0000);
        assert_eq!(crc32_ieee(b"123456789"), 0xCBF4_3926);
        assert_eq!(bit_reference_crc32(b"123456789"), 0xCBF4_3926);

        let all_bytes: Vec<u8> = (0_u8..=255_u8).collect();
        assert_eq!(crc32_ieee(&all_bytes), bit_reference_crc32(&all_bytes));

        for split in [0_usize, 1, 3, 7, 16, 127, 255, 256] {
            let running = crc32_ieee_update(0xFFFF_FFFF, &all_bytes[..split]);
            let combined = crc32_ieee_update(running, &all_bytes[split..]) ^ 0xFFFF_FFFF;
            assert_eq!(
                combined,
                crc32_ieee(&all_bytes),
                "multi-chunk CRC32 must match single-shot at split {split}"
            );
        }

        let chunk_type = *b"IDAT";
        let payload = b"stratomicon-png-chunk-payload";
        let mut concat = Vec::with_capacity(4 + payload.len());
        concat.extend_from_slice(&chunk_type);
        concat.extend_from_slice(payload);
        assert_eq!(crc32_png_chunk(chunk_type, payload), crc32_ieee(&concat));
    }

    #[test]
    fn inspect_png_header_preserves_ihdr_dimensions_when_ancillary_chunk_length_is_max_u32() {
        let mut png = Vec::from(PNG_SIGNATURE);
        let mut ihdr = [0_u8; 13];
        ihdr[0..4].copy_from_slice(&320_u32.to_be_bytes());
        ihdr[4..8].copy_from_slice(&180_u32.to_be_bytes());
        ihdr[8] = 8;
        ihdr[9] = 6;
        png.extend_from_slice(&build_png_chunk(*b"IHDR", &ihdr));
        // Ancillary chunk declaring 0xFFFF_FFFF bytes must stop scanning without discarding IHDR.
        png.extend_from_slice(&0xFFFF_FFFF_u32.to_be_bytes());
        png.extend_from_slice(b"tEXt");
        png.extend_from_slice(&[0_u8; 4]);

        let info = inspect_image_header(&png).expect(
            "valid PNG IHDR must still return dimensions despite oversized ancillary chunk",
        );
        assert_eq!(
            info,
            ImageHeaderInfo {
                animated: false,
                format: "png",
                height: 180,
                width: 320,
            }
        );
    }

    #[test]
    fn sanitize_png_enforces_chunk_phases_singletons_lengths_palette_and_decoded_cap() {
        fn build_custom_png(
            width: u32,
            height: u32,
            bit_depth: u8,
            color_type: u8,
            chunks: &[([u8; 4], &[u8])],
        ) -> Vec<u8> {
            let mut png = Vec::from(PNG_SIGNATURE);
            let mut ihdr = [0_u8; 13];
            ihdr[0..4].copy_from_slice(&width.to_be_bytes());
            ihdr[4..8].copy_from_slice(&height.to_be_bytes());
            ihdr[8] = bit_depth;
            ihdr[9] = color_type;
            png.extend_from_slice(&build_png_chunk(*b"IHDR", &ihdr));
            for &(chunk_type, data) in chunks {
                png.extend_from_slice(&build_png_chunk(chunk_type, data));
            }
            png
        }

        let idat: &[u8] = &[0x78, 0x9C, 0x03, 0x00, 0x00, 0x00, 0x00, 0x01];

        // 1. Valid indexed PNG with sRGB + gAMA + PLTE + tRNS + consecutive IDATs + IEND.
        let valid_indexed = build_custom_png(
            64,
            64,
            8,
            3,
            &[
                (*b"sRGB", &[0]),
                (*b"gAMA", &45_455_u32.to_be_bytes()),
                (*b"PLTE", &[0, 0, 0, 255, 255, 255]),
                (*b"tRNS", &[0, 255]),
                (*b"IDAT", idat),
                (*b"IDAT", idat),
                (*b"IEND", &[]),
            ],
        );
        assert!(sanitize_png_thumbnail(&valid_indexed, MAX_STANDARD_THUMBNAIL_BYTES).is_ok());

        // 2. Indexed PNG missing mandatory PLTE must fail.
        let missing_plte = build_custom_png(64, 64, 8, 3, &[(*b"IDAT", idat), (*b"IEND", &[])]);
        assert_eq!(
            sanitize_png_thumbnail(&missing_plte, MAX_STANDARD_THUMBNAIL_BYTES),
            Err(ThumbnailFormatError::MissingRequiredChunk)
        );

        // 3. Out-of-order sRGB after PLTE, duplicate singletons, and bad chunk lengths must fail.
        let srgb_after_plte = build_custom_png(
            16,
            16,
            8,
            3,
            &[
                (*b"PLTE", &[0, 0, 0]),
                (*b"sRGB", &[0]),
                (*b"IDAT", idat),
                (*b"IEND", &[]),
            ],
        );
        assert_eq!(
            sanitize_png_thumbnail(&srgb_after_plte, MAX_STANDARD_THUMBNAIL_BYTES),
            Err(ThumbnailFormatError::InvalidHeader)
        );

        let dup_gama = build_custom_png(
            16,
            16,
            8,
            6,
            &[
                (*b"gAMA", &45_455_u32.to_be_bytes()),
                (*b"gAMA", &45_455_u32.to_be_bytes()),
                (*b"IDAT", idat),
                (*b"IEND", &[]),
            ],
        );
        assert_eq!(
            sanitize_png_thumbnail(&dup_gama, MAX_STANDARD_THUMBNAIL_BYTES),
            Err(ThumbnailFormatError::InvalidHeader)
        );

        let bad_srgb_len = build_custom_png(
            16,
            16,
            8,
            6,
            &[(*b"sRGB", &[0, 1]), (*b"IDAT", idat), (*b"IEND", &[])],
        );
        assert_eq!(
            sanitize_png_thumbnail(&bad_srgb_len, MAX_STANDARD_THUMBNAIL_BYTES),
            Err(ThumbnailFormatError::InvalidHeader)
        );

        let bad_gama_len = build_custom_png(
            16,
            16,
            8,
            6,
            &[(*b"gAMA", &[0, 1, 2]), (*b"IDAT", idat), (*b"IEND", &[])],
        );
        assert_eq!(
            sanitize_png_thumbnail(&bad_gama_len, MAX_STANDARD_THUMBNAIL_BYTES),
            Err(ThumbnailFormatError::InvalidHeader)
        );

        let bad_plte_mod3 = build_custom_png(
            16,
            16,
            8,
            3,
            &[(*b"PLTE", &[0, 1, 2, 3]), (*b"IDAT", idat), (*b"IEND", &[])],
        );
        assert_eq!(
            sanitize_png_thumbnail(&bad_plte_mod3, MAX_STANDARD_THUMBNAIL_BYTES),
            Err(ThumbnailFormatError::InvalidHeader)
        );

        let oversized_plte = vec![0_u8; 771];
        let bad_plte_len = build_custom_png(
            16,
            16,
            8,
            3,
            &[
                (*b"PLTE", &oversized_plte),
                (*b"IDAT", idat),
                (*b"IEND", &[]),
            ],
        );
        assert_eq!(
            sanitize_png_thumbnail(&bad_plte_len, MAX_STANDARD_THUMBNAIL_BYTES),
            Err(ThumbnailFormatError::InvalidHeader)
        );

        // 4. Non-consecutive IDAT separated by an ancillary chunk must fail.
        let split_idat = build_custom_png(
            16,
            16,
            8,
            6,
            &[
                (*b"IDAT", idat),
                (*b"tEXt", b"k\0v"),
                (*b"IDAT", idat),
                (*b"IEND", &[]),
            ],
        );
        assert_eq!(
            sanitize_png_thumbnail(&split_idat, MAX_STANDARD_THUMBNAIL_BYTES),
            Err(ThumbnailFormatError::InvalidHeader)
        );

        // 5. Decoded pixel footprint cap: 2048x2048 16-bit RGBA (32 MiB) fails; 8-bit RGBA (16 MiB) passes.
        let rgba16_bomb = build_custom_png(2048, 2048, 16, 6, &[(*b"IDAT", idat), (*b"IEND", &[])]);
        assert_eq!(
            sanitize_png_thumbnail(&rgba16_bomb, MAX_STANDARD_THUMBNAIL_BYTES),
            Err(ThumbnailFormatError::InvalidDimensions)
        );
        let rgba8_max = build_custom_png(2048, 2048, 8, 6, &[(*b"IDAT", idat), (*b"IEND", &[])]);
        assert!(sanitize_png_thumbnail(&rgba8_max, MAX_STANDARD_THUMBNAIL_BYTES).is_ok());

        // 6. Per W3C PNG Sec 5.6, tRNS before sRGB/gAMA is valid when PLTE is absent (color types 0/2),
        // while PLTE after tRNS must still be rejected.
        let trns_before_srgb_rgb = build_custom_png(
            16,
            16,
            8,
            2,
            &[
                (*b"tRNS", &[0, 1, 0, 2, 0, 3]),
                (*b"sRGB", &[0]),
                (*b"gAMA", &[0, 0, 0xB1, 0x8F]),
                (*b"IDAT", idat),
                (*b"IEND", &[]),
            ],
        );
        assert!(
            sanitize_png_thumbnail(&trns_before_srgb_rgb, MAX_STANDARD_THUMBNAIL_BYTES).is_ok()
        );
        let trns_before_plte = build_custom_png(
            16,
            16,
            8,
            2,
            &[
                (*b"tRNS", &[0, 1, 0, 2, 0, 3]),
                (*b"PLTE", &[0, 0, 0]),
                (*b"IDAT", idat),
                (*b"IEND", &[]),
            ],
        );
        assert_eq!(
            sanitize_png_thumbnail(&trns_before_plte, MAX_STANDARD_THUMBNAIL_BYTES),
            Err(ThumbnailFormatError::InvalidHeader)
        );
    }

    #[test]
    fn crc32_slicing_by_8_matches_reference_across_all_remainder_lengths() {
        let pattern: Vec<u8> = (0_usize..1024)
            .map(|index| u8::try_from((index * 37 + 13) & 0xFF).expect("masked to u8"))
            .collect();
        for length in 0..=64 {
            let slice = &pattern[..length];
            let mut expected: u32 = 0xFFFF_FFFF;
            for &byte in slice {
                expected ^= u32::from(byte);
                for _ in 0..8 {
                    let mask = (expected & 1).wrapping_neg();
                    expected = (expected >> 1) ^ (0xEDB8_8320 & mask);
                }
            }
            assert_eq!(
                crc32_ieee(slice),
                expected ^ 0xFFFF_FFFF,
                "slicing-by-8 CRC32 mismatch at length {length}"
            );
        }
        assert_eq!(crc32_ieee(b"123456789"), 0xCBF4_3926);
    }
}
