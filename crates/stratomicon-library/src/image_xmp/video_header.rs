// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Header-only video container metadata extraction (playback duration and natural frame dimensions)
//! for ISO BMFF `moov` boxes (`MP4`/`M4V`/`MOV`/`3GP`), EBML (`WebM`/`Matroska`), ASF (`WMV`),
//! RIFF (`AVI`), `MPEG`, and `RealMedia` (`.rm`) containers, delegating strictly to the single-source
//! [`crate::media_probe`] parsers.

use crate::media_probe::{
    inspect_asf_header_summary, inspect_avi_header_summary, inspect_ebml_header_summary,
    inspect_moov_header_summary, inspect_mpeg_header_summary, inspect_realmedia_header_summary,
};

/// Header-only video container metadata (duration and natural frame dimensions) extracted
/// without decoding media samples.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct VideoHeaderMetadata {
    /// Total playback duration in milliseconds, when declared by the container header.
    pub duration_ms: Option<u64>,
    /// Natural video frame height in pixels, when declared by the container header.
    pub height: Option<u32>,
    /// Natural video frame width in pixels, when declared by the container header.
    pub width: Option<u32>,
}

/// Inspects leading `ASF` (`WMV`) container bytes without decoding frames, returning playback
/// duration (minus preroll) and natural video dimensions from the first video stream header.
#[must_use]
pub fn inspect_asf_video_header(bytes: &[u8]) -> Option<VideoHeaderMetadata> {
    summary_to_video_header_metadata(inspect_asf_header_summary(bytes))
}

/// Inspects leading `RIFF` `AVI ` container bytes without decoding frames, returning playback
/// duration and natural video dimensions from `hdrl`.
#[must_use]
pub fn inspect_avi_video_header(bytes: &[u8]) -> Option<VideoHeaderMetadata> {
    summary_to_video_header_metadata(inspect_avi_header_summary(bytes))
}

/// Inspects leading EBML (`WebM` / `Matroska`) container bytes without decoding frames,
/// returning duration from `Segment -> Info` (`TimestampScale` + `Duration`) and natural video
/// dimensions from the first video `Tracks -> TrackEntry -> Video` (`PixelWidth` / `PixelHeight`).
#[must_use]
pub fn inspect_ebml_video_header(bytes: &[u8]) -> Option<VideoHeaderMetadata> {
    summary_to_video_header_metadata(inspect_ebml_header_summary(bytes))
}

/// Inspects an ISO BMFF `moov` box payload without decoding media samples, extracting playback
/// duration from `mvhd` (`timescale`/`duration`) and natural video dimensions from the first
/// video track (`stsd` or `tkhd`).
#[must_use]
pub fn inspect_moov_video_header(moov_payload: &[u8]) -> Option<VideoHeaderMetadata> {
    summary_to_video_header_metadata(inspect_moov_header_summary(moov_payload))
}

/// Inspects leading `MPEG` (`MPEG-PS`/`MPEG-ES`/`MPEG-TS`) video bytes without decoding frames,
/// returning natural video dimensions when declared in a leading sequence header.
#[must_use]
pub fn inspect_mpeg_video_header(bytes: &[u8]) -> Option<VideoHeaderMetadata> {
    summary_to_video_header_metadata(inspect_mpeg_header_summary(bytes))
}

/// Inspects leading `RealMedia` (`RMFF`, `.rm`) container bytes without decoding frames, returning
/// playback duration and natural `RealVideo` dimensions from `PROP` / `MDPR` headers.
#[must_use]
pub fn inspect_realmedia_video_header(bytes: &[u8]) -> Option<VideoHeaderMetadata> {
    summary_to_video_header_metadata(inspect_realmedia_header_summary(bytes))
}

