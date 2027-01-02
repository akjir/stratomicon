// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Single-source, allocation-free container magic-byte sniffer and MIME-to-container security
//! matcher shared by bounded media probing (`media_probe`) and pre-dispatch OS thumbnailer guards
//! (`stratomicon-core`).

use crate::media_probe::asf::ASF_HEADER_OBJECT_GUID;
use crate::media_probe::ebml::EBML_MAGIC;
use crate::media_probe::flac::FLAC_MAGIC;
use crate::media_probe::image::{sniff_svg_or_html_prefix, SvgSniffKind};
use crate::media_probe::isobmff::{is_isobmff_image_ftyp, looks_like_isobmff, parse_ftyp_info};
use crate::media_probe::mpeg::looks_like_mpeg_video;
use crate::media_probe::mpeg_adts::{parse_adts_frame_header, parse_mpeg_audio_frame_header};
use crate::media_probe::ogg::OGG_MAGIC;
use crate::media_probe::realmedia::REALMEDIA_MAGIC;
use crate::media_probe::riff::RIFF_MAGIC;

/// Canonical 8-byte PNG signature.
const PNG_MAGIC: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];

/// Coarse leading magic-byte container family detected from a header sample.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum MediaContainerFamily {
    /// Raw `ADTS AAC` audio frame stream (`0xFFFx`).
    AudioAdtsAac,
    /// Native `FLAC` audio stream (`fLaC`).
    AudioFlac,
    /// `MP3` / `MPEG` audio (`ID3` or valid Layer I/II/III frame header).
    AudioMpeg,
    /// `Ogg` container carrying audio or video (`OggS`).
    AudioOrVideoOgg,
    /// `RIFF WAVE` audio container.
    AudioWave,
    /// Executable binary (`ELF`, `PE`/`MZ`, `Mach-O`, `WASM`, `#!`) or active `HTML`/`<script>`.
    HostileOrNonMedia,
    /// Windows `BMP` image (`BM` + valid DIB header size).
    ImageBmp,
    /// `GIF87a` or `GIF89a` image.
    ImageGif,
    /// Windows `ICO` icon directory (`00 00 01 00` + bounded entry count).
    ImageIco,
    /// `ISO BMFF` still or animated image (`AVIF`, `HEIC`, `HEIF`).
    ImageIsoBmff,
    /// `JPEG` image (`FF D8 FF`).
    ImageJpeg,
    /// `PNG` or `APNG` image.
    ImagePng,
    /// `SVG` XML document (including `<!DOCTYPE svg` or `<!ENTITY` variants).
    ImageSvgXml,
    /// `TIFF` image (`II*\0` or `MM\0*`).
    ImageTiff,
    /// `RIFF WEBP` image.
    ImageWebp,
    /// `PDF` document (`%PDF-`).
    Pdf,
    /// Unrecognized or truncated container signature.
    Unknown,
    /// `ASF` (`Advanced Systems Format`: `.wmv`, `.wma`).
    VideoAsf,
    /// `RIFF AVI ` container.
    VideoAvi,
    /// `EBML` container (`WebM`, `Matroska`).
    VideoEbml,
    /// `Flash Video` container (`FLV\x01`).
    VideoFlv,
    /// `MPEG-1`/`MPEG-2` Program Stream, Elementary Video Stream, or `188`-byte Transport Stream.
    VideoMpeg,
    /// `ISO BMFF` / `QuickTime` timed video or audio (`MP4`, `M4V`, `M4A`, `MOV`, `3GP`).
    VideoOrAudioIsoBmff,
    /// `RealNetworks` `RealMedia` File Format (`.RMF`).
    VideoRealMedia,
}

impl MediaContainerFamily {
    /// Returns a static, privacy-safe lowercase diagnostic identifier for logging.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::AudioAdtsAac => "adts_aac",
            Self::AudioFlac => "flac",
            Self::AudioMpeg => "mpeg_audio",
            Self::AudioOrVideoOgg => "ogg",
            Self::AudioWave => "wav",
            Self::HostileOrNonMedia => "hostile_or_non_media",
            Self::ImageBmp => "bmp",
            Self::ImageGif => "gif",
            Self::ImageIco => "ico",
            Self::ImageIsoBmff => "isobmff_image",
            Self::ImageJpeg => "jpeg",
            Self::ImagePng => "png",
            Self::ImageSvgXml => "svg_xml",
            Self::ImageTiff => "tiff",
            Self::ImageWebp => "webp",
            Self::Pdf => "pdf",
            Self::Unknown => "unknown",
            Self::VideoAsf => "asf",
            Self::VideoAvi => "avi",
            Self::VideoEbml => "ebml",
            Self::VideoFlv => "flv",
            Self::VideoMpeg => "mpeg_video",
            Self::VideoOrAudioIsoBmff => "isobmff_media",
            Self::VideoRealMedia => "realmedia",
        }
    }
}

