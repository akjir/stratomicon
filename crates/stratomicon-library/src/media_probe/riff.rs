// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure header inspection for `RIFF` `WAVE` (`.wav`) and `AVI ` (`.avi`) media containers,
//! including `WAVE_FORMAT_EXTENSIBLE` `SubFormat` GUID resolution and browser-incompatible WAV
//! format tag diagnostics.

use crate::media_probe::types::{
    compute_bitrate_kbps, sanitize_ascii_token, MediaProbeAudioTrack, MediaProbeKind,
    MediaProbeReport, MediaProbeVideoTrack, MAX_MEDIA_PROBE_BOXES,
};

/// Canonical 4-byte RIFF container magic (`"RIFF"`).
pub(crate) const RIFF_MAGIC: [u8; 4] = *b"RIFF";

/// `KSDATAFORMAT_SUBTYPE_IEEE_FLOAT` GUID (`00000003-0000-0010-8000-00aa00389b71`).
const WAV_SUBFORMAT_IEEE_FLOAT_GUID: [u8; 16] = [
    0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10, 0x00, 0x80, 0x00, 0x00, 0xAA, 0x00, 0x38, 0x9B, 0x71,
];

/// `KSDATAFORMAT_SUBTYPE_PCM` GUID (`00000001-0000-0010-8000-00aa00389b71`).
const WAV_SUBFORMAT_PCM_GUID: [u8; 16] = [
    0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10, 0x00, 0x80, 0x00, 0x00, 0xAA, 0x00, 0x38, 0x9B, 0x71,
];

/// Parses a `WAVEFORMATEX` / `WAVEFORMATEXTENSIBLE` buffer into `(track, avg_bytes_per_sec, browser_supported)`.
pub(crate) fn parse_wav_fmt_chunk(payload: &[u8]) -> Option<(MediaProbeAudioTrack, u32, bool)> {
    if payload.len() < 16 {
        return None;
    }
    let format_tag = u16::from_le_bytes([payload[0], payload[1]]);
    let channels = u16::from_le_bytes([payload[2], payload[3]]);
    let sample_rate_hz = u32::from_le_bytes([payload[4], payload[5], payload[6], payload[7]]);
    let avg_bytes_per_sec = u32::from_le_bytes([payload[8], payload[9], payload[10], payload[11]]);
    let bits_per_sample = u16::from_le_bytes([payload[14], payload[15]]);

    let (codec_id, codec_name, codec_rfc6381, browser_supported) = match format_tag {
        0x0001 => (
            "pcm_0x0001".to_owned(),
            "PCM".to_owned(),
            Some("1".to_owned()),
            true,
        ),
        0x0002 => (
            "adpcm_ms_0x0002".to_owned(),
            "MS ADPCM".to_owned(),
            None,
            false,
        ),
        0x0003 => (
            "ieee_float_0x0003".to_owned(),
            "IEEE Float PCM".to_owned(),
            Some("3".to_owned()),
            true,
        ),
        0x0006 => (
            "alaw_0x0006".to_owned(),
            "A-law PCM".to_owned(),
            Some("6".to_owned()),
            true,
        ),
        0x0007 => (
            "mulaw_0x0007".to_owned(),
            "mu-law PCM".to_owned(),
            Some("7".to_owned()),
            true,
        ),
        0x000A => (
            "wma_voice_0x000a".to_owned(),
            "WMA Voice".to_owned(),
            None,
            false,
        ),
        0x0011 => (
            "adpcm_ima_0x0011".to_owned(),
            "IMA ADPCM".to_owned(),
            None,
            false,
        ),
        0x0055 => (
            "mp3_0x0055".to_owned(),
            "MP3".to_owned(),
            Some("mp3".to_owned()),
            false,
        ),
        0x00FF | 0x1610 => (
            "aac".to_owned(),
            "AAC".to_owned(),
            Some("mp4a.40.2".to_owned()),
            false,
        ),
        0x0160 => ("wma1_0x0160".to_owned(), "WMA v1".to_owned(), None, false),
        0x0161 => ("wma2_0x0161".to_owned(), "WMA v2".to_owned(), None, false),
        0x0162 => (
            "wmapro_0x0162".to_owned(),
            "WMA Pro".to_owned(),
            None,
            false,
        ),
        0x0163 => (
            "wmalossless_0x0163".to_owned(),
            "WMA Lossless".to_owned(),
            None,
            false,
        ),
        0x2000 => (
            "ac3_0x2000".to_owned(),
            "AC-3".to_owned(),
            Some("ac-3".to_owned()),
            false,
        ),
        0x2001 => (
            "dts_0x2001".to_owned(),
            "DTS".to_owned(),
            Some("dtsc".to_owned()),
            false,
        ),
        0xFFFE => {
            if let Some(subformat) = payload.get(24..40) {
                if subformat == WAV_SUBFORMAT_PCM_GUID {
                    (
                        "pcm_extensible".to_owned(),
                        "PCM (Extensible)".to_owned(),
                        Some("1".to_owned()),
                        true,
                    )
                } else if subformat == WAV_SUBFORMAT_IEEE_FLOAT_GUID {
                    (
                        "ieee_float_extensible".to_owned(),
                        "IEEE Float PCM (Extensible)".to_owned(),
                        Some("3".to_owned()),
                        true,
                    )
                } else {
                    let sub_tag = u16::from_le_bytes([subformat[0], subformat[1]]);
                    (
                        format!("wav_ext_0x{sub_tag:04x}"),
                        format!("WAV Extensible (0x{sub_tag:04X})"),
                        None,
                        false,
                    )
                }
            } else {
                (
                    "wav_extensible".to_owned(),
                    "WAV Extensible".to_owned(),
                    None,
                    false,
                )
            }
        }
        other => (
            format!("wav_0x{other:04x}"),
            format!("WAV Format 0x{other:04X}"),
            None,
            false,
        ),
    };

    let bitrate_kbps = wav_bitrate_kbps(avg_bytes_per_sec);
    let track = MediaProbeAudioTrack {
        bit_depth: (bits_per_sample > 0).then_some(bits_per_sample),
        bitrate_kbps,
        channels: (channels > 0).then_some(channels),
        codec_id,
        codec_name,
        codec_rfc6381,
        sample_rate_hz: (sample_rate_hz > 0).then_some(sample_rate_hz),
    };
    Some((track, avg_bytes_per_sec, browser_supported))
}

