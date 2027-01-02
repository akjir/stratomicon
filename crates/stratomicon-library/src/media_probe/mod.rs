// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure `std`-only container, codec, and image header inspection for Stratomicon media diagnostics.
//!
//! Performs zero filesystem or network I/O. Callers with disk descriptors read a bounded leading
//! sample (`<= 64 KiB`), consult [`inspect_media_header_follow_up`] for optional bounded seeks
//! (ISO BMFF `moov`, large EBML `Tracks`, or large `ID3v2` tag skip), and produce a privacy-safe
//! [`MediaProbeReport`] without ever reading full media payloads or user metadata tags.

mod asf;
mod ebml;
mod flac;
mod image;
mod isobmff;
mod isobmff_codecs;
mod mpeg;
mod mpeg_adts;
mod ogg;
mod realmedia;
mod riff;
mod sniff;
mod types;

pub use self::asf::ASF_HEADER_OBJECT_GUID;
pub use self::isobmff::looks_like_isobmff;
pub use self::isobmff_codecs::{parse_isobmff_box_header_streaming, IsoBmffBoxStep};
pub use self::mpeg::{looks_like_mpeg_video, MPEG_PS_PACK_START_CODE, MPEG_VIDEO_SEQ_START_CODE};
pub use self::realmedia::REALMEDIA_MAGIC;
pub use self::sniff::{
    mime_matches_media_container, sniff_media_container_family, MediaContainerFamily,
};
pub use self::types::{
    compute_bitrate_kbps, is_security_or_integrity_probe_issue, MediaProbeAudioTrack,
    MediaProbeFollowUp, MediaProbeImageInfo, MediaProbeKind, MediaProbeReport,
    MediaProbeVideoTrack, MAX_MEDIA_PROBE_AUDIO_TRACKS, MAX_MEDIA_PROBE_BOXES,
    MAX_MEDIA_PROBE_EBML_BYTES, MAX_MEDIA_PROBE_HEADER_BYTES, MAX_MEDIA_PROBE_ID3V2_SKIP_BYTES,
    MAX_MEDIA_PROBE_ISSUES, MAX_MEDIA_PROBE_MOOV_BYTES, MAX_MEDIA_PROBE_VIDEO_TRACKS,
};

pub(crate) use self::asf::inspect_asf_header_summary;
pub(crate) use self::ebml::inspect_ebml_header_summary;
pub(crate) use self::isobmff::inspect_moov_header_summary;
pub(crate) use self::isobmff_codecs::parse_isobmff_box_header;
pub(crate) use self::mpeg::inspect_mpeg_header_summary;
pub(crate) use self::realmedia::inspect_realmedia_header_summary;
pub(crate) use self::riff::inspect_avi_header_summary;

use self::asf::{inspect_asf_header_size, probe_asf_bytes};
use self::ebml::{ebml_sample_needs_extended_read, probe_ebml_bytes, EBML_MAGIC};
use self::flac::{probe_flac_bytes, FLAC_MAGIC};
use self::image::try_probe_image_bytes;
use self::isobmff::{
    finalize_isobmff_report, is_isobmff_image_ftyp, looks_like_any_isobmff, parse_ftyp_info,
    probe_isobmff_bytes,
};
use self::mpeg::probe_mpeg_bytes;
use self::mpeg_adts::{parse_id3v2_end_offset, try_probe_mpeg_or_adts};
use self::ogg::{probe_ogg_bytes, OGG_MAGIC};
use self::realmedia::{inspect_realmedia_header_size, probe_realmedia_bytes};
use self::riff::{inspect_avi_header_size, probe_avi_bytes, probe_wav_bytes, RIFF_MAGIC};

/// Finalizes a streaming ISO BMFF (`MP4`/`M4V`/`MOV`/`M4A`/`3GP`) probe from separately read
/// `ftyp` and bounded `moov` buffers without requiring `mdat` bytes in memory.
#[must_use]
pub fn finalize_isobmff_media_probe(
    ftyp_bytes: Option<&[u8]>,
    moov_payload: Option<&[u8]>,
    moov_placement: Option<&str>,
    moov_issue: Option<&str>,
    size_bytes: u64,
    extension: &str,
    declared_mime: &str,
) -> MediaProbeReport {
    let mut report = MediaProbeReport::new(size_bytes, extension, declared_mime);
    let ftyp = ftyp_bytes.and_then(parse_ftyp_info);
    finalize_isobmff_report(
        ftyp.as_ref(),
        moov_payload,
        moov_placement,
        moov_issue,
        &mut report,
    );
    apply_extension_mismatch_check(&mut report);
    report
}

/// Inspects a leading file header sample (`<= 64 KiB`) and advises an I/O caller whether a bounded
/// streaming follow-up read or ISO BMFF box seek is needed to inspect full container/codec headers.
#[must_use]
pub fn inspect_media_header_follow_up(sample: &[u8], size_bytes: u64) -> MediaProbeFollowUp {
    if sample.is_empty() || size_bytes <= u64::try_from(sample.len()).unwrap_or(u64::MAX) {
        return MediaProbeFollowUp::None;
    }
    if looks_like_any_isobmff(sample) {
        if let Some(ftyp) = parse_ftyp_info(sample) {
            if is_isobmff_image_ftyp(&ftyp) {
                return MediaProbeFollowUp::None;
            }
        }
        return MediaProbeFollowUp::ScanIsoBmffMoov;
    }
    if sample.starts_with(&EBML_MAGIC) {
        if ebml_sample_needs_extended_read(sample) {
            return MediaProbeFollowUp::ReadRange {
                max_bytes: MAX_MEDIA_PROBE_EBML_BYTES,
                offset: 0,
            };
        }
        return MediaProbeFollowUp::None;
    }
    if let Some(asf_header_size) = inspect_asf_header_size(sample) {
        let sample_len_u64 = u64::try_from(sample.len()).unwrap_or(u64::MAX);
        if asf_header_size > sample_len_u64 {
            let max_bytes = usize::try_from(asf_header_size)
                .unwrap_or(MAX_MEDIA_PROBE_EBML_BYTES)
                .min(MAX_MEDIA_PROBE_EBML_BYTES);
            return MediaProbeFollowUp::ReadRange {
                max_bytes,
                offset: 0,
            };
        }
        return MediaProbeFollowUp::None;
    }
    if let Some(rm_header_size) = inspect_realmedia_header_size(sample) {
        let sample_len_u64 = u64::try_from(sample.len()).unwrap_or(u64::MAX);
        if rm_header_size > sample_len_u64 {
            let max_bytes = usize::try_from(rm_header_size)
                .unwrap_or(MAX_MEDIA_PROBE_EBML_BYTES)
                .min(MAX_MEDIA_PROBE_EBML_BYTES);
            return MediaProbeFollowUp::ReadRange {
                max_bytes,
                offset: 0,
            };
        }
        return MediaProbeFollowUp::None;
    }
    if let Some(avi_header_size) = inspect_avi_header_size(sample) {
        let sample_len_u64 = u64::try_from(sample.len()).unwrap_or(u64::MAX);
        if avi_header_size > sample_len_u64 {
            let max_bytes = usize::try_from(avi_header_size)
                .unwrap_or(MAX_MEDIA_PROBE_EBML_BYTES)
                .min(MAX_MEDIA_PROBE_EBML_BYTES);
            return MediaProbeFollowUp::ReadRange {
                max_bytes,
                offset: 0,
            };
        }
        return MediaProbeFollowUp::None;
    }
    if let Some(id3_end) = parse_id3v2_end_offset(sample) {
        if id3_end >= sample.len() {
            let offset = u64::try_from(id3_end).unwrap_or(u64::MAX);
            if offset < size_bytes {
                return MediaProbeFollowUp::ReadRange {
                    max_bytes: MAX_MEDIA_PROBE_HEADER_BYTES,
                    offset,
                };
            }
        }
    }
    MediaProbeFollowUp::None
}

/// Inspects an in-memory leading media/image buffer (or a range read after an `ID3v2` tag) and
/// returns a complete privacy-safe [`MediaProbeReport`].
#[must_use]
pub fn probe_media_bytes(
    bytes: &[u8],
    size_bytes: u64,
    extension: &str,
    declared_mime: &str,
) -> MediaProbeReport {
    probe_media_bytes_at_offset(bytes, 0, size_bytes, extension, declared_mime)
}