/// Converts a `(duration_ms, width, height)` probe summary tuple into [`VideoHeaderMetadata`].
const fn summary_to_video_header_metadata(
    summary: Option<(Option<u64>, Option<u32>, Option<u32>)>,
) -> Option<VideoHeaderMetadata> {
    match summary {
        Some((duration_ms, width, height)) => Some(VideoHeaderMetadata {
            duration_ms,
            height,
            width,
        }),
        None => None,
    }
}

#[cfg(test)]
mod tests {
    use crate::image_xmp::isobmff::{parse_isobmff_box_header_streaming, IsoBmffBoxStep};

    use super::*;

    const EBML_MAGIC_ID: [u8; 4] = [0x1A, 0x45, 0xDF, 0xA3];

    fn make_isobmff_box(box_type: [u8; 4], payload: &[u8]) -> Vec<u8> {
        let size = u32::try_from(8 + payload.len()).expect("box size");
        let mut out = Vec::with_capacity(8 + payload.len());
        out.extend_from_slice(&size.to_be_bytes());
        out.extend_from_slice(&box_type);
        out.extend_from_slice(payload);
        out
    }

    fn ebml_vint_size(len: usize) -> Vec<u8> {
        if len < 0x7F {
            let byte = u8::try_from(len).unwrap_or(0) | 0x80;
            vec![byte]
        } else {
            let val = u16::try_from(len).unwrap_or(0) | 0x4000;
            val.to_be_bytes().to_vec()
        }
    }

    fn ebml_element(id: &[u8], payload: &[u8]) -> Vec<u8> {
        let mut out = Vec::with_capacity(id.len() + 2 + payload.len());
        out.extend_from_slice(id);
        out.extend_from_slice(&ebml_vint_size(payload.len()));
        out.extend_from_slice(payload);
        out
    }

    #[test]
    fn streaming_isobmff_header_and_moov_video_header_parse_v0_v1_and_eof_boxes() {
        let regular_hdr = [0, 0, 0, 32, b'm', b'o', b'o', b'v'];
        assert_eq!(
            parse_isobmff_box_header_streaming(&regular_hdr, 100),
            Some(IsoBmffBoxStep {
                box_type: *b"moov",
                header_len: 8,
                payload_len: 24,
            })
        );
        let mut large_hdr = vec![0, 0, 0, 1, b'm', b'd', b'a', b't'];
        large_hdr.extend_from_slice(&5_000_000_016_u64.to_be_bytes());
        assert_eq!(
            parse_isobmff_box_header_streaming(&large_hdr, 6_000_000_000),
            Some(IsoBmffBoxStep {
                box_type: *b"mdat",
                header_len: 16,
                payload_len: 5_000_000_000,
            })
        );
        let eof_hdr = [0, 0, 0, 0, b'm', b'd', b'a', b't'];
        assert_eq!(
            parse_isobmff_box_header_streaming(&eof_hdr, 4096),
            Some(IsoBmffBoxStep {
                box_type: *b"mdat",
                header_len: 8,
                payload_len: 4088,
            })
        );
        assert_eq!(
            parse_isobmff_box_header_streaming(&[0, 0, 0, 4, b'f', b'r', b'e', b'e'], 64),
            None
        );

        let mut mvhd_v0 = vec![0_u8; 20];
        mvhd_v0[12..16].copy_from_slice(&1000_u32.to_be_bytes());
        mvhd_v0[16..20].copy_from_slice(&12_500_u32.to_be_bytes());

        let audio_tkhd = vec![0_u8; 84];
        let audio_trak = make_isobmff_box(*b"trak", &make_isobmff_box(*b"tkhd", &audio_tkhd));

        let mut video_tkhd = vec![0_u8; 84];
        video_tkhd[76..78].copy_from_slice(&1920_u16.to_be_bytes());
        video_tkhd[80..82].copy_from_slice(&1080_u16.to_be_bytes());
        let video_trak = make_isobmff_box(*b"trak", &make_isobmff_box(*b"tkhd", &video_tkhd));

        let mut moov_v0 = Vec::new();
        moov_v0.extend_from_slice(&make_isobmff_box(*b"mvhd", &mvhd_v0));
        moov_v0.extend_from_slice(&audio_trak);
        moov_v0.extend_from_slice(&video_trak);
        assert_eq!(
            inspect_moov_video_header(&moov_v0),
            Some(VideoHeaderMetadata {
                duration_ms: Some(12_500),
                height: Some(1080),
                width: Some(1920),
            })
        );

        let mut mvhd_v1 = vec![0_u8; 32];
        mvhd_v1[0] = 1;
        mvhd_v1[20..24].copy_from_slice(&90_000_u32.to_be_bytes());
        mvhd_v1[24..32].copy_from_slice(&270_000_u64.to_be_bytes());

        let mut tkhd_v1 = vec![0_u8; 96];
        tkhd_v1[0] = 1;
        tkhd_v1[88..90].copy_from_slice(&3840_u16.to_be_bytes());
        tkhd_v1[92..94].copy_from_slice(&2160_u16.to_be_bytes());

        let mut moov_v1 = Vec::new();
        moov_v1.extend_from_slice(&make_isobmff_box(*b"mvhd", &mvhd_v1));
        moov_v1.extend_from_slice(&make_isobmff_box(
            *b"trak",
            &make_isobmff_box(*b"tkhd", &tkhd_v1),
        ));
        assert_eq!(
            inspect_moov_video_header(&moov_v1),
            Some(VideoHeaderMetadata {
                duration_ms: Some(3_000),
                height: Some(2160),
                width: Some(3840),
            })
        );
    }