/// Inspects a leading `RIFF` `AVI ` sample and returns the byte span required to cover its
/// `LIST hdrl` header when `hdrl` (or preceding `JUNK` chunks) extends past `sample`.
pub(crate) fn inspect_avi_header_size(sample: &[u8]) -> Option<u64> {
    if sample.len() < 12 || !sample.starts_with(&RIFF_MAGIC) || &sample[8..12] != b"AVI " {
        return None;
    }
    let mut offset: usize = 12;
    let mut chunks_scanned: usize = 0;

    while offset.saturating_add(8) <= sample.len() && chunks_scanned < MAX_MEDIA_PROBE_BOXES {
        chunks_scanned += 1;
        let chunk_id = &sample[offset..offset + 4];
        let chunk_size = u64::from(u32::from_le_bytes([
            sample[offset + 4],
            sample[offset + 5],
            sample[offset + 6],
            sample[offset + 7],
        ]));
        let padded_size = chunk_size.saturating_add(chunk_size & 1);
        let chunk_end = u64::try_from(offset)
            .ok()?
            .checked_add(8)?
            .checked_add(padded_size)?;
        let sample_len_u64 = u64::try_from(sample.len()).ok()?;

        if chunk_id == b"LIST" && offset + 12 <= sample.len() {
            let list_type = &sample[offset + 8..offset + 12];
            if list_type == b"hdrl" {
                return (chunk_end > sample_len_u64).then_some(chunk_end);
            }
            if list_type == b"movi" {
                return None;
            }
        }
        if chunk_end > sample_len_u64 {
            return Some(chunk_end.saturating_add(64 * 1024));
        }
        let next = usize::try_from(chunk_end).ok()?;
        if next <= offset {
            return None;
        }
        offset = next;
    }
    None
}

