// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure header inspection for raw `MPEG Audio` (`.mp3`) and `ADTS AAC` (`.aac`) streams with
//! bounded `ID3v2` skipping and two-frame sync verification.

use crate::media_probe::types::{
    MediaProbeAudioTrack, MediaProbeKind, MediaProbeReport, MAX_MEDIA_PROBE_ID3V2_SKIP_BYTES,
};

/// ADTS channel counts indexed by the 3-bit `channel_configuration` field (`0..=7`).
const ADTS_CHANNEL_COUNTS: [u16; 8] = [0, 1, 2, 3, 4, 5, 6, 8];

/// ADTS sampling frequencies in Hertz indexed by the 4-bit `sampling_frequency_index` (`0..=12`).
const ADTS_SAMPLE_RATES: [u32; 13] = [
    96_000, 88_200, 64_000, 48_000, 44_100, 32_000, 24_000, 22_050, 16_000, 12_000, 11_025, 8_000,
    7_350,
];

/// Maximum scan offset inside a header buffer when searching for the first MPEG/ADTS sync word.
const MAX_SYNC_SCAN_BYTES: usize = 32 * 1024;

/// MPEG-1 Layer I bitrates (kbps).
const MPEG1_L1_BITRATES: [u32; 15] = [
    0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448,
];

/// MPEG-1 Layer II bitrates (kbps).
const MPEG1_L2_BITRATES: [u32; 15] = [
    0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384,
];

/// MPEG-1 Layer III (MP3) bitrates (kbps).
const MPEG1_L3_BITRATES: [u32; 15] = [
    0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320,
];

/// MPEG-2 / MPEG-2.5 Layer I bitrates (kbps).
const MPEG2_L1_BITRATES: [u32; 15] = [
    0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256,
];

/// MPEG-2 / MPEG-2.5 Layer II and III bitrates (kbps).
const MPEG2_L23_BITRATES: [u32; 15] =
    [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];

/// Parsed ADTS AAC frame header.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct AdtsFrameHeader {
    pub(crate) channels: Option<u16>,
    pub(crate) frame_length: usize,
    pub(crate) profile_code: u8,
    pub(crate) sample_rate_hz: u32,
}

/// Parsed MPEG Layer I/II/III frame header.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct MpegAudioFrameHeader {
    pub(crate) bitrate_kbps: u32,
    pub(crate) channels: u16,
    pub(crate) frame_length: usize,
    pub(crate) layer: u8,
    pub(crate) sample_rate_hz: u32,
    pub(crate) samples_per_frame: u32,
    pub(crate) version_id: u8,
}

/// Detects an optional leading `ID3v2` tag and returns the byte offset immediately following it.
///
/// Returns `None` when the buffer does not start with a valid `ID3v2` header or when the declared
/// tag size exceeds [`MAX_MEDIA_PROBE_ID3V2_SKIP_BYTES`].
#[must_use]
pub(crate) fn parse_id3v2_end_offset(bytes: &[u8]) -> Option<usize> {
    if bytes.len() < 10 || &bytes[0..3] != b"ID3" {
        return None;
    }
    if bytes[3] == 0xFF || bytes[4] == 0xFF {
        return None;
    }
    let size_bytes = &bytes[6..10];
    if size_bytes.iter().any(|&byte| (byte & 0x80) != 0) {
        return None;
    }
    let tag_payload_len = (usize::from(size_bytes[0]) << 21)
        | (usize::from(size_bytes[1]) << 14)
        | (usize::from(size_bytes[2]) << 7)
        | usize::from(size_bytes[3]);
    if tag_payload_len > MAX_MEDIA_PROBE_ID3V2_SKIP_BYTES {
        return None;
    }
    let has_footer = (bytes[5] & 0x10) != 0;
    let footer_len = if has_footer { 10 } else { 0 };
    10_usize
        .checked_add(tag_payload_len)?
        .checked_add(footer_len)
}