/// Verifies whether `normalized_mime` (lowercase bare `type/subtype`) matches `detected` container
/// magic bytes before invoking unsandboxed OS thumbnailers or trusting MIME declarations.
///
/// Always rejects `image/svg+xml`, `MediaContainerFamily::ImageSvgXml`, and
/// `MediaContainerFamily::HostileOrNonMedia`.
#[must_use]
pub fn mime_matches_media_container(normalized_mime: &str, detected: MediaContainerFamily) -> bool {
    if normalized_mime == "image/svg+xml"
        || matches!(
            detected,
            MediaContainerFamily::ImageSvgXml | MediaContainerFamily::HostileOrNonMedia
        )
    {
        return false;
    }

    match normalized_mime {
        "image/png" => detected == MediaContainerFamily::ImagePng,
        "image/jpeg" => detected == MediaContainerFamily::ImageJpeg,
        "image/gif" => detected == MediaContainerFamily::ImageGif,
        "image/webp" => detected == MediaContainerFamily::ImageWebp,
        "image/bmp" => detected == MediaContainerFamily::ImageBmp,
        "image/tiff" => detected == MediaContainerFamily::ImageTiff,
        "image/x-icon" | "image/vnd.microsoft.icon" => detected == MediaContainerFamily::ImageIco,
        "image/heic" | "image/heif" | "image/avif" => matches!(
            detected,
            MediaContainerFamily::ImageIsoBmff | MediaContainerFamily::VideoOrAudioIsoBmff
        ),
        "application/pdf" => detected == MediaContainerFamily::Pdf,
        "video/mp4" | "video/quicktime" | "video/x-m4v" | "video/3gpp" | "video/3gp" => {
            detected == MediaContainerFamily::VideoOrAudioIsoBmff
        }
        "video/webm" | "video/x-matroska" | "video/matroska" | "audio/webm" => {
            detected == MediaContainerFamily::VideoEbml
        }
        "video/x-msvideo" | "video/vnd.avi" => detected == MediaContainerFamily::VideoAvi,
        "video/x-ms-wmv" | "video/x-ms-asf" | "application/vnd.ms-asf" | "audio/x-ms-wma" => {
            detected == MediaContainerFamily::VideoAsf
        }
        "video/x-flv" => detected == MediaContainerFamily::VideoFlv,
        "video/mpeg" | "video/mp2t" => detected == MediaContainerFamily::VideoMpeg,
        "application/vnd.rn-realmedia"
        | "application/vnd.rn-realmedia-vbr"
        | "video/vnd.rn-realvideo" => detected == MediaContainerFamily::VideoRealMedia,
        "audio/flac" => detected == MediaContainerFamily::AudioFlac,
        "audio/wav" | "audio/x-wav" | "audio/vnd.wave" => {
            detected == MediaContainerFamily::AudioWave
        }
        "audio/ogg" | "audio/opus" | "video/ogg" => {
            detected == MediaContainerFamily::AudioOrVideoOgg
        }
        "audio/mpeg" => detected == MediaContainerFamily::AudioMpeg,
        "audio/mp4" | "audio/x-m4a" => detected == MediaContainerFamily::VideoOrAudioIsoBmff,
        "audio/aac" => matches!(
            detected,
            MediaContainerFamily::AudioAdtsAac | MediaContainerFamily::VideoOrAudioIsoBmff
        ),
        _ => true,
    }
}