/// Inspects leading `RIFF` `AVI ` header bytes and returns `(duration_ms, width, height)` when
/// timing or natural video dimensions are declared by `hdrl`.
pub(crate) fn inspect_avi_header_summary(
    bytes: &[u8],
) -> Option<(Option<u64>, Option<u32>, Option<u32>)> {
    if bytes.len() < 12 || !bytes.starts_with(&RIFF_MAGIC) || &bytes[8..12] != b"AVI " {
        return None;
    }
    let size_bytes = u64::try_from(bytes.len()).unwrap_or(u64::MAX);
    let mut report = MediaProbeReport::new(size_bytes, ".avi", "video/x-msvideo");
    probe_avi_bytes(bytes, &mut report);
    let first_video = report.video_tracks.first();
    let duration_ms = report.duration_ms;
    let width = first_video.and_then(|track| track.width);
    let height = first_video.and_then(|track| track.height);
    (duration_ms.is_some() || width.is_some() || height.is_some()).then_some((
        duration_ms,
        width,
        height,
    ))
}

/// Inspects a leading `RIFF` `AVI ` container buffer for video/audio stream codecs and timing.
pub(crate) fn probe_avi_bytes(bytes: &[u8], report: &mut MediaProbeReport) {
    report.set_container("avi");
    report.detected_mime = Some("video/x-msvideo".to_owned());
    report.media_kind = MediaProbeKind::Video;

    if bytes.len() < 12 {
        report.push_issue("truncated_header");
        return;
    }
    let mut chunks_scanned: usize = 0;
    let mut default_width: Option<u32> = None;
    let mut default_height: Option<u32> = None;
    let mut default_fps_x100: Option<u32> = None;
    let mut offset: usize = 12;

    while offset.saturating_add(8) <= bytes.len() && chunks_scanned < MAX_MEDIA_PROBE_BOXES {
        chunks_scanned += 1;
        let chunk_id = &bytes[offset..offset + 4];
        let chunk_size = usize::try_from(u32::from_le_bytes([
            bytes[offset + 4],
            bytes[offset + 5],
            bytes[offset + 6],
            bytes[offset + 7],
        ]))
        .unwrap_or(0);
        let payload_start = offset + 8;
        let payload_end = payload_start.saturating_add(chunk_size).min(bytes.len());
        let padded_end = payload_start
            .saturating_add(chunk_size.saturating_add(chunk_size & 1))
            .min(bytes.len());

        if chunk_id == b"LIST" && payload_end >= payload_start + 4 {
            let list_type = &bytes[payload_start..payload_start + 4];
            if list_type == b"hdrl" {
                if payload_start
                    .checked_add(chunk_size)
                    .is_none_or(|end| end > bytes.len())
                {
                    report.push_issue("truncated_header");
                }
                parse_avi_hdrl_list(
                    &bytes[payload_start + 4..payload_end],
                    &mut chunks_scanned,
                    &mut default_width,
                    &mut default_height,
                    &mut default_fps_x100,
                    report,
                );
                break;
            }
        }
        if padded_end <= offset {
            break;
        }
        offset = padded_end;
    }

    if report.video_tracks.is_empty() && report.audio_tracks.is_empty() {
        report.push_issue("no_media_tracks");
    }
    if let Some(duration_ms) = report.duration_ms {
        report.bitrate_kbps = compute_bitrate_kbps(report.size_bytes, duration_ms);
    }
}