/// Attempts to parse raw `MPEG Audio` (`.mp3`) or `ADTS AAC` (`.aac`) frame headers from `bytes`,
/// optionally starting after a skipped `ID3v2` tag at `stream_offset`.
///
/// Returns `true` when a valid MPEG or ADTS audio stream was recognized.
pub(crate) fn try_probe_mpeg_or_adts(
    bytes: &[u8],
    stream_base_offset: u64,
    report: &mut MediaProbeReport,
) -> bool {
    let mut scan_start: usize = 0;
    let mut audio_start_in_file = stream_base_offset;
    if stream_base_offset == 0 {
        if let Some(id3_end) = parse_id3v2_end_offset(bytes) {
            if id3_end >= bytes.len() {
                return false;
            }
            scan_start = id3_end;
            audio_start_in_file = u64::try_from(id3_end).unwrap_or(0);
        }
    }

    let scan_end = bytes
        .len()
        .min(scan_start.saturating_add(MAX_SYNC_SCAN_BYTES));
    let mut fallback_adts: Option<(usize, AdtsFrameHeader)> = None;
    let mut fallback_mpeg: Option<(usize, MpegAudioFrameHeader)> = None;

    let mut cursor = scan_start;
    while cursor.saturating_add(4) <= scan_end {
        if bytes[cursor] != 0xFF || (bytes[cursor + 1] & 0xE0) != 0xE0 {
            cursor += 1;
            continue;
        }
        // ADTS AAC has sync 0xFFFx with layer bits == 00 (`(b1 & 0xF6) == 0xF0`).
        if (bytes[cursor + 1] & 0xF6) == 0xF0 {
            if let Some(adts) = parse_adts_frame_header(&bytes[cursor..]) {
                let next_offset = cursor.saturating_add(adts.frame_length);
                let confirmed = next_offset == bytes.len()
                    || bytes
                        .get(next_offset..)
                        .and_then(parse_adts_frame_header)
                        .is_some_and(|next| next.sample_rate_hz == adts.sample_rate_hz);
                if confirmed {
                    populate_adts_report(adts, audio_start_in_file, report);
                    return true;
                }
                if fallback_adts.is_none() {
                    fallback_adts = Some((cursor, adts));
                }
            }
        } else if let Some(mpeg) = parse_mpeg_audio_frame_header(&bytes[cursor..]) {
            let next_offset = cursor.saturating_add(mpeg.frame_length);
            let confirmed = next_offset == bytes.len()
                || bytes
                    .get(next_offset..)
                    .and_then(parse_mpeg_audio_frame_header)
                    .is_some_and(|next| {
                        next.version_id == mpeg.version_id
                            && next.layer == mpeg.layer
                            && next.sample_rate_hz == mpeg.sample_rate_hz
                    });
            if confirmed {
                let frame_slice = &bytes[cursor..next_offset.min(bytes.len())];
                let effective_start = audio_start_in_file
                    .saturating_add(u64::try_from(cursor.saturating_sub(scan_start)).unwrap_or(0));
                populate_mpeg_report(mpeg, frame_slice, effective_start, report);
                return true;
            }
            if fallback_mpeg.is_none() {
                fallback_mpeg = Some((cursor, mpeg));
            }
        }
        cursor += 1;
    }

    // Accept a single unconfirmed frame only when the file extension explicitly expects MP3/AAC
    // and the buffer did not contain enough bytes to reach the second frame.
    if report.extension == ".aac" {
        if let Some((offset, adts)) = fallback_adts {
            if offset.saturating_add(adts.frame_length) > bytes.len() {
                populate_adts_report(adts, audio_start_in_file, report);
                return true;
            }
        }
    }
    if report.extension == ".mp3" {
        if let Some((offset, mpeg)) = fallback_mpeg {
            if offset.saturating_add(mpeg.frame_length) > bytes.len() {
                let frame_slice = &bytes[offset..];
                let effective_start = audio_start_in_file
                    .saturating_add(u64::try_from(offset.saturating_sub(scan_start)).unwrap_or(0));
                populate_mpeg_report(mpeg, frame_slice, effective_start, report);
                return true;
            }
        }
    }

    false
}

/// Parses a 7-byte ADTS AAC frame header (`0xFFFx`).
pub(crate) fn parse_adts_frame_header(slice: &[u8]) -> Option<AdtsFrameHeader> {
    if slice.len() < 7 {
        return None;
    }
    if slice[0] != 0xFF || (slice[1] & 0xF6) != 0xF0 {
        return None;
    }
    let profile_code = (slice[2] >> 6) & 0x03;
    let freq_index = usize::from((slice[2] >> 2) & 0x0F);
    let sample_rate_hz = *ADTS_SAMPLE_RATES.get(freq_index)?;
    let channel_config = usize::from(((slice[2] & 0x01) << 2) | (slice[3] >> 6));
    let channels = ADTS_CHANNEL_COUNTS
        .get(channel_config)
        .copied()
        .filter(|&count| count > 0);
    let frame_length = ((usize::from(slice[3] & 0x03)) << 11)
        | (usize::from(slice[4]) << 3)
        | usize::from((slice[5] >> 5) & 0x07);
    if frame_length < 7 {
        return None;
    }
    Some(AdtsFrameHeader {
        channels,
        frame_length,
        profile_code,
        sample_rate_hz,
    })
}