/// Inspects `bytes` read starting at `stream_offset` inside a file of `size_bytes`.
#[must_use]
pub fn probe_media_bytes_at_offset(
    bytes: &[u8],
    stream_offset: u64,
    size_bytes: u64,
    extension: &str,
    declared_mime: &str,
) -> MediaProbeReport {
    let mut report = MediaProbeReport::new(size_bytes, extension, declared_mime);
    if size_bytes == 0 || bytes.is_empty() {
        report.push_issue("empty_file");
        return report;
    }

    if stream_offset > 0 {
        if !try_probe_mpeg_or_adts(bytes, stream_offset, &mut report) {
            report.push_issue("unrecognized_container");
        }
        apply_extension_mismatch_check(&mut report);
        return report;
    }

    if bytes.starts_with(&EBML_MAGIC) {
        probe_ebml_bytes(bytes, &mut report);
    } else if bytes.starts_with(&ASF_HEADER_OBJECT_GUID) {
        probe_asf_bytes(bytes, &mut report);
    } else if bytes.starts_with(&REALMEDIA_MAGIC) {
        probe_realmedia_bytes(bytes, &mut report);
    } else if bytes.starts_with(&FLAC_MAGIC) {
        probe_flac_bytes(bytes, &mut report);
    } else if bytes.starts_with(&OGG_MAGIC) {
        probe_ogg_bytes(bytes, &mut report);
    } else if bytes.len() >= 12 && bytes.starts_with(&RIFF_MAGIC) && &bytes[8..12] == b"WAVE" {
        probe_wav_bytes(bytes, &mut report);
    } else if bytes.len() >= 12 && bytes.starts_with(&RIFF_MAGIC) && &bytes[8..12] == b"AVI " {
        probe_avi_bytes(bytes, &mut report);
    } else if looks_like_any_isobmff(bytes) {
        probe_isobmff_bytes(bytes, &mut report);
    } else if looks_like_mpeg_video(bytes) {
        probe_mpeg_bytes(bytes, &mut report);
    } else if try_probe_image_bytes(bytes, &mut report) {
        // Populated by image prober.
    } else if try_probe_mpeg_or_adts(bytes, 0, &mut report) {
        // Populated by MPEG/ADTS audio prober.
    } else {
        report.push_issue("unrecognized_container");
    }

    apply_extension_mismatch_check(&mut report);
    report
}