/// Inspects a leading `RIFF` `WAVE` container buffer for `fmt ` codec details and `data` duration.
pub(crate) fn probe_wav_bytes(bytes: &[u8], report: &mut MediaProbeReport) {
    report.set_container("wav");
    report.detected_mime = Some("audio/wav".to_owned());
    report.media_kind = MediaProbeKind::Audio;

    if bytes.len() < 12 {
        report.push_issue("truncated_header");
        return;
    }
    let mut chunks_scanned: usize = 0;
    let mut offset: usize = 12;
    let mut found_fmt = false;
    let mut avg_bytes_per_sec: u32 = 0;
    let mut data_chunk_bytes: Option<u64> = None;

    while offset.saturating_add(8) <= bytes.len() && chunks_scanned < MAX_MEDIA_PROBE_BOXES {
        chunks_scanned += 1;
        let chunk_id = &bytes[offset..offset + 4];
        let chunk_size_u32 = u32::from_le_bytes([
            bytes[offset + 4],
            bytes[offset + 5],
            bytes[offset + 6],
            bytes[offset + 7],
        ]);
        let chunk_size = usize::try_from(chunk_size_u32).unwrap_or(0);
        let payload_start = offset + 8;

        if chunk_id == b"fmt " && !found_fmt {
            found_fmt = true;
            let Some(fmt_payload) =
                bytes.get(payload_start..payload_start.saturating_add(chunk_size))
            else {
                report.push_issue("truncated_header");
                break;
            };
            if let Some((track, byte_rate, is_browser_supported)) = parse_wav_fmt_chunk(fmt_payload)
            {
                avg_bytes_per_sec = byte_rate;
                report.push_audio_track(track);
                if !is_browser_supported {
                    report.push_issue("unsupported_wav_format_tag");
                }
            } else {
                report.push_issue("corrupt_container_structure");
            }
        } else if chunk_id == b"data" {
            data_chunk_bytes = Some(u64::from(chunk_size_u32));
            if found_fmt {
                break;
            }
        }

        let padded_size = chunk_size.saturating_add(chunk_size & 1);
        let Some(next_offset) = payload_start.checked_add(padded_size) else {
            break;
        };
        if next_offset <= offset || next_offset > bytes.len() {
            break;
        }
        offset = next_offset;
    }

    if !found_fmt {
        report.push_issue("no_media_tracks");
        return;
    }

    if avg_bytes_per_sec > 0 {
        let payload_bytes =
            data_chunk_bytes.unwrap_or_else(|| report.size_bytes.saturating_sub(44));
        if payload_bytes > 0 {
            let denom = u128::from(avg_bytes_per_sec);
            let duration_ms = u128::from(payload_bytes)
                .checked_mul(1_000)
                .and_then(|scaled| scaled.checked_add(denom / 2))
                .map(|rounded| rounded / denom)
                .and_then(|ms| u64::try_from(ms).ok())
                .filter(|&ms| ms > 0);
            report.duration_ms = duration_ms;
        }
        report.bitrate_kbps = wav_bitrate_kbps(avg_bytes_per_sec);
    }
}

/// Maps an AVI video `FourCC` string to a concise human-readable codec name without heap allocation.
fn map_avi_video_fourcc_name(fourcc: &str) -> &'static str {
    let raw = fourcc.as_bytes();
    if raw.len() != 4 {
        return "Unknown video";
    }
    let upper = [
        raw[0].to_ascii_uppercase(),
        raw[1].to_ascii_uppercase(),
        raw[2].to_ascii_uppercase(),
        raw[3].to_ascii_uppercase(),
    ];
    match &upper {
        b"H264" | b"X264" | b"AVC1" => "H.264",
        b"HEVC" | b"H265" | b"HVC1" => "HEVC",
        b"XVID" | b"DIVX" | b"DX50" | b"FMP4" | b"MP4V" => "MPEG-4",
        b"MP42" | b"MP43" | b"MPG4" => "MS MPEG-4",
        b"WMV1" => "WMV1",
        b"WMV2" => "WMV2",
        b"WMV3" => "WMV3 (VC-1 Simple/Main)",
        b"WVC1" => "VC-1 Advanced",
        b"MPEG" | b"MPG1" => "MPEG-1",
        b"MPG2" => "MPEG-2",
        b"MJPG" | b"JPEG" => "MJPEG",
        b"DVSD" | b"DV25" | b"DV50" => "DV",
        b"CVID" => "Cinepak",
        b"IV31" | b"IV32" | b"IV41" | b"IV50" => "Indeo",
        b"HFYU" => "HuffYUV",
        b"FFV1" => "FFV1",
        b"LAGS" => "Lagarith",
        b"RV40" => "RealVideo 4",
        b"VP80" => "VP8",
        b"VP90" => "VP9",
        b"AV01" => "AV1",
        _ => "Unknown video",
    }
}