/// Parses a 4-byte MPEG Layer I/II/III audio frame header.
pub(crate) fn parse_mpeg_audio_frame_header(slice: &[u8]) -> Option<MpegAudioFrameHeader> {
    if slice.len() < 4 {
        return None;
    }
    if slice[0] != 0xFF || (slice[1] & 0xE0) != 0xE0 {
        return None;
    }
    let version_id = (slice[1] >> 3) & 0x03;
    let layer_bits = (slice[1] >> 1) & 0x03;
    if version_id == 1 || layer_bits == 0 {
        return None;
    }
    let bitrate_index = usize::from((slice[2] >> 4) & 0x0F);
    let sample_rate_index = usize::from((slice[2] >> 2) & 0x03);
    if bitrate_index == 0 || bitrate_index == 15 || sample_rate_index == 3 {
        return None;
    }
    let padding = usize::from((slice[2] >> 1) & 0x01);
    let channel_mode = (slice[3] >> 6) & 0x03;
    let channels = if channel_mode == 3 { 1 } else { 2 };

    let layer = match layer_bits {
        3 => 1,
        2 => 2,
        1 => 3,
        _ => return None,
    };
    let bitrate_kbps = match (version_id, layer) {
        (3, 1) => MPEG1_L1_BITRATES[bitrate_index],
        (3, 2) => MPEG1_L2_BITRATES[bitrate_index],
        (3, 3) => MPEG1_L3_BITRATES[bitrate_index],
        (_, 1) => MPEG2_L1_BITRATES[bitrate_index],
        (_, 2 | 3) => MPEG2_L23_BITRATES[bitrate_index],
        _ => return None,
    };
    if bitrate_kbps == 0 {
        return None;
    }
    let sample_rate_hz = match (version_id, sample_rate_index) {
        (3, 0) => 44_100,
        (3, 1) => 48_000,
        (3, 2) => 32_000,
        (2, 0) => 22_050,
        (2, 1) => 24_000,
        (2, 2) => 16_000,
        (0, 0) => 11_025,
        (0, 1) => 12_000,
        (0, 2) => 8_000,
        _ => return None,
    };
    let samples_per_frame: u32 = match (version_id, layer) {
        (_, 1) => 384,
        (_, 2) | (3, 3) => 1_152,
        (_, 3) => 576,
        _ => return None,
    };
    let frame_length = if layer == 1 {
        let base = ((12_u64 * u64::from(bitrate_kbps) * 1_000) / u64::from(sample_rate_hz))
            .saturating_add(u64::try_from(padding).unwrap_or(0))
            .saturating_mul(4);
        usize::try_from(base).ok()?
    } else {
        let factor = if version_id == 3 || layer == 2 {
            144_u64
        } else {
            72_u64
        };
        let base = ((factor * u64::from(bitrate_kbps) * 1_000) / u64::from(sample_rate_hz))
            .saturating_add(u64::try_from(padding).unwrap_or(0));
        usize::try_from(base).ok()?
    };
    if frame_length < 4 {
        return None;
    }
    Some(MpegAudioFrameHeader {
        bitrate_kbps,
        channels,
        frame_length,
        layer,
        sample_rate_hz,
        samples_per_frame,
        version_id,
    })
}

/// Parses an optional `Xing` / `Info` / `VBRI` VBR frame count inside the first MP3 frame.
fn parse_mp3_vbr_frame_count(frame_slice: &[u8], header: MpegAudioFrameHeader) -> Option<u32> {
    let side_info_len: usize = match (header.version_id, header.channels) {
        (3, 1) => 17,
        (3, _) => 32,
        (_, 1) => 9,
        (_, _) => 17,
    };
    let xing_offset = 4 + side_info_len;
    if let Some(xing) = frame_slice.get(xing_offset..xing_offset + 12) {
        if &xing[0..4] == b"Xing" || &xing[0..4] == b"Info" {
            let flags = u32::from_be_bytes([xing[4], xing[5], xing[6], xing[7]]);
            if (flags & 0x01) != 0 {
                let frames = u32::from_be_bytes([xing[8], xing[9], xing[10], xing[11]]);
                if frames > 0 {
                    return Some(frames);
                }
            }
        }
    }
    if let Some(vbri) = frame_slice.get(36..54) {
        if &vbri[0..4] == b"VBRI" {
            let frames = u32::from_be_bytes([vbri[14], vbri[15], vbri[16], vbri[17]]);
            if frames > 0 {
                return Some(frames);
            }
        }
    }
    None
}