/// Evaluates whether the detected container contradicts the declared lowercase file extension.
fn apply_extension_mismatch_check(report: &mut MediaProbeReport) {
    if report.extension.is_empty() || report.container == "unknown" {
        return;
    }
    let container = report.container.as_str();
    let expected_matches = match report.extension.as_str() {
        ".mp4" | ".m4v" | ".mov" | ".m4a" | ".3gp" => {
            matches!(container, "mp4" | "m4v" | "mov" | "m4a" | "3gp")
        }
        ".mkv" | ".webm" => matches!(container, "matroska" | "webm"),
        ".ogg" | ".ogv" | ".opus" => container == "ogg",
        ".flac" => container == "flac" || container == "ogg",
        ".wav" => container == "wav",
        ".avi" => container == "avi",
        ".mpeg" | ".mpg" => container == "mpeg",
        ".rm" => container == "realmedia",
        ".wmv" => container == "asf",
        ".mp3" => container == "mp3",
        ".aac" => matches!(container, "adts_aac" | "m4a" | "mp4"),
        ".png" => container == "png",
        ".jpg" | ".jpeg" => container == "jpeg",
        ".webp" => container == "webp",
        ".gif" => container == "gif",
        ".bmp" => container == "bmp",
        ".avif" => container == "avif",
        ".heic" | ".heif" => container == "heif",
        ".ico" => container == "ico",
        ".svg" => container == "svg",
        _ => true,
    };
    if !expected_matches {
        report.extension_mismatch = true;
        report.push_issue("container_extension_mismatch");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn isobmff_box(box_type: [u8; 4], payload: &[u8]) -> Vec<u8> {
        let size = u32::try_from(8 + payload.len()).expect("box size");
        let mut out = Vec::with_capacity(8 + payload.len());
        out.extend_from_slice(&size.to_be_bytes());
        out.extend_from_slice(&box_type);
        out.extend_from_slice(payload);
        out
    }

    fn ebml_vint_size(length: usize) -> Vec<u8> {
        if length < 0x7F {
            vec![u8::try_from(length).unwrap_or(0) | 0x80]
        } else {
            let val = u16::try_from(length).unwrap_or(0) | 0x4000;
            val.to_be_bytes().to_vec()
        }
    }

    fn ebml_el(id: &[u8], payload: &[u8]) -> Vec<u8> {
        let mut out = Vec::with_capacity(id.len() + 2 + payload.len());
        out.extend_from_slice(id);
        out.extend_from_slice(&ebml_vint_size(payload.len()));
        out.extend_from_slice(payload);
        out
    }

    fn build_mp4_video_audio_fixture(
        audio_fourcc: [u8; 4],
        audio_child_box: Option<Vec<u8>>,
        moov_after_mdat: bool,
    ) -> Vec<u8> {
        let ftyp = isobmff_box(*b"ftyp", b"isom\x00\x00\x02\x00isommp42");

        // mvhd v0: timescale 1000, duration 10000 -> 10_000 ms
        let mut mvhd = vec![0_u8; 20];
        mvhd[12..16].copy_from_slice(&1000_u32.to_be_bytes());
        mvhd[16..20].copy_from_slice(&10_000_u32.to_be_bytes());

        // Video trak: avc1 + avcC (High@4.0 -> avc1.640028), 1920x1080, 30 fps
        let mut avcc_payload = vec![1, 0x64, 0x00, 0x28, 0xFF];
        avcc_payload.push(0xE0);
        let avcc_box = isobmff_box(*b"avcC", &avcc_payload);
        let mut avc1_entry = vec![0_u8; 78];
        avc1_entry[24..26].copy_from_slice(&1920_u16.to_be_bytes());
        avc1_entry[26..28].copy_from_slice(&1080_u16.to_be_bytes());
        avc1_entry.extend_from_slice(&avcc_box);
        let mut video_stsd = vec![0, 0, 0, 0, 0, 0, 0, 1];
        video_stsd.extend_from_slice(&isobmff_box(*b"avc1", &avc1_entry));

        let mut video_stts = vec![0, 0, 0, 0, 0, 0, 0, 1];
        video_stts.extend_from_slice(&300_u32.to_be_bytes());
        video_stts.extend_from_slice(&3000_u32.to_be_bytes());

        let mut video_stbl = isobmff_box(*b"stsd", &video_stsd);
        video_stbl.extend_from_slice(&isobmff_box(*b"stts", &video_stts));
        let video_minf = isobmff_box(*b"minf", &isobmff_box(*b"stbl", &video_stbl));
        let mut video_mdhd = vec![0_u8; 24];
        video_mdhd[12..16].copy_from_slice(&90_000_u32.to_be_bytes());
        let mut video_hdlr = vec![0_u8; 24];
        video_hdlr[8..12].copy_from_slice(b"vide");
        let mut video_mdia = isobmff_box(*b"mdhd", &video_mdhd);
        video_mdia.extend_from_slice(&isobmff_box(*b"hdlr", &video_hdlr));
        video_mdia.extend_from_slice(&video_minf);
        let video_trak = isobmff_box(*b"trak", &isobmff_box(*b"mdia", &video_mdia));

        // Audio trak
        let mut audio_entry = vec![0_u8; 28];
        audio_entry[16..18].copy_from_slice(&2_u16.to_be_bytes());
        audio_entry[18..20].copy_from_slice(&16_u16.to_be_bytes());
        audio_entry[24..26].copy_from_slice(&48_000_u16.to_be_bytes());
        if let Some(child) = audio_child_box {
            audio_entry.extend_from_slice(&child);
        }
        let mut audio_stsd = vec![0, 0, 0, 0, 0, 0, 0, 1];
        audio_stsd.extend_from_slice(&isobmff_box(audio_fourcc, &audio_entry));
        let audio_minf = isobmff_box(
            *b"minf",
            &isobmff_box(*b"stbl", &isobmff_box(*b"stsd", &audio_stsd)),
        );
        let mut audio_hdlr = vec![0_u8; 24];
        audio_hdlr[8..12].copy_from_slice(b"soun");
        let mut audio_mdia = isobmff_box(*b"hdlr", &audio_hdlr);
        audio_mdia.extend_from_slice(&audio_minf);
        let audio_trak = isobmff_box(*b"trak", &isobmff_box(*b"mdia", &audio_mdia));

        let mut moov_payload = isobmff_box(*b"mvhd", &mvhd);
        moov_payload.extend_from_slice(&video_trak);
        moov_payload.extend_from_slice(&audio_trak);
        let moov = isobmff_box(*b"moov", &moov_payload);
        let mdat = isobmff_box(*b"mdat", &[0_u8; 64]);

        let mut file = ftyp;
        if moov_after_mdat {
            file.extend_from_slice(&mdat);
            file.extend_from_slice(&moov);
        } else {
            file.extend_from_slice(&moov);
            file.extend_from_slice(&mdat);
        }
        file
    }

    #[test]
    fn probes_mp4_h264_aac_and_ac3_with_moov_placement_and_streaming_follow_up() {
        // ESDS carrying OTI 0x40 (MPEG-4 Audio), avgBitrate 128000, AudioSpecificConfig AAC-LC 48kHz stereo.
        // AOT=2 (00010), freqIdx=3 (0011), ch=2 (0010) -> byte0=0x11, byte1=0x90.
        let esds_payload = vec![
            0, 0, 0, 0, // FullBox version/flags
            0x03, 23, 0x00, 0x01, 0x00, // ES_DescrTag
            0x04, 15, 0x40, 0x15, 0, 0, 0, 0, 0x02, 0x00, 0, 0x00, 0x01, 0xF4,
            0x00, // DecoderConfig (128000 bps)
            0x05, 2, 0x11, 0x90, // DecSpecificInfo (AAC-LC, 48kHz, 2ch)
        ];
        let mp4 = build_mp4_video_audio_fixture(
            *b"mp4a",
            Some(isobmff_box(*b"esds", &esds_payload)),
            false,
        );
        let report = probe_media_bytes(&mp4, 1_000_000, ".mp4", "video/mp4");
        assert_eq!(report.media_kind, MediaProbeKind::Video);
        assert_eq!(report.container, "mp4");
        assert_eq!(report.container_brand.as_deref(), Some("isom"));
        assert_eq!(report.moov_placement.as_deref(), Some("faststart"));
        assert_eq!(report.duration_ms, Some(10_000));
        assert_eq!(report.bitrate_kbps, Some(800));
        assert!(!report.extension_mismatch);
        assert!(
            report.issues.is_empty(),
            "unexpected issues: {:?}",
            report.issues
        );
        assert_eq!(report.video_tracks.len(), 1);
        assert_eq!(report.video_tracks[0].codec_name, "H.264");
        assert_eq!(
            report.video_tracks[0].codec_rfc6381.as_deref(),
            Some("avc1.640028")
        );
        assert_eq!(report.video_tracks[0].width, Some(1920));
        assert_eq!(report.video_tracks[0].height, Some(1080));
        assert_eq!(report.video_tracks[0].fps_x100, Some(3000));
        assert_eq!(report.audio_tracks.len(), 1);
        assert_eq!(report.audio_tracks[0].codec_name, "AAC-LC");
        assert_eq!(
            report.audio_tracks[0].codec_rfc6381.as_deref(),
            Some("mp4a.40.2")
        );
        assert_eq!(report.audio_tracks[0].sample_rate_hz, Some(48_000));
        assert_eq!(report.audio_tracks[0].channels, Some(2));
        assert_eq!(report.audio_tracks[0].bitrate_kbps, Some(128));

        // MP4 with AC-3 audio and moov at EOF.
        let mp4_ac3 = build_mp4_video_audio_fixture(*b"ac-3", None, true);
        let ac3_report = probe_media_bytes(&mp4_ac3, mp4_ac3.len() as u64, ".mp4", "video/mp4");
        assert_eq!(ac3_report.moov_placement.as_deref(), Some("eof"));
        assert_eq!(ac3_report.audio_tracks[0].codec_id, "ac-3");
        assert_eq!(ac3_report.audio_tracks[0].codec_name, "AC-3");
        assert_eq!(
            ac3_report.audio_tracks[0].codec_rfc6381.as_deref(),
            Some("ac-3")
        );

        // Follow-up check requests ScanIsoBmffMoov when sample is smaller than total file size.
        assert_eq!(
            inspect_media_header_follow_up(&mp4_ac3[..24], 5_000_000),
            MediaProbeFollowUp::ScanIsoBmffMoov
        );
    }

    #[test]
    fn probes_ebml_matroska_hevc_dts_and_webm_vp9_opus() {
        let ebml_hdr = ebml_el(&EBML_MAGIC, &ebml_el(&[0x42, 0x82], b"matroska"));
        let mut info = ebml_el(&[0x2A, 0xD7, 0xB1], &1_000_000_u32.to_be_bytes());
        info.extend_from_slice(&ebml_el(&[0x44, 0x89], &15_000.0_f64.to_be_bytes()));

        let mut video_box = ebml_el(&[0xB0], &3840_u16.to_be_bytes());
        video_box.extend_from_slice(&ebml_el(&[0xBA], &2160_u16.to_be_bytes()));
        let mut video_track = ebml_el(&[0x83], &[1]);
        video_track.extend_from_slice(&ebml_el(&[0x86], b"V_MPEGH/ISO/HEVC"));
        video_track.extend_from_slice(&ebml_el(&[0x23, 0xE3, 0x83], &41_666_667_u32.to_be_bytes()));
        video_track.extend_from_slice(&ebml_el(&[0xE0], &video_box));

        let mut audio_box = ebml_el(&[0xB5], &48_000.0_f32.to_be_bytes());
        audio_box.extend_from_slice(&ebml_el(&[0x9F], &[6]));
        audio_box.extend_from_slice(&ebml_el(&[0x62, 0x64], &[24]));
        let mut audio_track = ebml_el(&[0x83], &[2]);
        audio_track.extend_from_slice(&ebml_el(&[0x86], b"A_DTS"));
        audio_track.extend_from_slice(&ebml_el(&[0xE1], &audio_box));

        let sub_track = ebml_el(&[0x83], &[17]);

        let mut tracks = ebml_el(&[0xAE], &video_track);
        tracks.extend_from_slice(&ebml_el(&[0xAE], &audio_track));
        tracks.extend_from_slice(&ebml_el(&[0xAE], &sub_track));

        let mut seg_payload = ebml_el(&[0x15, 0x49, 0xA9, 0x66], &info);
        seg_payload.extend_from_slice(&ebml_el(&[0x16, 0x54, 0xAE, 0x6B], &tracks));

        let mut mkv = ebml_hdr;
        mkv.extend_from_slice(&[0x18, 0x53, 0x80, 0x67]);
        mkv.extend_from_slice(&[0x01, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF]);
        mkv.extend_from_slice(&seg_payload);

        let report = probe_media_bytes(&mkv, mkv.len() as u64, ".mkv", "video/x-matroska");
        assert_eq!(report.container, "matroska");
        assert_eq!(report.container_brand.as_deref(), Some("matroska"));
        assert_eq!(report.duration_ms, Some(15_000));
        assert_eq!(report.subtitle_track_count, 1);
        assert_eq!(report.video_tracks[0].codec_name, "HEVC");
        assert_eq!(report.video_tracks[0].width, Some(3840));
        assert_eq!(report.video_tracks[0].height, Some(2160));
        assert_eq!(report.video_tracks[0].fps_x100, Some(2400));
        assert_eq!(report.audio_tracks[0].codec_id, "A_DTS");
        assert_eq!(report.audio_tracks[0].codec_name, "DTS");
        assert_eq!(report.audio_tracks[0].sample_rate_hz, Some(48_000));
        assert_eq!(report.audio_tracks[0].channels, Some(6));
        assert_eq!(report.audio_tracks[0].bit_depth, Some(24));

        // Container mismatch: MKV bytes named `.mp4`.
        let mismatched = probe_media_bytes(&mkv, mkv.len() as u64, ".mp4", "video/mp4");
        assert!(mismatched.extension_mismatch);
        assert!(mismatched
            .issues
            .iter()
            .any(|issue| issue == "container_extension_mismatch"));
    }

    #[test]
    fn probes_ogg_opus_flac_wav_extensible_adpcm_mp3_and_adts_aac() {
        // 1. Ogg Opus BOS page.
        let mut opus_payload = Vec::new();
        opus_payload.extend_from_slice(b"OpusHead");
        opus_payload.push(1); // version
        opus_payload.push(2); // channels
        opus_payload.extend_from_slice(&0_u16.to_le_bytes()); // pre-skip
        opus_payload.extend_from_slice(&48_000_u32.to_le_bytes());
        opus_payload.extend_from_slice(&[0; 3]);
        let mut ogg_page = Vec::new();
        ogg_page.extend_from_slice(b"OggS");
        ogg_page.push(0); // version
        ogg_page.push(0x02); // BOS
        ogg_page.extend_from_slice(&[0; 20]);
        ogg_page.push(1); // 1 segment
        ogg_page.push(u8::try_from(opus_payload.len()).expect("len"));
        ogg_page.extend_from_slice(&opus_payload);
        let opus_report =
            probe_media_bytes(&ogg_page, ogg_page.len() as u64, ".opus", "audio/opus");
        assert_eq!(opus_report.container, "ogg");
        assert_eq!(opus_report.detected_mime.as_deref(), Some("audio/opus"));
        assert_eq!(opus_report.audio_tracks[0].codec_name, "Opus");
        assert_eq!(opus_report.audio_tracks[0].channels, Some(2));
        assert_eq!(opus_report.audio_tracks[0].sample_rate_hz, Some(48_000));

        // 2. Native FLAC (44100 Hz, 2ch, 16-bit, 441000 samples = 10s).
        let mut flac = Vec::new();
        flac.extend_from_slice(b"fLaC");
        flac.extend_from_slice(&[0x80, 0x00, 0x00, 34]);
        let mut streaminfo = vec![0_u8; 34];
        let sr = 44_100_u32;
        streaminfo[10] = u8::try_from((sr >> 12) & 0xFF).unwrap_or(0);
        streaminfo[11] = u8::try_from((sr >> 4) & 0xFF).unwrap_or(0);
        // lower 4 bits of sr (4), channels-1=1 (001), top bit of bps-1 (15 -> 01111 -> top 0)
        streaminfo[12] = u8::try_from(((sr & 0x0F) << 4) | (1 << 1)).unwrap_or(0);
        streaminfo[13] = 0xF0; // lower 4 bits of bps-1=15, top 4 bits of total_samples=0
        let samples = 441_000_u32.to_be_bytes();
        streaminfo[14..18].copy_from_slice(&samples);
        flac.extend_from_slice(&streaminfo);
        let flac_report = probe_media_bytes(&flac, 1_000_000, ".flac", "audio/flac");
        assert_eq!(flac_report.container, "flac");
        assert_eq!(flac_report.duration_ms, Some(10_000));
        assert_eq!(flac_report.audio_tracks[0].sample_rate_hz, Some(44_100));
        assert_eq!(flac_report.audio_tracks[0].channels, Some(2));
        assert_eq!(flac_report.audio_tracks[0].bit_depth, Some(16));

        // 3. WAV IMA ADPCM (unsupported format tag 0x0011).
        let mut wav_fmt = Vec::new();
        wav_fmt.extend_from_slice(&0x0011_u16.to_le_bytes()); // IMA ADPCM
        wav_fmt.extend_from_slice(&2_u16.to_le_bytes());
        wav_fmt.extend_from_slice(&44_100_u32.to_le_bytes());
        wav_fmt.extend_from_slice(&44_100_u32.to_le_bytes());
        wav_fmt.extend_from_slice(&1024_u16.to_le_bytes());
        wav_fmt.extend_from_slice(&4_u16.to_le_bytes());
        let mut wav = Vec::new();
        wav.extend_from_slice(b"RIFF");
        wav.extend_from_slice(&36_u32.to_le_bytes());
        wav.extend_from_slice(b"WAVE");
        wav.extend_from_slice(b"fmt ");
        wav.extend_from_slice(&16_u32.to_le_bytes());
        wav.extend_from_slice(&wav_fmt);
        wav.extend_from_slice(b"data");
        wav.extend_from_slice(&88_200_u32.to_le_bytes());
        let wav_report = probe_media_bytes(&wav, 88_244, ".wav", "audio/wav");
        assert_eq!(wav_report.container, "wav");
        assert_eq!(wav_report.audio_tracks[0].codec_name, "IMA ADPCM");
        assert_eq!(wav_report.duration_ms, Some(2_000));
        assert!(wav_report
            .issues
            .iter()
            .any(|issue| issue == "unsupported_wav_format_tag"));

        // 4. MP3 with ID3v2 header + two MPEG-1 Layer III 128kbps 44.1kHz stereo frames (417 bytes each).
        let mut mp3 = Vec::new();
        mp3.extend_from_slice(b"ID3\x03\x00\x00\x00\x00\x00\x0A"); // 10-byte payload
        mp3.extend_from_slice(&[0_u8; 10]);
        let mut frame = vec![0_u8; 417];
        frame[0] = 0xFF;
        frame[1] = 0xFB; // MPEG1 Layer III, no CRC
        frame[2] = 0x90; // 128 kbps, 44100 Hz, padding=0
        frame[3] = 0x00; // Stereo
        mp3.extend_from_slice(&frame);
        mp3.extend_from_slice(&frame);
        let mp3_report = probe_media_bytes(&mp3, 160_020, ".mp3", "audio/mpeg");
        assert_eq!(mp3_report.container, "mp3");
        assert_eq!(mp3_report.audio_tracks[0].codec_name, "MP3");
        assert_eq!(mp3_report.audio_tracks[0].sample_rate_hz, Some(44_100));
        assert_eq!(mp3_report.audio_tracks[0].bitrate_kbps, Some(128));
        assert_eq!(mp3_report.audio_tracks[0].channels, Some(2));
        assert_eq!(mp3_report.duration_ms, Some(10_000));

        // 5. ADTS AAC-LC 48kHz stereo (two 16-byte synthetic ADTS frames).
        let mut adts_frame = vec![0_u8; 16];
        adts_frame[0] = 0xFF;
        adts_frame[1] = 0xF1; // MPEG-4 ADTS, layer 0, no CRC
                              // profile=1 (AAC-LC: 01), freqIdx=3 (48kHz: 0011), priv=0, ch_high=0 -> 0100_1100 = 0x4C
        adts_frame[2] = 0x4C;
        // ch_low=2 (10), ..., frame_len=16 -> bits in bytes 3..5
        adts_frame[3] = 0x80;
        adts_frame[4] = 0x02; // 16 >> 3 = 2
        adts_frame[5] = 0x1F;
        let mut aac = adts_frame.clone();
        aac.extend_from_slice(&adts_frame);
        let aac_report = probe_media_bytes(&aac, aac.len() as u64, ".aac", "audio/aac");
        assert_eq!(aac_report.container, "adts_aac");
        assert_eq!(aac_report.audio_tracks[0].codec_name, "AAC-LC");
        assert_eq!(
            aac_report.audio_tracks[0].codec_rfc6381.as_deref(),
            Some("mp4a.40.2")
        );
        assert_eq!(aac_report.audio_tracks[0].sample_rate_hz, Some(48_000));
        assert_eq!(aac_report.audio_tracks[0].channels, Some(2));
    }

    #[test]
    fn probes_images_png_jpeg_webp_gif_bmp_avif_ico_svg_and_edge_cases() {
        // 1. PNG 8-bit RGBA with APNG acTL (3 frames).
        let mut png = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
        png.extend_from_slice(&13_u32.to_be_bytes());
        png.extend_from_slice(b"IHDR");
        png.extend_from_slice(&640_u32.to_be_bytes());
        png.extend_from_slice(&480_u32.to_be_bytes());
        png.extend_from_slice(&[8, 6, 0, 0, 0]);
        png.extend_from_slice(&[0; 4]); // CRC placeholder
        png.extend_from_slice(&8_u32.to_be_bytes());
        png.extend_from_slice(b"acTL");
        png.extend_from_slice(&3_u32.to_be_bytes());
        png.extend_from_slice(&0_u32.to_be_bytes());
        png.extend_from_slice(&[0; 4]);
        let png_report = probe_media_bytes(&png, png.len() as u64, ".png", "image/png");
        assert_eq!(png_report.media_kind, MediaProbeKind::Image);
        let png_img = png_report.image.expect("png image info");
        assert_eq!(png_img.width, Some(640));
        assert_eq!(png_img.height, Some(480));
        assert_eq!(png_img.bit_depth, Some(8));
        assert_eq!(png_img.color_space.as_deref(), Some("RGBA"));
        assert_eq!(png_img.has_alpha, Some(true));
        assert!(png_img.animated);
        assert_eq!(png_img.frame_count_hint, Some(3));

        // 2. Progressive JPEG 1200x800 YCbCr.
        let jpeg = vec![
            0xFF, 0xD8, // SOI
            0xFF, 0xC2, // SOF2 Progressive
            0x00, 0x11, // length
            8,    // precision
            0x03, 0x20, // height 800
            0x04, 0xB0, // width 1200
            3,    // components (YCbCr)
            0, 0, 0, 0, 0, 0, 0, 0, 0,
        ];
        let jpeg_report = probe_media_bytes(&jpeg, jpeg.len() as u64, ".jpg", "image/jpeg");
        let jpeg_img = jpeg_report.image.expect("jpeg image info");
        assert_eq!(jpeg_img.width, Some(1200));
        assert_eq!(jpeg_img.height, Some(800));
        assert_eq!(jpeg_img.compression.as_deref(), Some("Progressive JPEG"));
        assert_eq!(jpeg_img.color_space.as_deref(), Some("YCbCr"));
        assert_eq!(jpeg_img.has_alpha, Some(false));

        // 3. Animated WebP VP8X with alpha.
        let mut webp = Vec::new();
        webp.extend_from_slice(b"RIFF\x20\x00\x00\x00WEBPVP8X\x0A\x00\x00\x00");
        webp.extend_from_slice(&[0x12, 0, 0, 0]); // alpha + animated
        webp.extend_from_slice(&[0xFF, 0x01, 0x00]); // width-1 = 511 -> 512
        webp.extend_from_slice(&[0xFF, 0x00, 0x00]); // height-1 = 255 -> 256
        let webp_report = probe_media_bytes(&webp, webp.len() as u64, ".webp", "image/webp");
        let webp_img = webp_report.image.expect("webp image info");
        assert_eq!(webp_img.width, Some(512));
        assert_eq!(webp_img.height, Some(256));
        assert!(webp_img.animated);
        assert_eq!(webp_img.has_alpha, Some(true));

        // 4. AVIF with ispe + av1C (10-bit).
        let ispe = isobmff_box(
            *b"ispe",
            &[0, 0, 0, 0, 0, 0, 0x04, 0x00, 0, 0, 0x03, 0x00], // 1024x768
        );
        let av1c = isobmff_box(*b"av1C", &[0x81, 0x04, 0x4C, 0x00]); // high_bitdepth=1 -> 10-bit
        let mut ipco_payload = ispe;
        ipco_payload.extend_from_slice(&av1c);
        let iprp = isobmff_box(*b"iprp", &isobmff_box(*b"ipco", &ipco_payload));
        let mut meta_payload = vec![0, 0, 0, 0];
        meta_payload.extend_from_slice(&iprp);
        let mut avif = isobmff_box(*b"ftyp", b"avif\x00\x00\x00\x00avifmif1");
        avif.extend_from_slice(&isobmff_box(*b"meta", &meta_payload));
        let avif_report = probe_media_bytes(&avif, avif.len() as u64, ".avif", "image/avif");
        assert_eq!(avif_report.media_kind, MediaProbeKind::Image);
        assert_eq!(avif_report.container, "avif");
        let avif_img = avif_report.image.expect("avif image info");
        assert_eq!(avif_img.width, Some(1024));
        assert_eq!(avif_img.height, Some(768));
        assert_eq!(avif_img.bit_depth, Some(10));
        assert_eq!(avif_img.compression.as_deref(), Some("AV1"));

        // 5. SVG with XML declaration and viewBox.
        let svg = b"<?xml version=\"1.0\"?><svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 1200 600\"></svg>";
        let svg_report = probe_media_bytes(svg, svg.len() as u64, ".svg", "image/svg+xml");
        let svg_img = svg_report.image.expect("svg image info");
        assert_eq!(svg_img.width, Some(1200));
        assert_eq!(svg_img.height, Some(600));
        assert_eq!(svg_img.color_space.as_deref(), Some("Vector"));

        // 6. Empty and unrecognized files.
        let empty = probe_media_bytes(&[], 0, ".mp4", "video/mp4");
        assert!(empty.issues.iter().any(|issue| issue == "empty_file"));
        let garbage =
            probe_media_bytes(b"<!doctype html><html>404</html>", 31, ".mp4", "video/mp4");
        assert!(garbage
            .issues
            .iter()
            .any(|issue| issue == "unrecognized_container"));

        // 7. GIF89a animated with transparency, BMP 32-bit RGBA, and ICO multi-entry.
        let mut gif = Vec::new();
        gif.extend_from_slice(b"GIF89a");
        gif.extend_from_slice(&120_u16.to_le_bytes());
        gif.extend_from_slice(&80_u16.to_le_bytes());
        gif.extend_from_slice(&[0x70, 0x00, 0x00]); // 8-bit color, no GCT
        gif.extend_from_slice(&[0x21, 0xF9, 0x04, 0x01, 0, 0, 0, 0x00]); // GCE transparent
        gif.extend_from_slice(&[0x2C, 0, 0, 0, 0, 10, 0, 10, 0, 0, 2, 0]); // frame 1
        gif.extend_from_slice(&[0x2C, 0, 0, 0, 0, 10, 0, 10, 0, 0, 2, 0]); // frame 2
        gif.push(0x3B);
        let gif_report = probe_media_bytes(&gif, gif.len() as u64, ".gif", "image/gif");
        let gif_img = gif_report.image.expect("gif image info");
        assert!(gif_img.animated);
        assert_eq!(gif_img.has_alpha, Some(true));
        assert_eq!(gif_img.width, Some(120));
        assert_eq!(gif_img.height, Some(80));

        let mut bmp = vec![0_u8; 54];
        bmp[0..2].copy_from_slice(b"BM");
        bmp[14..18].copy_from_slice(&40_u32.to_le_bytes());
        bmp[18..22].copy_from_slice(&320_i32.to_le_bytes());
        bmp[22..26].copy_from_slice(&(-240_i32).to_le_bytes());
        bmp[28..30].copy_from_slice(&32_u16.to_le_bytes());
        let bmp_report = probe_media_bytes(&bmp, bmp.len() as u64, ".bmp", "image/bmp");
        let bmp_img = bmp_report.image.expect("bmp image info");
        assert_eq!(bmp_img.width, Some(320));
        assert_eq!(bmp_img.height, Some(240));
        assert_eq!(bmp_img.bit_depth, Some(32));
        assert_eq!(bmp_img.has_alpha, Some(true));

        let mut ico = vec![0x00, 0x00, 0x01, 0x00, 0x02, 0x00];
        let mut entry16 = vec![0_u8; 16];
        entry16[0] = 16;
        entry16[1] = 16;
        entry16[6..8].copy_from_slice(&32_u16.to_le_bytes());
        let mut entry256 = vec![0_u8; 16];
        entry256[0] = 0; // 256px
        entry256[1] = 0; // 256px
        entry256[6..8].copy_from_slice(&32_u16.to_le_bytes());
        ico.extend_from_slice(&entry16);
        ico.extend_from_slice(&entry256);
        let ico_report = probe_media_bytes(&ico, ico.len() as u64, ".ico", "image/x-icon");
        let ico_img = ico_report.image.expect("ico image info");
        assert_eq!(ico_img.width, Some(256));
        assert_eq!(ico_img.height, Some(256));
        assert_eq!(ico_img.frame_count_hint, Some(2));
    }

    #[test]
    fn probes_avi_wav_extensible_m4a_alac_and_finalize_isobmff_issues() {
        // 1. WAV Extensible IEEE Float.
        let mut fmt = Vec::new();
        fmt.extend_from_slice(&0xFFFE_u16.to_le_bytes());
        fmt.extend_from_slice(&2_u16.to_le_bytes());
        fmt.extend_from_slice(&48_000_u32.to_le_bytes());
        fmt.extend_from_slice(&384_000_u32.to_le_bytes());
        fmt.extend_from_slice(&8_u16.to_le_bytes());
        fmt.extend_from_slice(&32_u16.to_le_bytes());
        fmt.extend_from_slice(&22_u16.to_le_bytes()); // cbSize
        fmt.extend_from_slice(&32_u16.to_le_bytes()); // valid bits
        fmt.extend_from_slice(&3_u32.to_le_bytes()); // channel mask
        fmt.extend_from_slice(&[
            0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10, 0x00, 0x80, 0x00, 0x00, 0xAA, 0x00, 0x38,
            0x9B, 0x71,
        ]);
        let mut wav = Vec::new();
        wav.extend_from_slice(b"RIFF\x40\x00\x00\x00WAVEfmt ");
        wav.extend_from_slice(&u32::try_from(fmt.len()).expect("len").to_le_bytes());
        wav.extend_from_slice(&fmt);
        let wav_ext = probe_media_bytes(&wav, 384_100, ".wav", "audio/wav");
        assert_eq!(wav_ext.audio_tracks[0].codec_id, "ieee_float_extensible");
        assert!(
            wav_ext.issues.is_empty(),
            "IEEE float extensible should be supported"
        );

        // 2. AVI with H264 video and PCM audio.
        let mut avih = vec![0_u8; 56];
        avih[0..4].copy_from_slice(&33_333_u32.to_le_bytes()); // ~30fps
        avih[16..20].copy_from_slice(&300_u32.to_le_bytes()); // 10s
        avih[32..36].copy_from_slice(&1280_u32.to_le_bytes());
        avih[36..40].copy_from_slice(&720_u32.to_le_bytes());
        let mut stream_header = vec![0_u8; 56];
        stream_header[0..4].copy_from_slice(b"vids");
        stream_header[4..8].copy_from_slice(b"H264");
        let mut stream_format = vec![0_u8; 40];
        stream_format[4..8].copy_from_slice(&1280_u32.to_le_bytes());
        stream_format[8..12].copy_from_slice(&720_u32.to_le_bytes());
        stream_format[16..20].copy_from_slice(b"H264");
        let mut strl_body = b"strl".to_vec();
        strl_body.extend_from_slice(b"strh");
        strl_body.extend_from_slice(&56_u32.to_le_bytes());
        strl_body.extend_from_slice(&stream_header);
        strl_body.extend_from_slice(b"strf");
        strl_body.extend_from_slice(&40_u32.to_le_bytes());
        strl_body.extend_from_slice(&stream_format);
        let mut hdrl_body = b"hdrl".to_vec();
        hdrl_body.extend_from_slice(b"avih");
        hdrl_body.extend_from_slice(&56_u32.to_le_bytes());
        hdrl_body.extend_from_slice(&avih);
        hdrl_body.extend_from_slice(b"LIST");
        hdrl_body.extend_from_slice(&u32::try_from(strl_body.len()).expect("len").to_le_bytes());
        hdrl_body.extend_from_slice(&strl_body);
        let mut avi = b"RIFF\x00\x01\x00\x00AVI LIST".to_vec();
        avi.extend_from_slice(&u32::try_from(hdrl_body.len()).expect("len").to_le_bytes());
        avi.extend_from_slice(&hdrl_body);
        let avi_report = probe_media_bytes(&avi, 1_000_000, ".avi", "video/x-msvideo");
        assert_eq!(avi_report.container, "avi");
        assert_eq!(avi_report.video_tracks[0].codec_name, "H.264");
        assert_eq!(avi_report.video_tracks[0].width, Some(1280));
        assert_eq!(avi_report.video_tracks[0].height, Some(720));

        // 3. Streaming finalize with moov_too_large issue and M4A brand.
        let ftyp_m4a = isobmff_box(*b"ftyp", b"M4A \x00\x00\x00\x00M4A mp42");
        let finalized = finalize_isobmff_media_probe(
            Some(&ftyp_m4a),
            None,
            None,
            Some("moov_too_large"),
            50_000_000,
            ".m4a",
            "audio/mp4",
        );
        assert_eq!(finalized.container, "m4a");
        assert_eq!(finalized.media_kind, MediaProbeKind::Audio);
        assert!(finalized
            .issues
            .iter()
            .any(|issue| issue == "moov_too_large"));
        assert!(!finalized
            .issues
            .iter()
            .any(|issue| issue == "no_media_tracks"));

        // 4. Hostile deeply nested `iprp` boxes must terminate cleanly without stack overflow.
        let mut nested_iprp = isobmff_box(*b"ispe", &[0; 12]);
        for _ in 0..256 {
            nested_iprp = isobmff_box(*b"iprp", &nested_iprp);
        }
        let mut meta_payload = vec![0, 0, 0, 0];
        meta_payload.extend_from_slice(&nested_iprp);
        let mut hostile_avif = isobmff_box(*b"ftyp", b"avif\x00\x00\x00\x00avifmif1");
        hostile_avif.extend_from_slice(&isobmff_box(*b"meta", &meta_payload));
        let hostile_report = probe_media_bytes(
            &hostile_avif,
            hostile_avif.len() as u64,
            ".avif",
            "image/avif",
        );
        assert_eq!(hostile_report.container, "avif");
        assert_eq!(hostile_report.media_kind, MediaProbeKind::Image);

        // 5. Large ID3v2 tag (> 64 KiB) triggers ReadRange follow-up past tag boundary.
        let mut large_id3 = vec![0_u8; 64];
        large_id3[0..3].copy_from_slice(b"ID3");
        large_id3[3] = 3;
        large_id3[6..10].copy_from_slice(&[0x00, 0x08, 0x00, 0x00]);
        assert_eq!(
            inspect_media_header_follow_up(&large_id3, 500_000),
            MediaProbeFollowUp::ReadRange {
                max_bytes: MAX_MEDIA_PROBE_HEADER_BYTES,
                offset: 131_082,
            }
        );
    }

    fn esds_descriptor(tag: u8, payload: &[u8]) -> Vec<u8> {
        let mut out = Vec::with_capacity(payload.len() + 5);
        out.push(tag);
        let length = payload.len();
        if length < 0x80 {
            out.push(u8::try_from(length).expect("short esds length"));
        } else {
            out.push(u8::try_from(((length >> 7) & 0x7F) | 0x80).expect("high esds length"));
            out.push(u8::try_from(length & 0x7F).expect("low esds length"));
        }
        out.extend_from_slice(payload);
        out
    }

    fn build_esds_box(
        object_type_indication: u8,
        avg_bitrate_bps: u32,
        specific_info: &[u8],
    ) -> Vec<u8> {
        let mut decoder_config = Vec::with_capacity(13 + specific_info.len() + 5);
        decoder_config.push(object_type_indication);
        decoder_config.push(0x15); // audio stream
        decoder_config.extend_from_slice(&[0, 0, 0]); // bufferSizeDB
        decoder_config.extend_from_slice(&avg_bitrate_bps.to_be_bytes()); // maxBitrate
        decoder_config.extend_from_slice(&avg_bitrate_bps.to_be_bytes()); // avgBitrate
        if !specific_info.is_empty() {
            decoder_config.extend_from_slice(&esds_descriptor(0x05, specific_info));
        }
        let mut elementary_stream = vec![0x00, 0x02, 0x00]; // ES_ID=2, flags=0
        elementary_stream.extend_from_slice(&esds_descriptor(0x04, &decoder_config));

        let mut full_box_payload = vec![0, 0, 0, 0];
        full_box_payload.extend_from_slice(&esds_descriptor(0x03, &elementary_stream));
        isobmff_box(*b"esds", &full_box_payload)
    }

    fn build_vorbis_ident_packet(
        channels: u8,
        sample_rate_hz: u32,
        nominal_bitrate_bps: i32,
    ) -> Vec<u8> {
        let mut packet = Vec::with_capacity(30);
        packet.extend_from_slice(b"\x01vorbis");
        packet.extend_from_slice(&0_u32.to_le_bytes()); // vorbis_version
        packet.push(channels);
        packet.extend_from_slice(&sample_rate_hz.to_le_bytes());
        packet.extend_from_slice(&(-1_i32).to_le_bytes()); // bitrate_maximum
        packet.extend_from_slice(&nominal_bitrate_bps.to_le_bytes());
        packet.extend_from_slice(&(-1_i32).to_le_bytes()); // bitrate_minimum
        packet.push(0xB8); // blocksize_0 / blocksize_1
        packet.push(0x01); // framing_flag
        packet
    }

    #[test]
    fn probes_mp4_esds_vorbis_and_non_aac_descriptors_without_corrupting_channels() {
        // 1. FFmpeg/Lavf MP4 Vorbis (OTI 0xDD) with Xiph-laced DecoderSpecificInfo:
        // leading bytes `0x02, 0x1E` would misdecode as AAC channelConfig=3 if parsed as AAC.
        let mut xiph_vorbis_specific = vec![0x02, 0x1E, 0x22];
        xiph_vorbis_specific.extend_from_slice(&build_vorbis_ident_packet(2, 44_100, 128_000));
        let xiph_vorbis_mp4 = build_mp4_video_audio_fixture(
            *b"mp4a",
            Some(build_esds_box(0xDD, 121_567, &xiph_vorbis_specific)),
            true,
        );
        let xiph_report = probe_media_bytes(
            &xiph_vorbis_mp4,
            xiph_vorbis_mp4.len() as u64,
            ".mp4",
            "video/mp4",
        );
        assert_eq!(xiph_report.audio_tracks.len(), 1);
        assert_eq!(xiph_report.audio_tracks[0].codec_id, "mp4a.DD");
        assert_eq!(xiph_report.audio_tracks[0].codec_name, "Vorbis");
        assert_eq!(
            xiph_report.audio_tracks[0].codec_rfc6381.as_deref(),
            Some("vorbis")
        );
        assert_eq!(xiph_report.audio_tracks[0].channels, Some(2));
        assert_eq!(xiph_report.audio_tracks[0].sample_rate_hz, Some(44_100));
        assert_eq!(xiph_report.audio_tracks[0].bitrate_kbps, Some(122));

        // 2. GPAC 2-byte big-endian length-prefixed Vorbis (6ch, 48 kHz, fallback nominal bitrate).
        let mut gpac_vorbis_specific = vec![0x00, 0x1E];
        gpac_vorbis_specific.extend_from_slice(&build_vorbis_ident_packet(6, 48_000, 256_000));
        let gpac_vorbis_mp4 = build_mp4_video_audio_fixture(
            *b"mp4a",
            Some(build_esds_box(0xDD, 0, &gpac_vorbis_specific)),
            false,
        );
        let gpac_report = probe_media_bytes(
            &gpac_vorbis_mp4,
            gpac_vorbis_mp4.len() as u64,
            ".mp4",
            "video/mp4",
        );
        assert_eq!(gpac_report.audio_tracks[0].codec_name, "Vorbis");
        assert_eq!(gpac_report.audio_tracks[0].channels, Some(6));
        assert_eq!(gpac_report.audio_tracks[0].sample_rate_hz, Some(48_000));
        assert_eq!(gpac_report.audio_tracks[0].bitrate_kbps, Some(256));

        // 3. Non-AAC OTI (0x6B MP3 and unknown private OTI 0xF0) carrying arbitrary tag 0x05 bytes
        // must preserve AudioSampleEntry channels/sample_rate instead of AAC bit-slicing.
        let mp3_with_dsi = build_mp4_video_audio_fixture(
            *b"mp4a",
            Some(build_esds_box(0x6B, 192_000, &[0x02, 0x1E])),
            false,
        );
        let mp3_report = probe_media_bytes(
            &mp3_with_dsi,
            mp3_with_dsi.len() as u64,
            ".mp4",
            "video/mp4",
        );
        assert_eq!(mp3_report.audio_tracks[0].codec_name, "MP3");
        assert_eq!(mp3_report.audio_tracks[0].channels, Some(2));
        assert_eq!(mp3_report.audio_tracks[0].sample_rate_hz, Some(48_000));

        let unknown_oti_mp4 = build_mp4_video_audio_fixture(
            *b"mp4a",
            Some(build_esds_box(0xF0, u32::MAX, &[0x02, 0x1E])),
            false,
        );
        let unknown_report = probe_media_bytes(
            &unknown_oti_mp4,
            unknown_oti_mp4.len() as u64,
            ".mp4",
            "video/mp4",
        );
        assert_eq!(unknown_report.audio_tracks[0].codec_id, "mp4a.F0");
        assert_eq!(unknown_report.audio_tracks[0].codec_name, "MPEG-4 Audio");
        assert_eq!(unknown_report.audio_tracks[0].channels, Some(2));
        assert_eq!(unknown_report.audio_tracks[0].sample_rate_hz, Some(48_000));

        // 4. Extended AAC AOT (31 -> 32+10 = 42 USAC) with explicit 24-bit frequency (freqIndex=15):
        // bits: 11111 (31) | 001010 (10) | 1111 (15) | 0x00AC44 (44100, 24 bits) | 0010 (2ch) | 00000
        // = 0xF9, 0x5E, 0x01, 0x58, 0x88, 0x40
        let usac_specific = [0xF9, 0x5E, 0x01, 0x58, 0x88, 0x40];
        let usac_mp4 = build_mp4_video_audio_fixture(
            *b"mp4a",
            Some(build_esds_box(0x40, 96_000, &usac_specific)),
            false,
        );
        let usac_report = probe_media_bytes(&usac_mp4, usac_mp4.len() as u64, ".mp4", "video/mp4");
        assert_eq!(usac_report.audio_tracks[0].codec_name, "USAC");
        assert_eq!(
            usac_report.audio_tracks[0].codec_rfc6381.as_deref(),
            Some("mp4a.40.42")
        );
        assert_eq!(usac_report.audio_tracks[0].sample_rate_hz, Some(44_100));
        assert_eq!(usac_report.audio_tracks[0].channels, Some(2));

        // 5. Additional MP4RA OTIs (DTS 0xA9, AC-4 0xAE).
        let dts_mp4 = build_mp4_video_audio_fixture(
            *b"mp4a",
            Some(build_esds_box(0xA9, 1_536_000, &[])),
            false,
        );
        let dts_report = probe_media_bytes(&dts_mp4, dts_mp4.len() as u64, ".mp4", "video/mp4");
        assert_eq!(dts_report.audio_tracks[0].codec_name, "DTS");
        assert_eq!(
            dts_report.audio_tracks[0].codec_rfc6381.as_deref(),
            Some("dtsc")
        );

        let ac4_mp4 = build_mp4_video_audio_fixture(
            *b"mp4a",
            Some(build_esds_box(0xAE, 256_000, &[])),
            false,
        );
        let ac4_report = probe_media_bytes(&ac4_mp4, ac4_mp4.len() as u64, ".mp4", "video/mp4");
        assert_eq!(ac4_report.audio_tracks[0].codec_name, "AC-4");
        assert_eq!(
            ac4_report.audio_tracks[0].codec_rfc6381.as_deref(),
            Some("ac-4")
        );
    }

    fn asf_object(guid: [u8; 16], payload: &[u8]) -> Vec<u8> {
        let total_size = u64::try_from(24 + payload.len()).expect("asf object size");
        let mut out = Vec::with_capacity(24 + payload.len());
        out.extend_from_slice(&guid);
        out.extend_from_slice(&total_size.to_le_bytes());
        out.extend_from_slice(payload);
        out
    }

    fn build_asf_header_object(children: &[Vec<u8>]) -> Vec<u8> {
        let header_guid: [u8; 16] = [
            0x30, 0x26, 0xB2, 0x75, 0x8E, 0x66, 0xCF, 0x11, 0xA6, 0xD9, 0x00, 0xAA, 0x00, 0x62,
            0xCE, 0x6C,
        ];
        let children_len: usize = children.iter().map(Vec::len).sum();
        let total_size = u64::try_from(30 + children_len).expect("asf header size");
        let child_count = u32::try_from(children.len()).expect("asf child count");
        let mut out = Vec::with_capacity(30 + children_len);
        out.extend_from_slice(&header_guid);
        out.extend_from_slice(&total_size.to_le_bytes());
        out.extend_from_slice(&child_count.to_le_bytes());
        out.push(0x01);
        out.push(0x02);
        for child in children {
            out.extend_from_slice(child);
        }
        out
    }

    fn build_asf_file_properties(
        play_duration_100ns: u64,
        preroll_ms: u64,
        flags: u32,
        max_bitrate_bps: u32,
    ) -> Vec<u8> {
        let file_props_guid: [u8; 16] = [
            0xA1, 0xDC, 0xAB, 0x8C, 0x47, 0xA9, 0xCF, 0x11, 0x8E, 0xE4, 0x00, 0xC0, 0x0C, 0x20,
            0x53, 0x65,
        ];
        let mut payload = vec![0_u8; 80];
        payload[40..48].copy_from_slice(&play_duration_100ns.to_le_bytes());
        payload[56..64].copy_from_slice(&preroll_ms.to_le_bytes());
        payload[64..68].copy_from_slice(&flags.to_le_bytes());
        payload[76..80].copy_from_slice(&max_bitrate_bps.to_le_bytes());
        asf_object(file_props_guid, &payload)
    }

    fn build_asf_video_stream(
        stream_number: u16,
        encrypted: bool,
        width: u32,
        height: u32,
        fourcc: [u8; 4],
    ) -> Vec<u8> {
        let stream_props_guid: [u8; 16] = [
            0x91, 0x07, 0xDC, 0xB7, 0xB7, 0xA9, 0xCF, 0x11, 0x8E, 0xE6, 0x00, 0xC0, 0x0C, 0x20,
            0x53, 0x65,
        ];
        let video_media_guid: [u8; 16] = [
            0xC0, 0xEF, 0x19, 0xBC, 0x4D, 0x5B, 0xCF, 0x11, 0xA8, 0xFD, 0x00, 0x80, 0x5F, 0x5C,
            0x44, 0x2B,
        ];
        let mut type_specific = vec![0_u8; 51];
        type_specific[0..4].copy_from_slice(&width.to_le_bytes());
        type_specific[4..8].copy_from_slice(&height.to_le_bytes());
        type_specific[8] = 0x02;
        type_specific[9..11].copy_from_slice(&40_u16.to_le_bytes());
        type_specific[11..15].copy_from_slice(&40_u32.to_le_bytes());
        type_specific[15..19].copy_from_slice(&width.to_le_bytes());
        type_specific[19..23].copy_from_slice(&height.to_le_bytes());
        type_specific[27..31].copy_from_slice(&fourcc);

        let mut payload = vec![0_u8; 54];
        payload[0..16].copy_from_slice(&video_media_guid);
        let ts_len = u32::try_from(type_specific.len()).expect("ts len");
        payload[40..44].copy_from_slice(&ts_len.to_le_bytes());
        let flags = (stream_number & 0x007F) | if encrypted { 0x8000 } else { 0 };
        payload[48..50].copy_from_slice(&flags.to_le_bytes());
        payload.extend_from_slice(&type_specific);
        asf_object(stream_props_guid, &payload)
    }

    fn build_asf_audio_stream(
        stream_number: u16,
        format_tag: u16,
        channels: u16,
        sample_rate_hz: u32,
        avg_bytes_per_sec: u32,
        bits_per_sample: u16,
    ) -> Vec<u8> {
        let stream_props_guid: [u8; 16] = [
            0x91, 0x07, 0xDC, 0xB7, 0xB7, 0xA9, 0xCF, 0x11, 0x8E, 0xE6, 0x00, 0xC0, 0x0C, 0x20,
            0x53, 0x65,
        ];
        let audio_media_guid: [u8; 16] = [
            0x40, 0x9E, 0x69, 0xF8, 0x4D, 0x5B, 0xCF, 0x11, 0xA8, 0xFD, 0x00, 0x80, 0x5F, 0x5C,
            0x44, 0x2B,
        ];
        let mut wavefmt = vec![0_u8; 18];
        wavefmt[0..2].copy_from_slice(&format_tag.to_le_bytes());
        wavefmt[2..4].copy_from_slice(&channels.to_le_bytes());
        wavefmt[4..8].copy_from_slice(&sample_rate_hz.to_le_bytes());
        wavefmt[8..12].copy_from_slice(&avg_bytes_per_sec.to_le_bytes());
        wavefmt[14..16].copy_from_slice(&bits_per_sample.to_le_bytes());

        let mut payload = vec![0_u8; 54];
        payload[0..16].copy_from_slice(&audio_media_guid);
        let ts_len = u32::try_from(wavefmt.len()).expect("wavefmt len");
        payload[40..44].copy_from_slice(&ts_len.to_le_bytes());
        payload[48..50].copy_from_slice(&(stream_number & 0x007F).to_le_bytes());
        payload.extend_from_slice(&wavefmt);
        asf_object(stream_props_guid, &payload)
    }

    fn build_asf_header_ext_fps(stream_number: u16, avg_time_per_frame_100ns: u64) -> Vec<u8> {
        let header_ext_guid: [u8; 16] = [
            0xB5, 0x03, 0xBF, 0x5F, 0x2E, 0xA9, 0xCF, 0x11, 0x8E, 0xE3, 0x00, 0xC0, 0x0C, 0x20,
            0x53, 0x65,
        ];
        let ext_stream_guid: [u8; 16] = [
            0xCB, 0xA5, 0xE6, 0x14, 0x72, 0xC6, 0x32, 0x43, 0x83, 0x99, 0xA9, 0x69, 0x52, 0x06,
            0x5B, 0x5A,
        ];
        let mut ext_stream_payload = vec![0_u8; 64];
        ext_stream_payload[48..50].copy_from_slice(&stream_number.to_le_bytes());
        ext_stream_payload[52..60].copy_from_slice(&avg_time_per_frame_100ns.to_le_bytes());
        let ext_stream_obj = asf_object(ext_stream_guid, &ext_stream_payload);

        let mut ext_payload = vec![0_u8; 22];
        ext_payload[16..18].copy_from_slice(&6_u16.to_le_bytes());
        let ext_data_len = u32::try_from(ext_stream_obj.len()).expect("ext data len");
        ext_payload[18..22].copy_from_slice(&ext_data_len.to_le_bytes());
        ext_payload.extend_from_slice(&ext_stream_obj);
        asf_object(header_ext_guid, &ext_payload)
    }

    #[test]
    fn probes_asf_wmv_video_audio_fps_drm_mismatch_and_large_header_follow_up() {
        // Play duration 15_000 ms (150_000_000 * 100ns) minus 3_000 ms preroll = 12_000 ms.
        let file_props = build_asf_file_properties(150_000_000, 3_000, 0x02, 2_500_000);
        let video_stream = build_asf_video_stream(1, false, 1920, 1080, *b"WMV3");
        let audio_stream = build_asf_audio_stream(2, 0x0161, 2, 44_100, 16_000, 16);
        let header_ext = build_asf_header_ext_fps(1, 333_333); // ~30.00 fps
        let wmv = build_asf_header_object(&[file_props, header_ext, video_stream, audio_stream]);

        let report = probe_media_bytes(&wmv, 1_500_000, ".wmv", "video/x-ms-wmv");
        assert_eq!(report.media_kind, MediaProbeKind::Video);
        assert_eq!(report.container, "asf");
        assert_eq!(report.detected_mime.as_deref(), Some("video/x-ms-wmv"));
        assert_eq!(report.duration_ms, Some(12_000));
        assert_eq!(report.bitrate_kbps, Some(1000));
        assert!(!report.extension_mismatch);
        assert!(
            report.issues.is_empty(),
            "unexpected WMV issues: {:?}",
            report.issues
        );
        assert_eq!(report.video_tracks.len(), 1);
        assert_eq!(report.video_tracks[0].codec_id, "WMV3");
        assert_eq!(report.video_tracks[0].codec_name, "WMV3 (VC-1 Simple/Main)");
        assert_eq!(report.video_tracks[0].width, Some(1920));
        assert_eq!(report.video_tracks[0].height, Some(1080));
        assert_eq!(report.video_tracks[0].fps_x100, Some(3000));
        assert_eq!(report.audio_tracks.len(), 1);
        assert_eq!(report.audio_tracks[0].codec_id, "wma2_0x0161");
        assert_eq!(report.audio_tracks[0].codec_name, "WMA v2");
        assert_eq!(report.audio_tracks[0].channels, Some(2));
        assert_eq!(report.audio_tracks[0].sample_rate_hz, Some(44_100));
        assert_eq!(report.audio_tracks[0].bitrate_kbps, Some(128));

        // Encrypted VC-1 + WMA Pro stream flags drm_encrypted_stream.
        let drm_wmv = build_asf_header_object(&[
            build_asf_file_properties(0, 0, 0x01, 4_000_000), // broadcast flag -> fallback bitrate
            build_asf_video_stream(1, true, 1280, 720, *b"WVC1"),
            build_asf_audio_stream(2, 0x0162, 6, 48_000, 48_000, 24),
        ]);
        let drm_report =
            probe_media_bytes(&drm_wmv, drm_wmv.len() as u64, ".wmv", "video/x-ms-wmv");
        assert_eq!(drm_report.duration_ms, None);
        assert_eq!(drm_report.bitrate_kbps, Some(4000));
        assert_eq!(drm_report.video_tracks[0].codec_name, "VC-1 Advanced");
        assert_eq!(drm_report.audio_tracks[0].codec_name, "WMA Pro");
        assert!(drm_report
            .issues
            .iter()
            .any(|issue| issue == "drm_encrypted_stream"));

        // Container mismatch: ASF bytes named `.mp4`.
        let mismatched = probe_media_bytes(&wmv, wmv.len() as u64, ".mp4", "video/mp4");
        assert!(mismatched.extension_mismatch);
        assert!(mismatched
            .issues
            .iter()
            .any(|issue| issue == "container_extension_mismatch"));

        // Corrupt child object size (< 24) terminates cleanly with corrupt_container_structure.
        let mut corrupt_child = vec![0_u8; 24];
        corrupt_child[16..24].copy_from_slice(&8_u64.to_le_bytes());
        let corrupt_asf = build_asf_header_object(&[corrupt_child]);
        let corrupt_report = probe_media_bytes(
            &corrupt_asf,
            corrupt_asf.len() as u64,
            ".wmv",
            "video/x-ms-wmv",
        );
        assert!(corrupt_report
            .issues
            .iter()
            .any(|issue| issue == "corrupt_container_structure"));

        // Large ASF header (> 64 KiB sample) requests bounded ReadRange follow-up.
        let mut large_asf_prefix = vec![0_u8; 64];
        large_asf_prefix[0..16].copy_from_slice(&[
            0x30, 0x26, 0xB2, 0x75, 0x8E, 0x66, 0xCF, 0x11, 0xA6, 0xD9, 0x00, 0xAA, 0x00, 0x62,
            0xCE, 0x6C,
        ]);
        large_asf_prefix[16..24].copy_from_slice(&(128 * 1024_u64).to_le_bytes());
        assert_eq!(
            inspect_media_header_follow_up(&large_asf_prefix, 500_000),
            MediaProbeFollowUp::ReadRange {
                max_bytes: 128 * 1024,
                offset: 0,
            }
        );
    }

    #[test]
    fn probes_3gp_h263_amr_and_detects_extension_mismatches_for_legacy_video_formats() {
        let ftyp_3gp = isobmff_box(*b"ftyp", b"3gp4\x00\x00\x02\x003gp4isom");
        let mut mvhd = vec![0_u8; 20];
        mvhd[12..16].copy_from_slice(&1000_u32.to_be_bytes());
        mvhd[16..20].copy_from_slice(&8000_u32.to_be_bytes());

        let mut h263_entry = vec![0_u8; 32];
        h263_entry[24..26].copy_from_slice(&176_u16.to_be_bytes());
        h263_entry[26..28].copy_from_slice(&144_u16.to_be_bytes());
        let mut video_stsd = vec![0, 0, 0, 0, 0, 0, 0, 1];
        video_stsd.extend_from_slice(&isobmff_box(*b"s263", &h263_entry));
        let mut video_hdlr = vec![0_u8; 8];
        video_hdlr.extend_from_slice(b"vide");
        let mut video_mdia = Vec::new();
        video_mdia.extend_from_slice(&isobmff_box(*b"hdlr", &video_hdlr));
        video_mdia.extend_from_slice(&isobmff_box(
            *b"minf",
            &isobmff_box(*b"stbl", &isobmff_box(*b"stsd", &video_stsd)),
        ));
        let video_trak = isobmff_box(*b"trak", &isobmff_box(*b"mdia", &video_mdia));

        let mut amr_entry = vec![0_u8; 28];
        amr_entry[16..18].copy_from_slice(&1_u16.to_be_bytes());
        amr_entry[24..26].copy_from_slice(&8_000_u16.to_be_bytes());
        let mut audio_stsd = vec![0, 0, 0, 0, 0, 0, 0, 1];
        audio_stsd.extend_from_slice(&isobmff_box(*b"samr", &amr_entry));
        let mut audio_hdlr = vec![0_u8; 8];
        audio_hdlr.extend_from_slice(b"soun");
        let mut audio_mdia = Vec::new();
        audio_mdia.extend_from_slice(&isobmff_box(*b"hdlr", &audio_hdlr));
        audio_mdia.extend_from_slice(&isobmff_box(
            *b"minf",
            &isobmff_box(*b"stbl", &isobmff_box(*b"stsd", &audio_stsd)),
        ));
        let audio_trak = isobmff_box(*b"trak", &isobmff_box(*b"mdia", &audio_mdia));

        let mut moov_body = Vec::new();
        moov_body.extend_from_slice(&isobmff_box(*b"mvhd", &mvhd));
        moov_body.extend_from_slice(&video_trak);
        moov_body.extend_from_slice(&audio_trak);
        let mut sample_3gp = Vec::new();
        sample_3gp.extend_from_slice(&ftyp_3gp);
        sample_3gp.extend_from_slice(&isobmff_box(*b"moov", &moov_body));

        let report = probe_media_bytes(&sample_3gp, 160_000, ".3gp", "video/3gpp");
        assert_eq!(report.container, "3gp");
        assert_eq!(report.container_brand.as_deref(), Some("3gp4"));
        assert_eq!(report.detected_mime.as_deref(), Some("video/3gpp"));
        assert_eq!(report.media_kind, MediaProbeKind::Video);
        assert!(!report.extension_mismatch);
        assert_eq!(report.video_tracks[0].codec_id, "s263");
        assert_eq!(report.video_tracks[0].codec_name, "H.263");
        assert_eq!(report.video_tracks[0].width, Some(176));
        assert_eq!(report.video_tracks[0].height, Some(144));
        assert_eq!(report.audio_tracks[0].codec_name, "AMR-NB");

        // Extension mismatch checks for renamed ISO BMFF files pretending to be .mpg / .mpeg / .rm.
        for (ext, mime) in [
            (".mpg", "video/mpeg"),
            (".mpeg", "video/mpeg"),
            (".rm", "application/vnd.rn-realmedia"),
        ] {
            let mismatched = probe_media_bytes(&sample_3gp, 160_000, ext, mime);
            assert!(mismatched.extension_mismatch, "expected mismatch for {ext}");
            assert!(mismatched
                .issues
                .iter()
                .any(|issue| issue == "container_extension_mismatch"));
        }

        // AVI with large JUNK chunk (> 64 KiB) before hdrl requests bounded ReadRange follow-up.
        let mut avi_large_junk = Vec::from(&b"RIFF\x00\x00\x04\x00AVI JUNK"[..]);
        avi_large_junk.extend_from_slice(&(80 * 1024_u32).to_le_bytes());
        avi_large_junk.resize(64, 0);
        assert_eq!(
            inspect_media_header_follow_up(&avi_large_junk, 300_000),
            MediaProbeFollowUp::ReadRange {
                max_bytes: 12 + 8 + 80 * 1024 + 64 * 1024,
                offset: 0,
            }
        );
    }
}