/// Parses an AVI `hdrl` LIST payload for `avih` and nested `strl` stream descriptors.
fn parse_avi_hdrl_list(
    payload: &[u8],
    chunks_scanned: &mut usize,
    default_width: &mut Option<u32>,
    default_height: &mut Option<u32>,
    default_fps_x100: &mut Option<u32>,
    report: &mut MediaProbeReport,
) {
    let mut offset: usize = 0;
    while offset.saturating_add(8) <= payload.len() && *chunks_scanned < MAX_MEDIA_PROBE_BOXES {
        *chunks_scanned += 1;
        let chunk_id = &payload[offset..offset + 4];
        let chunk_size = usize::try_from(u32::from_le_bytes([
            payload[offset + 4],
            payload[offset + 5],
            payload[offset + 6],
            payload[offset + 7],
        ]))
        .unwrap_or(0);
        let body_start = offset + 8;
        let body_end = body_start.saturating_add(chunk_size).min(payload.len());
        let padded_end = body_start
            .saturating_add(chunk_size.saturating_add(chunk_size & 1))
            .min(payload.len());

        if chunk_id == b"avih" && body_end >= body_start + 40 {
            let avih = &payload[body_start..body_end];
            let microsec_per_frame = u32::from_le_bytes([avih[0], avih[1], avih[2], avih[3]]);
            let total_frames = u32::from_le_bytes([avih[16], avih[17], avih[18], avih[19]]);
            let width = u32::from_le_bytes([avih[32], avih[33], avih[34], avih[35]]);
            let height = u32::from_le_bytes([avih[36], avih[37], avih[38], avih[39]]);
            if width > 0 && height > 0 {
                *default_width = Some(width);
                *default_height = Some(height);
            }
            if microsec_per_frame > 0 {
                let denom = u64::from(microsec_per_frame);
                *default_fps_x100 = u32::try_from((100_000_000_u64 + denom / 2) / denom)
                    .ok()
                    .filter(|&fps| fps > 0);
                if total_frames > 0 && report.duration_ms.is_none() {
                    let duration_us = u64::from(total_frames).saturating_mul(denom);
                    report.duration_ms =
                        Some(duration_us.saturating_add(500) / 1_000).filter(|&ms| ms > 0);
                }
            }
        } else if chunk_id == b"LIST" && body_end >= body_start + 4 {
            let list_type = &payload[body_start..body_start + 4];
            if list_type == b"strl" {
                parse_avi_strl_list(
                    &payload[body_start + 4..body_end],
                    chunks_scanned,
                    *default_width,
                    *default_height,
                    *default_fps_x100,
                    report,
                );
            }
        }
        if padded_end <= offset {
            break;
        }
        offset = padded_end;
    }
}

