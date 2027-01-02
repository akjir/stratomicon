// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure, `std`-only embedded XMP extraction and lossless container splicing across image formats
//! (`JPEG`, `PNG`, `WebP`, `GIF` read-only, `SVG`) and read-only ISO BMFF video containers
//! (`MP4`, `M4V`, `MOV`), plus header-only video metadata inspection and Immich-compatible `.xmp`
//! sidecar path resolution.

mod gif_svg;
mod isobmff;
mod jpeg;
mod png;
mod sidecar;
mod types;
mod video_header;
mod webp;

use crate::xmp::{XmpError, MAX_XMP_PACKET_BYTES};

pub use crate::image_xmp::isobmff::{
    looks_like_isobmff, parse_isobmff_box_header_streaming, IsoBmffBoxStep, ISO_BMFF_XMP_UUID,
};
pub use crate::image_xmp::jpeg::MAX_JPEG_APP1_XMP_BYTES;
pub use crate::image_xmp::png::{parse_png_itxt_xmp_chunk, PNG_XMP_ITXT_KEYWORD};
pub use crate::image_xmp::sidecar::{
    fallback_xmp_sidecar_path, fallback_xmp_sidecar_path_for_file, is_taggable_audio_path,
    is_taggable_image_path, is_taggable_media_path, is_taggable_video_path, is_xmp_sidecar_path,
    preferred_xmp_sidecar_path, resolve_paired_file_for_xmp, resolve_paired_image_for_xmp,
    resolve_paired_media_for_xmp, strip_xmp_sidecar_extension, TAGGABLE_AUDIO_EXTENSIONS,
    TAGGABLE_IMAGE_EXTENSIONS, TAGGABLE_MEDIA_EXTENSIONS, TAGGABLE_VIDEO_EXTENSIONS,
};
pub use crate::image_xmp::types::{
    ExtractedImageXmp, ImageXmpContainer, ImageXmpError, MAX_EMBEDDED_IMAGE_BYTES,
    MAX_IMAGE_CONTAINER_SCAN_CHUNKS,
};
pub use crate::image_xmp::video_header::{
    inspect_asf_video_header, inspect_avi_video_header, inspect_ebml_video_header,
    inspect_moov_video_header, inspect_mpeg_video_header, inspect_realmedia_video_header,
    VideoHeaderMetadata,
};

/// Detects the embedded XMP container family from leading file bytes.
#[must_use]
pub fn detect_image_xmp_container(bytes: &[u8]) -> ImageXmpContainer {
    if bytes.len() >= 2 && bytes[0] == 0xFF && bytes[1] == 0xD8 {
        return ImageXmpContainer::Jpeg;
    }
    if bytes.len() >= 8 && bytes[..8] == png::PNG_SIGNATURE {
        return ImageXmpContainer::Png;
    }
    if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return ImageXmpContainer::Webp;
    }
    if bytes.len() >= 6 && (&bytes[..6] == b"GIF87a" || &bytes[..6] == b"GIF89a") {
        return ImageXmpContainer::Gif;
    }
    if isobmff::looks_like_isobmff(bytes) {
        return ImageXmpContainer::IsoBmff;
    }
    if gif_svg::looks_like_svg(bytes) {
        return ImageXmpContainer::Svg;
    }
    ImageXmpContainer::Unsupported
}

/// Extracts an embedded XMP packet from leading or full media bytes without decoding pixels or frames.
///
/// Tolerates truncated trailing payloads (such as when scanning a leading `64 KiB` header buffer)
/// while strictly enforcing chunk and XMP packet size caps.
///
/// # Errors
///
/// Returns [`ImageXmpError`] when XMP metadata violates safety bounds or XML security rules.
pub fn extract_embedded_xmp(bytes: &[u8]) -> Result<ExtractedImageXmp, ImageXmpError> {
    match detect_image_xmp_container(bytes) {
        ImageXmpContainer::Jpeg => jpeg::extract_jpeg_xmp(bytes),
        ImageXmpContainer::Png => png::extract_png_xmp(bytes),
        ImageXmpContainer::Webp => webp::extract_webp_xmp(bytes),
        ImageXmpContainer::Gif => gif_svg::extract_gif_xmp(bytes),
        ImageXmpContainer::IsoBmff => isobmff::extract_isobmff_xmp(bytes),
        ImageXmpContainer::Svg => gif_svg::extract_svg_xmp(bytes),
        ImageXmpContainer::Unsupported => Ok(ExtractedImageXmp::None),
    }
}

/// Losslessly splices (inserts, replaces, or removes when `None`) an embedded XMP packet inside
/// `JPEG`, `PNG`, `WebP`, or `SVG` image bytes without re-encoding pixels.
///
/// Returns [`ImageXmpError::UnsupportedContainer`] for formats without safe lossless embedded XMP
/// support (`.bmp`, `.ico`, `.avif`, `.gif`) so callers can cleanly fall back to `.xmp` sidecars.
///
/// # Errors
///
/// Returns [`ImageXmpError`] when `bytes` is oversized/corrupt, the format is unsupported, or
/// `xmp_packet` violates container size or XML security rules.
pub fn splice_embedded_xmp(
    bytes: &[u8],
    xmp_packet: Option<&[u8]>,
) -> Result<Vec<u8>, ImageXmpError> {
    if bytes.len() > MAX_EMBEDDED_IMAGE_BYTES {
        return Err(ImageXmpError::ContainerTooLarge);
    }
    if let Some(packet) = xmp_packet {
        if packet.len() > MAX_XMP_PACKET_BYTES {
            return Err(ImageXmpError::Xmp(XmpError::PacketTooLarge));
        }
    }
    let output = match detect_image_xmp_container(bytes) {
        ImageXmpContainer::Jpeg => jpeg::splice_jpeg_xmp(bytes, xmp_packet)?,
        ImageXmpContainer::Png => png::splice_png_xmp(bytes, xmp_packet)?,
        ImageXmpContainer::Webp => webp::splice_webp_xmp(bytes, xmp_packet)?,
        ImageXmpContainer::Svg => gif_svg::splice_svg_xmp(bytes, xmp_packet)?,
        ImageXmpContainer::Gif | ImageXmpContainer::IsoBmff | ImageXmpContainer::Unsupported => {
            return Err(ImageXmpError::UnsupportedContainer);
        }
    };
    if output.len() > MAX_EMBEDDED_IMAGE_BYTES {
        return Err(ImageXmpError::ContainerTooLarge);
    }
    Ok(output)
}
