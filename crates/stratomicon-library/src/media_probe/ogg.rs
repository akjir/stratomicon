// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure header inspection for `Ogg` (`OggS`) containers carrying `Opus`, `Vorbis`, `FLAC`,
//! `Theora`, and `Speex` logical bitstreams.

use crate::media_probe::flac::parse_flac_streaminfo;
use crate::media_probe::types::{
    MediaProbeAudioTrack, MediaProbeKind, MediaProbeReport, MediaProbeVideoTrack,
};

/// Canonical 4-byte Ogg page capture pattern (`"OggS"`).
pub(crate) const OGG_MAGIC: [u8; 4] = *b"OggS";

/// Maximum Ogg pages scanned from the header window when enumerating BOS logical streams.
const MAX_OGG_HEADER_PAGES: usize = 32;

/// Parsed technical metadata from a raw Vorbis identification header (`\x01vorbis`).
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct VorbisIdentHeader {
    pub(crate) bitrate_kbps: Option<u32>,
    pub(crate) channels: Option<u16>,
    pub(crate) sample_rate_hz: Option<u32>,
}

/// Parses channel count, sample rate, and nominal bitrate from a raw Vorbis identification header
/// packet starting with `b"\x01vorbis"`.
#[must_use]
pub(crate) fn parse_vorbis_ident_header(packet: &[u8]) -> Option<VorbisIdentHeader> {
    if !packet.starts_with(b"\x01vorbis") || packet.len() < 28 {
        return None;
    }
    let channels = Some(u16::from(packet[11])).filter(|&count| count > 0);
    let sample_rate_hz = Some(u32::from_le_bytes([
        packet[12], packet[13], packet[14], packet[15],
    ]))
    .filter(|&rate| rate > 0);
    let nominal_bitrate = i32::from_le_bytes([packet[20], packet[21], packet[22], packet[23]]);
    let bitrate_kbps = u32::try_from(nominal_bitrate)
        .ok()
        .filter(|&bps| bps >= 1_000)
        .map(|bps| bps / 1_000);
    Some(VorbisIdentHeader {
        bitrate_kbps,
        channels,
        sample_rate_hz,
    })
}

/// Inspects leading Ogg pages (`OggS`) and extracts audio/video codec tracks from BOS headers.
pub(crate) fn probe_ogg_bytes(bytes: &[u8], report: &mut MediaProbeReport) {
    report.set_container("ogg");

    let mut offset: usize = 0;
    let mut pages_scanned: usize = 0;
    let mut saw_bos = false;
    let mut saw_corrupt_page = false;

    while offset.saturating_add(27) <= bytes.len() && pages_scanned < MAX_OGG_HEADER_PAGES {
        pages_scanned += 1;
        if bytes.get(offset..offset + 4) != Some(&OGG_MAGIC) {
            saw_corrupt_page = pages_scanned == 1;
            break;
        }
        let header_type = bytes[offset + 5];
        let segment_count = usize::from(bytes[offset + 26]);
        let Some(segment_table_end) = offset
            .checked_add(27)
            .and_then(|start| start.checked_add(segment_count))
        else {
            saw_corrupt_page = true;
            break;
        };
        let Some(segment_table) = bytes.get(offset + 27..segment_table_end) else {
            report.push_issue("truncated_header");
            break;
        };
        let mut payload_length: usize = 0;
        for &segment_size in segment_table {
            payload_length = payload_length.saturating_add(usize::from(segment_size));
        }
        let Some(page_end) = segment_table_end.checked_add(payload_length) else {
            saw_corrupt_page = true;
            break;
        };
        let Some(payload) = bytes.get(segment_table_end..page_end) else {
            report.push_issue("truncated_header");
            break;
        };

        let is_bos = (header_type & 0x02) != 0;
        if is_bos {
            saw_bos = true;
            decode_ogg_bos_packet(payload, report);
        } else if saw_bos {
            // Per RFC 3533, all BOS pages precede non-BOS pages in an Ogg stream.
            break;
        }

        if page_end <= offset {
            break;
        }
        offset = page_end;
    }

    if saw_corrupt_page {
        report.push_issue("corrupt_container_structure");
    }
    if !report.video_tracks.is_empty() {
        report.media_kind = MediaProbeKind::Video;
        report.detected_mime = Some("video/ogg".to_owned());
    } else if !report.audio_tracks.is_empty() {
        report.media_kind = MediaProbeKind::Audio;
        let is_single_opus =
            report.audio_tracks.len() == 1 && report.audio_tracks[0].codec_id == "opus";
        report.detected_mime = Some(if is_single_opus && report.extension == ".opus" {
            "audio/opus".to_owned()
        } else {
            "audio/ogg".to_owned()
        });
    } else {
        report.media_kind = if report.extension == ".ogv" {
            MediaProbeKind::Video
        } else {
            MediaProbeKind::Audio
        };
        report.detected_mime = Some(if report.media_kind == MediaProbeKind::Video {
            "video/ogg".to_owned()
        } else {
            "audio/ogg".to_owned()
        });
        report.push_issue("no_media_tracks");
    }
}