/// Parses one AVI `strl` stream list (`strh` + `strf`) for video or audio codec metadata.
fn parse_avi_strl_list(
    payload: &[u8],
    chunks_scanned: &mut usize,
    default_width: Option<u32>,
    default_height: Option<u32>,
    default_fps_x100: Option<u32>,
    report: &mut MediaProbeReport,
) {
    let mut offset: usize = 0;
    let mut stream_type: Option<[u8; 4]> = None;
    let mut handler_fourcc = String::new();
    let mut stream_fps_x100 = default_fps_x100;
    let mut strf_slice: Option<&[u8]> = None;

    while offset.saturating_add(8) <= payload.len() && *chunks_scanned < MAX_MEDIA_PROBE_BOXES {
        *chunks_scanned += 1;
        let chunk_id = &payload[offset..offset + 4];
        let chunk_size = usize::try_from(u32::from_le_bytes([
            payload[offset + 4],
            payload[offset + 5],
            payload[offset + 6],
            payload[offset + 7],
        ]))
        .unwrap_or(0);
        let body_start = offset + 8;
        let body_end = body_start.saturating_add(chunk_size).min(payload.len());
        let padded_end = body_start
            .saturating_add(chunk_size.saturating_add(chunk_size & 1))
            .min(payload.len());

        if chunk_id == b"strh" && body_end >= body_start + 28 {
            let strh = &payload[body_start..body_end];
            stream_type = Some([strh[0], strh[1], strh[2], strh[3]]);
            handler_fourcc = sanitize_ascii_token(&strh[4..8], 8);
            let scale = u32::from_le_bytes([strh[20], strh[21], strh[22], strh[23]]);
            let rate = u32::from_le_bytes([strh[24], strh[25], strh[26], strh[27]]);
            if scale > 0 && rate > 0 {
                let scale_u64 = u64::from(scale);
                stream_fps_x100 = u64::from(rate)
                    .checked_mul(100)
                    .map(|scaled| (scaled + scale_u64 / 2) / scale_u64)
                    .and_then(|value| u32::try_from(value).ok())
                    .filter(|&value| value > 0 && value <= 24_000);
            }
        } else if chunk_id == b"strf" {
            strf_slice = Some(&payload[body_start..body_end]);
        }
        if padded_end <= offset {
            break;
        }
        offset = padded_end;
    }

    match stream_type.as_ref() {
        Some(b"vids") => {
            let (width, height, compression_fourcc) = if let Some(bitmap) = strf_slice {
                if bitmap.len() >= 20 {
                    let raw_bmp_width =
                        i32::from_le_bytes([bitmap[4], bitmap[5], bitmap[6], bitmap[7]]);
                    let bmp_width = u32::try_from(raw_bmp_width).ok().filter(|&value| value > 0);
                    let raw_bmp_height =
                        i32::from_le_bytes([bitmap[8], bitmap[9], bitmap[10], bitmap[11]]);
                    let bmp_height = (raw_bmp_height != 0).then(|| raw_bmp_height.unsigned_abs());
                    let comp = sanitize_ascii_token(&bitmap[16..20], 8);
                    (
                        bmp_width.or(default_width),
                        bmp_height.or(default_height),
                        comp,
                    )
                } else {
                    (default_width, default_height, String::new())
                }
            } else {
                (default_width, default_height, String::new())
            };
            let codec_id = if !compression_fourcc.is_empty() {
                compression_fourcc
            } else if !handler_fourcc.is_empty() {
                handler_fourcc
            } else {
                "unknown".to_owned()
            };
            report.push_video_track(MediaProbeVideoTrack {
                codec_name: map_avi_video_fourcc_name(&codec_id).to_owned(),
                codec_id,
                codec_rfc6381: None,
                fps_x100: stream_fps_x100,
                height,
                width,
            });
        }
        Some(b"auds") => {
            if let Some(wavefmt) = strf_slice {
                if let Some((track, _, _)) = parse_wav_fmt_chunk(wavefmt) {
                    report.push_audio_track(track);
                }
            }
        }
        Some(b"txts") => {
            report.subtitle_track_count = report.subtitle_track_count.saturating_add(1);
        }
        _ => {}
    }
}

/// Converts WAV `nAvgBytesPerSec` into rounded kilobits per second without `u32` overflow.
fn wav_bitrate_kbps(avg_bytes_per_sec: u32) -> Option<u32> {
    if avg_bytes_per_sec == 0 {
        return None;
    }
    let kbps = (u64::from(avg_bytes_per_sec) * 8 + 500) / 1_000;
    u32::try_from(kbps).ok().filter(|&value| value > 0)
}

#[cfg(test)]
mod tests {
    use crate::media_probe::probe_media_bytes;