/// Populates `report` from a verified ADTS AAC frame header.
fn populate_adts_report(
    adts: AdtsFrameHeader,
    audio_start_in_file: u64,
    report: &mut MediaProbeReport,
) {
    let (codec_name, object_type) = match adts.profile_code {
        0 => ("AAC-Main", 1_u8),
        1 => ("AAC-LC", 2_u8),
        2 => ("AAC-SSR", 3_u8),
        _ => ("AAC-LTP", 4_u8),
    };
    let rfc6381 = format!("mp4a.40.{object_type}");
    // Estimate bitrate from first frame (1024 samples per ADTS frame).
    let bitrate_kbps = u64::try_from(adts.frame_length)
        .ok()
        .and_then(|bytes_len| bytes_len.checked_mul(8))
        .and_then(|bits| bits.checked_mul(u64::from(adts.sample_rate_hz)))
        .map(|num| num / (1024 * 1_000))
        .and_then(|kbps| u32::try_from(kbps).ok())
        .filter(|&kbps| kbps > 0);
    let payload_bytes = report.size_bytes.saturating_sub(audio_start_in_file);
    let duration_ms = bitrate_kbps.and_then(|kbps| {
        if payload_bytes == 0 || kbps == 0 {
            return None;
        }
        let bits = u128::from(payload_bytes).checked_mul(8)?;
        u64::try_from(bits / u128::from(kbps))
            .ok()
            .filter(|&ms| ms > 0)
    });

    report.set_container("adts_aac");
    report.detected_mime = Some("audio/aac".to_owned());
    report.media_kind = MediaProbeKind::Audio;
    report.duration_ms = duration_ms;
    report.bitrate_kbps = bitrate_kbps;
    report.push_audio_track(MediaProbeAudioTrack {
        bit_depth: None,
        bitrate_kbps,
        channels: adts.channels,
        codec_id: "adts_aac".to_owned(),
        codec_name: codec_name.to_owned(),
        codec_rfc6381: Some(rfc6381),
        sample_rate_hz: Some(adts.sample_rate_hz),
    });
}

/// Populates `report` from a verified MPEG Layer I/II/III frame header.
fn populate_mpeg_report(
    mpeg: MpegAudioFrameHeader,
    frame_slice: &[u8],
    audio_start_in_file: u64,
    report: &mut MediaProbeReport,
) {
    let (codec_id, codec_name, codec_rfc6381) = match mpeg.layer {
        1 => ("mp1", "MP1", None),
        2 => ("mp2", "MP2", None),
        _ => ("mp3", "MP3", Some("mp3".to_owned())),
    };
    let payload_bytes = report.size_bytes.saturating_sub(audio_start_in_file);
    let (duration_ms, effective_bitrate) =
        if let Some(total_frames) = parse_mp3_vbr_frame_count(frame_slice, mpeg) {
            let total_samples =
                u128::from(total_frames).saturating_mul(u128::from(mpeg.samples_per_frame));
            let rate = u128::from(mpeg.sample_rate_hz);
            let dur_ms = total_samples
                .checked_mul(1_000)
                .and_then(|scaled| scaled.checked_add(rate / 2))
                .map(|rounded| rounded / rate)
                .and_then(|ms| u64::try_from(ms).ok())
                .filter(|&ms| ms > 0);
            let avg_kbps = dur_ms
                .and_then(|ms| {
                    u128::from(payload_bytes)
                        .checked_mul(8)
                        .map(|bits| bits / u128::from(ms))
                })
                .and_then(|kbps| u32::try_from(kbps).ok())
                .filter(|&kbps| kbps > 0)
                .or(Some(mpeg.bitrate_kbps));
            (dur_ms, avg_kbps)
        } else {
            let dur_ms = if payload_bytes > 0 && mpeg.bitrate_kbps > 0 {
                u128::from(payload_bytes)
                    .checked_mul(8)
                    .map(|bits| bits / u128::from(mpeg.bitrate_kbps))
                    .and_then(|ms| u64::try_from(ms).ok())
                    .filter(|&ms| ms > 0)
            } else {
                None
            };
            (dur_ms, Some(mpeg.bitrate_kbps))
        };

    report.set_container("mp3");
    report.detected_mime = Some("audio/mpeg".to_owned());
    report.media_kind = MediaProbeKind::Audio;
    report.duration_ms = duration_ms;
    report.bitrate_kbps = effective_bitrate;
    report.push_audio_track(MediaProbeAudioTrack {
        bit_depth: None,
        bitrate_kbps: effective_bitrate,
        channels: Some(mpeg.channels),
        codec_id: codec_id.to_owned(),
        codec_name: codec_name.to_owned(),
        codec_rfc6381,
        sample_rate_hz: Some(mpeg.sample_rate_hz),
    });
}