/// Identifies and records one Ogg Beginning-Of-Stream identification header packet.
fn decode_ogg_bos_packet(payload: &[u8], report: &mut MediaProbeReport) {
    if payload.starts_with(b"OpusHead") {
        let channels = payload
            .get(9)
            .copied()
            .map(u16::from)
            .filter(|&count| count > 0);
        let input_rate = payload
            .get(12..16)
            .map(|slice| u32::from_le_bytes([slice[0], slice[1], slice[2], slice[3]]))
            .filter(|&rate| rate > 0)
            .unwrap_or(48_000);
        report.push_audio_track(MediaProbeAudioTrack {
            bit_depth: None,
            bitrate_kbps: None,
            channels,
            codec_id: "opus".to_owned(),
            codec_name: "Opus".to_owned(),
            codec_rfc6381: Some("opus".to_owned()),
            sample_rate_hz: Some(input_rate),
        });
    } else if let Some(header) = parse_vorbis_ident_header(payload) {
        report.push_audio_track(MediaProbeAudioTrack {
            bit_depth: None,
            bitrate_kbps: header.bitrate_kbps,
            channels: header.channels,
            codec_id: "vorbis".to_owned(),
            codec_name: "Vorbis".to_owned(),
            codec_rfc6381: Some("vorbis".to_owned()),
            sample_rate_hz: header.sample_rate_hz,
        });
    } else if payload.starts_with(b"\x7fFLAC") {
        // Ogg FLAC 1.0 mapping: 9-byte prefix + 4-byte "fLaC" + 4-byte metadata block header + 34-byte STREAMINFO.
        let streaminfo = payload.get(17..51).and_then(parse_flac_streaminfo);
        report.push_audio_track(MediaProbeAudioTrack {
            bit_depth: streaminfo.map(|info| info.bit_depth),
            bitrate_kbps: None,
            channels: streaminfo.map(|info| info.channels),
            codec_id: "flac".to_owned(),
            codec_name: "FLAC".to_owned(),
            codec_rfc6381: Some("flac".to_owned()),
            sample_rate_hz: streaminfo.map(|info| info.sample_rate_hz),
        });
        if report.duration_ms.is_none() {
            report.duration_ms = streaminfo.and_then(|info| info.duration_ms);
        }
    } else if payload.starts_with(b"\x80theora") && payload.len() >= 30 {
        let picture_width =
            (u32::from(payload[14]) << 16) | (u32::from(payload[15]) << 8) | u32::from(payload[16]);
        let picture_height =
            (u32::from(payload[17]) << 16) | (u32::from(payload[18]) << 8) | u32::from(payload[19]);
        let fps_num = u32::from_be_bytes([payload[22], payload[23], payload[24], payload[25]]);
        let fps_den = u32::from_be_bytes([payload[26], payload[27], payload[28], payload[29]]);
        let fps_x100 = if fps_num > 0 && fps_den > 0 {
            u64::from(fps_num)
                .checked_mul(100)
                .map(|scaled| (scaled + u64::from(fps_den) / 2) / u64::from(fps_den))
                .and_then(|value| u32::try_from(value).ok())
                .filter(|&value| value > 0)
        } else {
            None
        };
        report.push_video_track(MediaProbeVideoTrack {
            codec_id: "theora".to_owned(),
            codec_name: "Theora".to_owned(),
            codec_rfc6381: Some("theora".to_owned()),
            fps_x100,
            height: (picture_height > 0).then_some(picture_height),
            width: (picture_width > 0).then_some(picture_width),
        });
    } else if payload.starts_with(b"Speex   ") && payload.len() >= 52 {
        let sample_rate_hz = Some(u32::from_le_bytes([
            payload[36],
            payload[37],
            payload[38],
            payload[39],
        ]))
        .filter(|&rate| rate > 0);
        let channels = u32::from_le_bytes([payload[48], payload[49], payload[50], payload[51]]);
        report.push_audio_track(MediaProbeAudioTrack {
            bit_depth: None,
            bitrate_kbps: None,
            channels: u16::try_from(channels).ok().filter(|&count| count > 0),
            codec_id: "speex".to_owned(),
            codec_name: "Speex".to_owned(),
            codec_rfc6381: Some("speex".to_owned()),
            sample_rate_hz,
        });
    }
}