    fn build_minimal_wav(avg_bytes_per_sec: u32) -> Vec<u8> {
        let mut fmt = Vec::with_capacity(16);
        fmt.extend_from_slice(&0x0001_u16.to_le_bytes()); // PCM
        fmt.extend_from_slice(&2_u16.to_le_bytes()); // stereo
        fmt.extend_from_slice(&48_000_u32.to_le_bytes()); // sample rate
        fmt.extend_from_slice(&avg_bytes_per_sec.to_le_bytes());
        fmt.extend_from_slice(&4_u16.to_le_bytes()); // block align
        fmt.extend_from_slice(&16_u16.to_le_bytes()); // bits per sample

        let mut wav = Vec::with_capacity(44);
        wav.extend_from_slice(b"RIFF");
        wav.extend_from_slice(&36_u32.to_le_bytes());
        wav.extend_from_slice(b"WAVE");
        wav.extend_from_slice(b"fmt ");
        wav.extend_from_slice(&16_u32.to_le_bytes());
        wav.extend_from_slice(&fmt);
        wav.extend_from_slice(b"data");
        wav.extend_from_slice(&0_u32.to_le_bytes());
        wav
    }

    #[test]
    fn wav_high_avg_bytes_per_sec_computes_bitrate_without_u32_overflow() {
        let boundary_wav = build_minimal_wav(0x2000_0000);
        let boundary_report = probe_media_bytes(
            &boundary_wav,
            u64::try_from(boundary_wav.len()).expect("wav len fits u64"),
            ".wav",
            "audio/wav",
        );
        let expected_boundary = Some(4_294_967);
        assert_eq!(boundary_report.bitrate_kbps, expected_boundary);
        assert_eq!(
            boundary_report.audio_tracks[0].bitrate_kbps,
            expected_boundary
        );

        let max_wav = build_minimal_wav(u32::MAX);
        let max_report = probe_media_bytes(
            &max_wav,
            u64::try_from(max_wav.len()).expect("wav len fits u64"),
            ".wav",
            "audio/wav",
        );
        let expected_max = Some(34_359_738);
        assert_eq!(max_report.bitrate_kbps, expected_max);
        assert_eq!(max_report.audio_tracks[0].bitrate_kbps, expected_max);
    }

    #[test]
    fn avi_rejects_negative_bitmap_width_and_flags_truncated_hdrl() {
        let mut stream_header = vec![0_u8; 28];
        stream_header[0..4].copy_from_slice(b"vids");
        stream_header[4..8].copy_from_slice(b"XVID");
        let mut stream_format = vec![0_u8; 40];
        stream_format[0..4].copy_from_slice(&40_u32.to_le_bytes());
        stream_format[4..8].copy_from_slice(&(-1_i32).to_le_bytes()); // negative width must be ignored
        stream_format[8..12].copy_from_slice(&(-480_i32).to_le_bytes()); // top-down DIB height -> 480
        stream_format[16..20].copy_from_slice(b"XVID");

        let mut stream_list = Vec::from(&b"strlstrh"[..]);
        stream_list.extend_from_slice(&28_u32.to_le_bytes());
        stream_list.extend_from_slice(&stream_header);
        stream_list.extend_from_slice(b"strf");
        stream_list.extend_from_slice(&40_u32.to_le_bytes());
        stream_list.extend_from_slice(&stream_format);

        let mut hdrl = Vec::from(&b"hdrlLIST"[..]);
        hdrl.extend_from_slice(
            &u32::try_from(stream_list.len())
                .expect("stream_list")
                .to_le_bytes(),
        );
        hdrl.extend_from_slice(&stream_list);

        let mut avi = Vec::from(&b"RIFF\x00\x04\x00\x00AVI LIST"[..]);
        // Declare hdrl length larger than available bytes to test truncated_header flag.
        avi.extend_from_slice(
            &u32::try_from(hdrl.len() + 64)
                .expect("oversized hdrl")
                .to_le_bytes(),
        );
        avi.extend_from_slice(&hdrl);

        let report = probe_media_bytes(
            &avi,
            u64::try_from(avi.len()).expect("avi len"),
            ".avi",
            "video/x-msvideo",
        );
        assert_eq!(report.video_tracks.len(), 1);
        assert_eq!(report.video_tracks[0].width, None);
        assert_eq!(report.video_tracks[0].height, Some(480));
        assert!(report
            .issues
            .iter()
            .any(|issue| issue == "truncated_header"));
    }
}