/// Classifies leading header bytes into a coarse [`MediaContainerFamily`] without allocating
/// heap buffers or decoding payloads.
#[must_use]
pub fn sniff_media_container_family(sample: &[u8]) -> MediaContainerFamily {
    if sample.is_empty() {
        return MediaContainerFamily::Unknown;
    }
    if sample.starts_with(&PNG_MAGIC) {
        return MediaContainerFamily::ImagePng;
    }
    if sample.len() >= 3 && sample[0] == 0xFF && sample[1] == 0xD8 && sample[2] == 0xFF {
        return MediaContainerFamily::ImageJpeg;
    }
    if sample.starts_with(b"GIF87a") || sample.starts_with(b"GIF89a") {
        return MediaContainerFamily::ImageGif;
    }
    if sample.len() >= 12 && sample.starts_with(&RIFF_MAGIC) {
        return match &sample[8..12] {
            b"WEBP" => MediaContainerFamily::ImageWebp,
            b"AVI " => MediaContainerFamily::VideoAvi,
            b"WAVE" => MediaContainerFamily::AudioWave,
            _ => MediaContainerFamily::Unknown,
        };
    }
    if looks_like_bmp_header(sample) {
        return MediaContainerFamily::ImageBmp;
    }
    if sample.starts_with(b"II*\0") || sample.starts_with(b"MM\0*") {
        return MediaContainerFamily::ImageTiff;
    }
    if sample.starts_with(b"%PDF-") {
        return MediaContainerFamily::Pdf;
    }
    if let Some(ftyp) = parse_ftyp_info(sample) {
        return if is_isobmff_image_ftyp(&ftyp) {
            MediaContainerFamily::ImageIsoBmff
        } else {
            MediaContainerFamily::VideoOrAudioIsoBmff
        };
    }
    if looks_like_isobmff(sample) {
        return MediaContainerFamily::VideoOrAudioIsoBmff;
    }
    if sample.starts_with(&EBML_MAGIC) {
        return MediaContainerFamily::VideoEbml;
    }
    if sample.starts_with(&ASF_HEADER_OBJECT_GUID) {
        return MediaContainerFamily::VideoAsf;
    }
    if looks_like_realmedia_header(sample) {
        return MediaContainerFamily::VideoRealMedia;
    }
    if sample.starts_with(&OGG_MAGIC) {
        return MediaContainerFamily::AudioOrVideoOgg;
    }
    if sample.starts_with(&FLAC_MAGIC) {
        return MediaContainerFamily::AudioFlac;
    }
    if sample.len() >= 4 && &sample[0..4] == b"FLV\x01" {
        return MediaContainerFamily::VideoFlv;
    }
    if looks_like_mpeg_video(sample) {
        return MediaContainerFamily::VideoMpeg;
    }
    if looks_like_ico_header(sample) {
        return MediaContainerFamily::ImageIco;
    }
    if sample.starts_with(b"ID3") {
        return MediaContainerFamily::AudioMpeg;
    }
    if sample.len() >= 7
        && sample[0] == 0xFF
        && (sample[1] & 0xF6) == 0xF0
        && parse_adts_frame_header(sample).is_some()
    {
        return MediaContainerFamily::AudioAdtsAac;
    }
    if sample.len() >= 4
        && sample[0] == 0xFF
        && (sample[1] & 0xE0) == 0xE0
        && parse_mpeg_audio_frame_header(sample).is_some()
    {
        return MediaContainerFamily::AudioMpeg;
    }
    if looks_like_executable_magic(sample) {
        return MediaContainerFamily::HostileOrNonMedia;
    }
    match sniff_svg_or_html_prefix(sample) {
        SvgSniffKind::Svg | SvgSniffKind::ForbiddenXmlConstruct => {
            MediaContainerFamily::ImageSvgXml
        }
        SvgSniffKind::HtmlOrScript => MediaContainerFamily::HostileOrNonMedia,
        SvgSniffKind::NotSvg => MediaContainerFamily::Unknown,
    }
}

/// Returns true when leading bytes begin with a structurally valid `BMP` signature (`BM` + valid DIB).
fn looks_like_bmp_header(sample: &[u8]) -> bool {
    if sample.len() < 14 || !sample.starts_with(b"BM") {
        return false;
    }
    if sample.len() < 18 {
        return true;
    }
    let dib_size = u32::from_le_bytes([sample[14], sample[15], sample[16], sample[17]]);
    matches!(dib_size, 12 | 40 | 52 | 56 | 108 | 124)
}

/// Returns true when leading bytes match an executable binary (`ELF`, `PE`/`MZ`, `Mach-O`, `WASM`, `#!`).
fn looks_like_executable_magic(sample: &[u8]) -> bool {
    if sample.starts_with(b"\x7FELF")
        || sample.starts_with(b"MZ")
        || sample.starts_with(b"#!")
        || sample.starts_with(b"\x00asm")
    {
        return true;
    }
    sample.len() >= 4
        && matches!(
            &sample[0..4],
            [0xFE, 0xED, 0xFA, 0xCE | 0xCF]
                | [0xCE | 0xCF, 0xFA, 0xED, 0xFE]
                | [0xCA, 0xFE, 0xBA, 0xBE]
        )
}