    #[test]
    fn ebml_video_header_parses_webm_duration_and_video_pixel_dimensions() {
        let ebml_header = ebml_element(&EBML_MAGIC_ID, &[0x42, 0x82, 0x84, b'w', b'e', b'b', b'm']);

        let mut info_payload = Vec::new();
        info_payload.extend_from_slice(&ebml_element(
            &[0x2A, 0xD7, 0xB1],
            &1_000_000_u32.to_be_bytes(),
        ));
        info_payload.extend_from_slice(&ebml_element(&[0x44, 0x89], &8450.0_f64.to_be_bytes()));
        let info_el = ebml_element(&[0x15, 0x49, 0xA9, 0x66], &info_payload);

        let audio_entry = ebml_element(&[0xAE], &ebml_element(&[0x83], &[2]));

        let mut video_payload = Vec::new();
        video_payload.extend_from_slice(&ebml_element(&[0xB0], &1280_u16.to_be_bytes()));
        video_payload.extend_from_slice(&ebml_element(&[0xBA], &720_u16.to_be_bytes()));
        let mut video_track_payload = Vec::new();
        video_track_payload.extend_from_slice(&ebml_element(&[0x83], &[1]));
        video_track_payload.extend_from_slice(&ebml_element(&[0xE0], &video_payload));
        let video_entry = ebml_element(&[0xAE], &video_track_payload);

        let mut tracks_payload = Vec::new();
        tracks_payload.extend_from_slice(&audio_entry);
        tracks_payload.extend_from_slice(&video_entry);
        let tracks_el = ebml_element(&[0x16, 0x54, 0xAE, 0x6B], &tracks_payload);

        let mut webm = Vec::new();
        webm.extend_from_slice(&ebml_header);
        webm.extend_from_slice(&[0x18, 0x53, 0x80, 0x67]);
        webm.extend_from_slice(&[0x01, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF]);
        webm.extend_from_slice(&info_el);
        webm.extend_from_slice(&tracks_el);

        assert_eq!(
            inspect_ebml_video_header(&webm),
            Some(VideoHeaderMetadata {
                duration_ms: Some(8_450),
                height: Some(720),
                width: Some(1280),
            })
        );
        assert_eq!(inspect_ebml_video_header(b"not-ebml"), None);
    }
}
