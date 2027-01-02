// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Shared container classifications, resource limits, and error types for embedded media XMP
//! extraction and lossless container splicing.

use std::error::Error;
use std::fmt::{Display, Formatter, Result as FmtResult};

use crate::xmp::XmpError;

/// Maximum full image container byte size accepted for in-memory lossless embedded XMP splicing
/// (`32 MiB`, matching `MAX_VAULT_BINARY_BYTES`).
pub const MAX_EMBEDDED_IMAGE_BYTES: usize = 32 * 1024 * 1024;

/// Maximum number of container chunks or segments inspected in a single scan.
pub const MAX_IMAGE_CONTAINER_SCAN_CHUNKS: usize = 4_096;

/// Embedded XMP payload extracted from an image container without decoding pixels.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum ExtractedImageXmp {
    /// Compressed PNG `iTXt` XMP zlib payload (`compression_flag == 1, method == 0`) awaiting
    /// bounded `flate2` inflation in `stratomicon-core`.
    CompressedPngZlib(Vec<u8>),
    /// Container carried no embedded XMP packet.
    None,
    /// Uncompressed UTF-8 XMP RDF/XML packet bytes ready for [`crate::xmp::extract_tags_from_xmp_bytes`].
    RawXml(Vec<u8>),
}

/// Supported media container classification for embedded XMP read/write capabilities.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ImageXmpContainer {
    /// GIF container (read-only embedded XMP extraction; writes use `.xmp` sidecar).
    Gif,
    /// ISO BMFF / `QuickTime` container (`MP4`, `M4V`, `MOV`, `3GP`; read-only `uuid`/`moov.udta.XMP_` extraction; writes use `.xmp` sidecar).
    IsoBmff,
    /// JPEG container (lossless `APP1` XMP read and write).
    Jpeg,
    /// PNG container (lossless `iTXt` XMP read and write).
    Png,
    /// SVG XML container (lossless `<metadata>` XMP read and write).
    Svg,
    /// Container without safe lossless embedded XMP support (such as `.bmp`, `.ico`, `.avif`, `.webm`, `.mkv`, `.ogv`, `.wmv`, `.avi`, `.mpg`, `.mpeg`, `.rm`).
    Unsupported,
    /// WebP RIFF container (lossless `XMP ` chunk + `VP8X` read and write).
    Webp,
}

/// Structured error returned when inspecting or splicing embedded XMP inside an image container.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum ImageXmpError {
    /// Input or output container exceeded [`MAX_EMBEDDED_IMAGE_BYTES`].
    ContainerTooLarge,
    /// Container headers, markers, or chunk lengths were truncated or structurally invalid.
    CorruptContainer,
    /// Container exceeded [`MAX_IMAGE_CONTAINER_SCAN_CHUNKS`].
    TooManyChunks,
    /// Container format does not support safe lossless embedded XMP writing (caller falls back to sidecar).
    UnsupportedContainer,
    /// Embedded XMP packet was invalid or contained forbidden XML declarations.
    Xmp(XmpError),
    /// XMP packet exceeded container limits (such as JPEG's 64 KiB `APP1` segment or Extended XMP).
    XmpPacketTooLargeForContainer,
}

impl Display for ImageXmpError {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        match self {
            Self::ContainerTooLarge => write!(
                formatter,
                "Image container exceeds maximum size of {MAX_EMBEDDED_IMAGE_BYTES} bytes."
            ),
            Self::CorruptContainer => {
                formatter.write_str("Image container is truncated or structurally corrupt.")
            }
            Self::TooManyChunks => {
                formatter.write_str("Image container exceeds maximum scanned chunk count.")
            }
            Self::UnsupportedContainer => formatter.write_str(
                "Image format does not support lossless embedded XMP; use an XMP sidecar.",
            ),
            Self::Xmp(error) => write!(formatter, "{error}"),
            Self::XmpPacketTooLargeForContainer => {
                formatter.write_str("XMP packet exceeds container embedded metadata capacity.")
            }
        }
    }
}

impl Error for ImageXmpError {
    fn source(&self) -> Option<&(dyn Error + 'static)> {
        match self {
            Self::Xmp(error) => Some(error),
            _ => None,
        }
    }
}

impl From<XmpError> for ImageXmpError {
    fn from(value: XmpError) -> Self {
        Self::Xmp(value)
    }
}