/// Returns true when leading bytes match a valid Windows `ICO` icon directory (`00 00 01 00`).
fn looks_like_ico_header(sample: &[u8]) -> bool {
    if sample.len() < 6 || sample[0..4] != [0x00, 0x00, 0x01, 0x00] {
        return false;
    }
    let entry_count = u16::from_le_bytes([sample[4], sample[5]]);
    if entry_count == 0 || entry_count > 256 {
        return false;
    }
    // Reserved byte in the first ICONDIRENTRY must be zero when present.
    sample.get(9).is_none_or(|&reserved| reserved == 0)
}

/// Returns true when leading bytes match a structurally valid `RealMedia` (`.RMF`) header chunk.
fn looks_like_realmedia_header(sample: &[u8]) -> bool {
    if sample.len() < 8 || !sample.starts_with(&REALMEDIA_MAGIC) {
        return false;
    }
    let header_size = u32::from_be_bytes([sample[4], sample[5], sample[6], sample[7]]);
    header_size >= 18
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sniffs_video_audio_image_and_classic_mov_containers_accurately() {
        let classic_mov = [
            0, 0, 0, 8, b'w', b'i', b'd', b'e', 0, 0, 0, 8, b'm', b'd', b'a', b't',
        ];
        assert_eq!(
            sniff_media_container_family(&classic_mov),
            MediaContainerFamily::VideoOrAudioIsoBmff
        );
        assert!(mime_matches_media_container(
            "video/quicktime",
            MediaContainerFamily::VideoOrAudioIsoBmff
        ));

        // Corrupt ftyp box size (< 16, != 0) must not be treated as valid ISO BMFF.
        let bad_ftyp = [
            0, 0, 0, 4, b'f', b't', b'y', b'p', b'i', b's', b'o', b'm', 0, 0, 0, 0,
        ];
        assert_eq!(
            sniff_media_container_family(&bad_ftyp),
            MediaContainerFamily::Unknown
        );

        let rm_header = [
            b'.', b'R', b'M', b'F', 0, 0, 0, 18, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1,
        ];
        assert_eq!(
            sniff_media_container_family(&rm_header),
            MediaContainerFamily::VideoRealMedia
        );
        assert!(mime_matches_media_container(
            "application/vnd.rn-realmedia",
            MediaContainerFamily::VideoRealMedia
        ));

        // ICO with valid count and reserved == 0 passes; MPEG picture code with count == 0 does not.
        let mut valid_ico = vec![0x00, 0x00, 0x01, 0x00, 0x01, 0x00];
        valid_ico.extend_from_slice(&[16, 16, 0, 0, 1, 0, 32, 0, 0, 0, 0, 0, 22, 0, 0, 0]);
        assert_eq!(
            sniff_media_container_family(&valid_ico),
            MediaContainerFamily::ImageIco
        );
        assert!(mime_matches_media_container(
            "image/x-icon",
            MediaContainerFamily::ImageIco
        ));
        assert!(!mime_matches_media_container(
            "image/x-icon",
            MediaContainerFamily::Unknown
        ));
    }

    #[test]
    fn blocks_comment_padded_svg_html_and_executable_payloads_beyond_512_bytes() {
        let mut padded_svg = b"<?xml version=\"1.0\"?><!-- ".to_vec();
        padded_svg.resize(padded_svg.len() + 700, b'A');
        padded_svg.extend_from_slice(b" --><svg xmlns=\"http://www.w3.org/2000/svg\"></svg>");
        assert_eq!(
            sniff_media_container_family(&padded_svg),
            MediaContainerFamily::ImageSvgXml
        );
        assert!(!mime_matches_media_container(
            "image/png",
            MediaContainerFamily::ImageSvgXml
        ));
        assert!(!mime_matches_media_container(
            "image/svg+xml",
            MediaContainerFamily::ImageSvgXml
        ));

        let mut padded_html = b"<!-- ".to_vec();
        padded_html.resize(padded_html.len() + 700, b'B');
        padded_html.extend_from_slice(b" --><!DOCTYPE html><html><script>alert(1)</script></html>");
        assert_eq!(
            sniff_media_container_family(&padded_html),
            MediaContainerFamily::HostileOrNonMedia
        );
        assert!(!mime_matches_media_container(
            "video/mp4",
            MediaContainerFamily::HostileOrNonMedia
        ));

        for exe in [
            &b"\x7FELF\x02\x01\x01\x00"[..],
            &b"MZ\x90\x00\x03\x00\x00\x00"[..],
            &b"#!/bin/sh\necho pwn\n"[..],
            &b"\x00asm\x01\x00\x00\x00"[..],
            &b"\xCF\xFA\xED\xFE\x07\x00\x00\x01"[..],
        ] {
            assert_eq!(
                sniff_media_container_family(exe),
                MediaContainerFamily::HostileOrNonMedia
            );
        }
    }
}
