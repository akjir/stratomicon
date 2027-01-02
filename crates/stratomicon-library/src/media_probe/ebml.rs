// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure header inspection for `EBML` (`WebM` and `Matroska`) media containers extracting doctype,
//! duration, video/audio/subtitle track codecs, dimensions, FPS, sample rate, channels, and bit depth.

use crate::media_probe::types::{
    compute_bitrate_kbps, sanitize_ascii_token, MediaProbeAudioTrack, MediaProbeKind,
    MediaProbeReport, MediaProbeVideoTrack, MAX_MEDIA_PROBE_BOXES,
};

/// Default Matroska/WebM `TimestampScale` in nanoseconds (`1 ms`).
const DEFAULT_EBML_TIMESTAMP_SCALE_NS: u64 = 1_000_000;

/// Canonical 4-byte EBML root element identifier (`WebM` / `Matroska`).
pub(crate) const EBML_MAGIC: [u8; 4] = [0x1A, 0x45, 0xDF, 0xA3];

/// Decoded EBML VINT payload size.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum EbmlSize {
    Known(u64),
    Unknown,
}

/// Returns true when a leading EBML sample does not contain a complete `Segment -> Tracks`
/// element (`0x1654_AE6B`), signaling that a bounded extended read (`<= 2 MiB`) is required.
///
/// Performs zero heap allocations by scanning only top-level EBML and `Segment` child headers.
#[must_use]
pub(crate) fn ebml_sample_needs_extended_read(sample: &[u8]) -> bool {
    if !sample.starts_with(&EBML_MAGIC) {
        return false;
    }
    let mut elements_scanned: usize = 0;
    let mut offset: usize = 0;
    let mut segment_range: Option<(usize, usize)> = None;

    while offset < sample.len() && elements_scanned < MAX_MEDIA_PROBE_BOXES {
        elements_scanned += 1;
        let Some((element_id, payload_size, payload_start)) =
            read_ebml_element_header(sample, offset, sample.len())
        else {
            return true;
        };
        if element_id == 0x1853_8067 {
            let segment_end = resolve_element_end(payload_start, payload_size, sample.len());
            segment_range = Some((payload_start, segment_end));
            break;
        }
        let EbmlSize::Known(size) = payload_size else {
            return true;
        };
        let Some(next) = usize::try_from(size)
            .ok()
            .and_then(|length| payload_start.checked_add(length))
        else {
            return true;
        };
        if next <= offset || next > sample.len() {
            return true;
        }
        offset = next;
    }

    let Some((seg_start, seg_end)) = segment_range else {
        return true;
    };
    let mut seg_offset = seg_start;
    while seg_offset < seg_end && elements_scanned < MAX_MEDIA_PROBE_BOXES {
        elements_scanned += 1;
        let Some((element_id, payload_size, payload_start)) =
            read_ebml_element_header(sample, seg_offset, seg_end)
        else {
            return true;
        };
        if element_id == 0x1654_AE6B {
            return match payload_size {
                EbmlSize::Known(size) => usize::try_from(size)
                    .ok()
                    .and_then(|length| payload_start.checked_add(length))
                    .is_none_or(|end| end > seg_end),
                EbmlSize::Unknown => false,
            };
        }
        let EbmlSize::Known(size) = payload_size else {
            return false;
        };
        let Some(next) = usize::try_from(size)
            .ok()
            .and_then(|length| payload_start.checked_add(length))
        else {
            return true;
        };
        if next <= seg_offset || next > seg_end {
            return true;
        }
        seg_offset = next;
    }
    true
}

/// Inspects leading EBML (`WebM`/`Matroska`) bytes and returns `(duration_ms, width, height)`
/// without decoding media frames.
pub(crate) fn inspect_ebml_header_summary(
    bytes: &[u8],
) -> Option<(Option<u64>, Option<u32>, Option<u32>)> {
    if !bytes.starts_with(&EBML_MAGIC) {
        return None;
    }
    let size_bytes = u64::try_from(bytes.len()).unwrap_or(u64::MAX);
    let mut report = MediaProbeReport::new(size_bytes, ".webm", "video/webm");
    probe_ebml_bytes(bytes, &mut report);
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

/// Inspects a leading EBML (`WebM` / `Matroska`) buffer and populates `report`.
pub(crate) fn probe_ebml_bytes(bytes: &[u8], report: &mut MediaProbeReport) {
    let mut elements_scanned: usize = 0;
    let mut doctype = String::new();
    let mut segment_range: Option<(usize, usize)> = None;
    let mut offset: usize = 0;

    while offset < bytes.len() && elements_scanned < MAX_MEDIA_PROBE_BOXES {
        elements_scanned += 1;
        let Some((element_id, payload_size, payload_start)) =
            read_ebml_element_header(bytes, offset, bytes.len())
        else {
            if offset == 0 {
                report.push_issue("corrupt_container_structure");
            }
            break;
        };
        if element_id == 0x1A45_DFA3 {
            let header_end = resolve_element_end(payload_start, payload_size, bytes.len());
            doctype =
                parse_ebml_header_doctype(bytes, payload_start, header_end, &mut elements_scanned);
            if header_end <= offset {
                break;
            }
            offset = header_end;
            continue;
        }
        if element_id == 0x1853_8067 {
            let segment_end = resolve_element_end(payload_start, payload_size, bytes.len());
            segment_range = Some((payload_start, segment_end));
            break;
        }
        let EbmlSize::Known(size) = payload_size else {
            break;
        };
        let Some(next) = usize::try_from(size)
            .ok()
            .and_then(|length| payload_start.checked_add(length))
        else {
            break;
        };
        if next <= offset || next > bytes.len() {
            break;
        }
        offset = next;
    }

    let is_webm = doctype.eq_ignore_ascii_case("webm");
    let container_name = if is_webm { "webm" } else { "matroska" };
    report.set_container(container_name);
    if !doctype.is_empty() {
        report.container_brand = Some(doctype.to_ascii_lowercase());
    }

    if let Some((seg_start, seg_end)) = segment_range {
        let mut seg_offset = seg_start;
        let mut found_info = false;
        let mut found_tracks = false;

        while seg_offset < seg_end && elements_scanned < MAX_MEDIA_PROBE_BOXES {
            elements_scanned += 1;
            let Some((element_id, payload_size, payload_start)) =
                read_ebml_element_header(bytes, seg_offset, seg_end)
            else {
                break;
            };
            let payload_end = resolve_element_end(payload_start, payload_size, seg_end);
            match element_id {
                0x1549_A966 if !found_info => {
                    found_info = true;
                    parse_ebml_info(
                        bytes,
                        payload_start,
                        payload_end,
                        &mut elements_scanned,
                        report,
                    );
                }
                0x1654_AE6B if !found_tracks => {
                    found_tracks = true;
                    parse_ebml_tracks(
                        bytes,
                        payload_start,
                        payload_end,
                        &mut elements_scanned,
                        report,
                    );
                }
                0x1F43_B675 if found_info && found_tracks => break,
                _ => {}
            }
            if matches!(payload_size, EbmlSize::Unknown) {
                break;
            }
            if found_info && found_tracks {
                break;
            }
            if payload_end <= seg_offset {
                break;
            }
            seg_offset = payload_end;
        }
    } else {
        report.push_issue("truncated_header");
    }

    if !report.video_tracks.is_empty() {
        report.media_kind = MediaProbeKind::Video;
        report.detected_mime = Some(if is_webm {
            "video/webm".to_owned()
        } else {
            "video/x-matroska".to_owned()
        });
    } else if !report.audio_tracks.is_empty() {
        report.media_kind = MediaProbeKind::Audio;
        report.detected_mime = Some(if is_webm {
            "audio/webm".to_owned()
        } else {
            "audio/x-matroska".to_owned()
        });
    } else {
        report.media_kind = MediaProbeKind::Video;
        report.detected_mime = Some(if is_webm {
            "video/webm".to_owned()
        } else {
            "video/x-matroska".to_owned()
        });
        if !report.issues.iter().any(|item| item == "truncated_header") {
            report.push_issue("no_media_tracks");
        }
    }

    if let Some(duration_ms) = report.duration_ms {
        report.bitrate_kbps = compute_bitrate_kbps(report.size_bytes, duration_ms);
    }
}

/// Converts a positive finite `f64` multiplied by `scale_num / scale_den` into a rounded `u64`
/// using pure IEEE-754 integer bit math (zero lossy float-to-int casts).
fn ebml_scaled_float_to_u64(raw_value: f64, scale_num: u64, scale_den: u64) -> Option<u64> {
    if !raw_value.is_finite() || raw_value <= 0.0 || scale_num == 0 || scale_den == 0 {
        return None;
    }
    let bits = raw_value.to_bits();
    if (bits >> 63) != 0 {
        return None;
    }
    let raw_exp = u32::try_from((bits >> 52) & 0x7FF).ok()?;
    let frac = bits & 0x000F_FFFF_FFFF_FFFF;
    let (mantissa, exp2): (u128, i32) = if raw_exp == 0 {
        if frac == 0 {
            return None;
        }
        (u128::from(frac), -1074)
    } else if raw_exp == 0x7FF {
        return None;
    } else {
        let biased = i32::try_from(raw_exp).ok()?;
        (u128::from((1_u64 << 52) | frac), biased - 1075)
    };

    let numerator_u128 = mantissa.checked_mul(u128::from(scale_num))?;
    let divisor = u128::from(scale_den);
    let rounded = if exp2 >= 0 {
        let shift = u32::try_from(exp2).ok()?;
        if shift > 107 {
            return None;
        }
        let quotient = (numerator_u128 / divisor).checked_shl(shift)?;
        let remainder = numerator_u128 % divisor;
        let extra = remainder.checked_shl(shift)?.checked_add(divisor / 2)? / divisor;
        quotient.checked_add(extra)?
    } else {
        let neg_shift = u32::try_from(exp2.checked_neg()?).ok()?;
        if neg_shift >= 128 {
            return Some(0);
        }
        if neg_shift <= 107 {
            let full_div = divisor << neg_shift;
            numerator_u128.saturating_add(full_div / 2) / full_div
        } else {
            let pre_shift = neg_shift - 64;
            let shrunk = numerator_u128 >> pre_shift;
            let full_div = divisor << 64;
            shrunk.saturating_add(full_div / 2) / full_div
        }
    };
    u64::try_from(rounded).ok()
}

/// Maps a Matroska/WebM audio `CodecID` to `(human_name, optional_rfc6381_hint)`.
fn map_ebml_audio_codec(codec_id: &str) -> (&'static str, Option<&'static str>) {
    match codec_id {
        "A_OPUS" => ("Opus", Some("opus")),
        "A_VORBIS" => ("Vorbis", Some("vorbis")),
        "A_AAC" | "A_AAC/MPEG4/LC" | "A_AAC/MPEG2/LC" => ("AAC-LC", Some("mp4a.40.2")),
        "A_AAC/MPEG4/SBR" | "A_AAC/MPEG4/LC/SBR" | "A_AAC/MPEG2/LC/SBR" => {
            ("HE-AAC", Some("mp4a.40.5"))
        }
        "A_AAC/MPEG4/MAIN" | "A_AAC/MPEG2/MAIN" => ("AAC-Main", Some("mp4a.40.1")),
        "A_MPEG/L3" => ("MP3", Some("mp3")),
        "A_MPEG/L2" => ("MP2", None),
        "A_MPEG/L1" => ("MP1", None),
        "A_FLAC" => ("FLAC", Some("flac")),
        "A_AC3" => ("AC-3", Some("ac-3")),
        "A_EAC3" => ("E-AC-3", Some("ec-3")),
        "A_DTS" | "A_DTS/EXPRESS" | "A_DTS/LOSSLESS" => ("DTS", Some("dtsc")),
        "A_TRUEHD" => ("TrueHD", Some("mlpa")),
        "A_ALAC" => ("ALAC", Some("alac")),
        "A_PCM/INT/LIT" | "A_PCM/INT/BIG" => ("PCM", None),
        "A_PCM/FLOAT/IEEE" => ("IEEE Float PCM", None),
        _ if codec_id.starts_with("A_AAC") => ("AAC", Some("mp4a.40.2")),
        _ if codec_id.starts_with("A_PCM") => ("PCM", None),
        _ => ("Unknown audio", None),
    }
}

/// Maps a Matroska/WebM video `CodecID` (and optional `CodecPrivate`) to `(human_name, rfc6381_hint)`.
fn map_ebml_video_codec(
    codec_id: &str,
    codec_private: Option<&[u8]>,
) -> (&'static str, Option<String>) {
    match codec_id {
        "V_MPEG4/ISO/AVC" => {
            let rfc = codec_private
                .filter(|bytes| bytes.len() >= 4 && bytes[0] == 1)
                .map(|bytes| format!("avc1.{:02X}{:02X}{:02X}", bytes[1], bytes[2], bytes[3]))
                .or_else(|| Some("avc1".to_owned()));
            ("H.264", rfc)
        }
        "V_MPEGH/ISO/HEVC" => ("HEVC", Some("hvc1".to_owned())),
        "V_VP8" => ("VP8", Some("vp8".to_owned())),
        "V_VP9" => ("VP9", Some("vp09".to_owned())),
        "V_AV1" => ("AV1", Some("av01".to_owned())),
        "V_THEORA" => ("Theora", Some("theora".to_owned())),
        "V_MPEG2" => ("MPEG-2", None),
        "V_MPEG1" => ("MPEG-1", None),
        "V_MPEG4/ISO/ASP" | "V_MPEG4/ISO/SP" => ("MPEG-4", Some("mp4v".to_owned())),
        _ => ("Unknown video", None),
    }
}

/// Parses `DocType` (`0x4282`) inside the root `EBML` header element.
fn parse_ebml_header_doctype(
    bytes: &[u8],
    start: usize,
    end: usize,
    elements_scanned: &mut usize,
) -> String {
    let mut offset = start;
    while offset < end && *elements_scanned < MAX_MEDIA_PROBE_BOXES {
        *elements_scanned += 1;
        let Some((element_id, EbmlSize::Known(size), payload_start)) =
            read_ebml_element_header(bytes, offset, end)
        else {
            break;
        };
        let payload_end = resolve_element_end(payload_start, EbmlSize::Known(size), end);
        if element_id == 0x0000_4282 {
            return sanitize_ascii_token(&bytes[payload_start..payload_end], 32);
        }
        if payload_end <= offset {
            break;
        }
        offset = payload_end;
    }
    String::new()
}

/// Parses `TimestampScale` and `Duration` from `Segment -> Info`.
fn parse_ebml_info(
    bytes: &[u8],
    start: usize,
    end: usize,
    elements_scanned: &mut usize,
    report: &mut MediaProbeReport,
) {
    let mut timestamp_scale_ns = DEFAULT_EBML_TIMESTAMP_SCALE_NS;
    let mut duration_ticks: Option<f64> = None;
    let mut offset = start;

    while offset < end && *elements_scanned < MAX_MEDIA_PROBE_BOXES {
        *elements_scanned += 1;
        let Some((element_id, EbmlSize::Known(size), payload_start)) =
            read_ebml_element_header(bytes, offset, end)
        else {
            break;
        };
        let payload_end = resolve_element_end(payload_start, EbmlSize::Known(size), end);
        let payload = &bytes[payload_start..payload_end];
        if element_id == 0x002A_D7B1 {
            if let Some(scale) = read_ebml_uint(payload).filter(|&value| value > 0) {
                timestamp_scale_ns = scale;
            }
        } else if element_id == 0x0000_4489 {
            duration_ticks = read_ebml_float(payload);
        }
        if payload_end <= offset {
            break;
        }
        offset = payload_end;
    }

    if let Some(ticks) = duration_ticks {
        report.duration_ms =
            ebml_scaled_float_to_u64(ticks, timestamp_scale_ns, 1_000_000).filter(|&ms| ms > 0);
    }
}

/// Parses `Segment -> Tracks` entries into video, audio, and subtitle metadata on `report`.
fn parse_ebml_tracks(
    bytes: &[u8],
    start: usize,
    end: usize,
    elements_scanned: &mut usize,
    report: &mut MediaProbeReport,
) {
    let mut offset = start;
    while offset < end && *elements_scanned < MAX_MEDIA_PROBE_BOXES {
        *elements_scanned += 1;
        let Some((element_id, payload_size, payload_start)) =
            read_ebml_element_header(bytes, offset, end)
        else {
            break;
        };
        let payload_end = resolve_element_end(payload_start, payload_size, end);
        if element_id == 0x0000_00AE {
            parse_ebml_track_entry(bytes, payload_start, payload_end, elements_scanned, report);
        }
        if matches!(payload_size, EbmlSize::Unknown) || payload_end <= offset {
            break;
        }
        offset = payload_end;
    }
}

/// Parses one `TrackEntry` (`0xAE`) into a video track, audio track, or subtitle increment.
fn parse_ebml_track_entry(
    bytes: &[u8],
    start: usize,
    end: usize,
    elements_scanned: &mut usize,
    report: &mut MediaProbeReport,
) {
    let mut track_type: Option<u64> = None;
    let mut codec_id = String::new();
    let mut codec_private: Option<&[u8]> = None;
    let mut default_duration_ns: Option<u64> = None;
    let mut video_dims: Option<(Option<u32>, Option<u32>)> = None;
    let mut audio_params: Option<(Option<u32>, Option<u16>, Option<u16>)> = None;
    let mut offset = start;

    while offset < end && *elements_scanned < MAX_MEDIA_PROBE_BOXES {
        *elements_scanned += 1;
        let Some((element_id, EbmlSize::Known(size), payload_start)) =
            read_ebml_element_header(bytes, offset, end)
        else {
            break;
        };
        let payload_end = resolve_element_end(payload_start, EbmlSize::Known(size), end);
        let payload = &bytes[payload_start..payload_end];
        match element_id {
            0x0000_0083 => track_type = read_ebml_uint(payload),
            0x0000_0086 => codec_id = sanitize_ascii_token(payload, 64),
            0x0000_63A2 => codec_private = Some(payload),
            0x0023_E383 => {
                default_duration_ns = read_ebml_uint(payload).filter(|&value| value > 0);
            }
            0x0000_00E0 => {
                video_dims = Some(parse_ebml_video_box(
                    bytes,
                    payload_start,
                    payload_end,
                    elements_scanned,
                ));
            }
            0x0000_00E1 => {
                audio_params = Some(parse_ebml_audio_box(
                    bytes,
                    payload_start,
                    payload_end,
                    elements_scanned,
                ));
            }
            _ => {}
        }
        if payload_end <= offset {
            break;
        }
        offset = payload_end;
    }

    match track_type {
        Some(1) => {
            let (codec_name, codec_rfc6381) = map_ebml_video_codec(&codec_id, codec_private);
            let fps_x100 = default_duration_ns.and_then(|duration_ns| {
                let value =
                    (100_000_000_000_u128 + u128::from(duration_ns) / 2) / u128::from(duration_ns);
                u32::try_from(value)
                    .ok()
                    .filter(|&fps| fps > 0 && fps <= 24_000)
            });
            let (width, height) = video_dims.unwrap_or((None, None));
            report.push_video_track(MediaProbeVideoTrack {
                codec_id: if codec_id.is_empty() {
                    "unknown".to_owned()
                } else {
                    codec_id
                },
                codec_name: codec_name.to_owned(),
                codec_rfc6381,
                fps_x100,
                height,
                width,
            });
        }
        Some(2) => {
            let (codec_name, rfc_opt) = map_ebml_audio_codec(&codec_id);
            let (sample_rate_hz, channels, bit_depth) =
                audio_params.unwrap_or((Some(8_000), Some(1), None));
            report.push_audio_track(MediaProbeAudioTrack {
                bit_depth,
                bitrate_kbps: None,
                channels,
                codec_id: if codec_id.is_empty() {
                    "unknown".to_owned()
                } else {
                    codec_id
                },
                codec_name: codec_name.to_owned(),
                codec_rfc6381: rfc_opt.map(str::to_owned),
                sample_rate_hz,
            });
        }
        Some(17) => {
            report.subtitle_track_count = report.subtitle_track_count.saturating_add(1);
        }
        _ => {}
    }
}

/// Parses `SamplingFrequency`, `Channels`, and `BitDepth` inside EBML `Audio` (`0xE1`).
fn parse_ebml_audio_box(
    bytes: &[u8],
    start: usize,
    end: usize,
    elements_scanned: &mut usize,
) -> (Option<u32>, Option<u16>, Option<u16>) {
    // Per Matroska spec defaults: SamplingFrequency=8000, Channels=1.
    let mut sample_rate_hz: Option<u32> = None;
    let mut channels: Option<u16> = None;
    let mut bit_depth: Option<u16> = None;
    let mut offset = start;

    while offset < end && *elements_scanned < MAX_MEDIA_PROBE_BOXES {
        *elements_scanned += 1;
        let Some((element_id, EbmlSize::Known(size), payload_start)) =
            read_ebml_element_header(bytes, offset, end)
        else {
            break;
        };
        let payload_end = resolve_element_end(payload_start, EbmlSize::Known(size), end);
        let payload = &bytes[payload_start..payload_end];
        match element_id {
            0x0000_00B5 => {
                if let Some(raw_hz) = read_ebml_float(payload) {
                    sample_rate_hz = ebml_scaled_float_to_u64(raw_hz, 1, 1)
                        .and_then(|value| u32::try_from(value).ok())
                        .filter(|&hz| hz > 0);
                }
            }
            0x0000_009F => {
                channels = read_ebml_uint(payload)
                    .and_then(|value| u16::try_from(value).ok())
                    .filter(|&count| count > 0);
            }
            0x0000_6264 => {
                bit_depth = read_ebml_uint(payload)
                    .and_then(|value| u16::try_from(value).ok())
                    .filter(|&depth| depth > 0);
            }
            _ => {}
        }
        if payload_end <= offset {
            break;
        }
        offset = payload_end;
    }

    (
        sample_rate_hz.or(Some(8_000)),
        channels.or(Some(1)),
        bit_depth,
    )
}

/// Parses `PixelWidth` and `PixelHeight` inside EBML `Video` (`0xE0`).
fn parse_ebml_video_box(
    bytes: &[u8],
    start: usize,
    end: usize,
    elements_scanned: &mut usize,
) -> (Option<u32>, Option<u32>) {
    let mut pixel_width: Option<u32> = None;
    let mut pixel_height: Option<u32> = None;
    let mut offset = start;

    while offset < end && *elements_scanned < MAX_MEDIA_PROBE_BOXES {
        *elements_scanned += 1;
        let Some((element_id, EbmlSize::Known(size), payload_start)) =
            read_ebml_element_header(bytes, offset, end)
        else {
            break;
        };
        let payload_end = resolve_element_end(payload_start, EbmlSize::Known(size), end);
        let payload = &bytes[payload_start..payload_end];
        if element_id == 0x0000_00B0 {
            pixel_width = read_ebml_uint(payload)
                .and_then(|value| u32::try_from(value).ok())
                .filter(|&value| value > 0);
        } else if element_id == 0x0000_00BA {
            pixel_height = read_ebml_uint(payload)
                .and_then(|value| u32::try_from(value).ok())
                .filter(|&value| value > 0);
        }
        if payload_end <= offset {
            break;
        }
        offset = payload_end;
    }

    (pixel_width, pixel_height)
}

/// Reads an EBML element `(id, payload_size, payload_start)` within `bytes[offset..limit]`.
fn read_ebml_element_header(
    bytes: &[u8],
    offset: usize,
    limit: usize,
) -> Option<(u32, EbmlSize, usize)> {
    let (element_id, size_offset) = read_ebml_id(bytes, offset, limit)?;
    let (payload_size, payload_start) = read_ebml_size(bytes, size_offset, limit)?;
    Some((element_id, payload_size, payload_start))
}

/// Decodes a 0-, 4-, or 8-byte IEEE-754 big-endian EBML float.
fn read_ebml_float(payload: &[u8]) -> Option<f64> {
    let value = match payload.len() {
        0 => 0.0,
        4 => f64::from(f32::from_be_bytes([
            payload[0], payload[1], payload[2], payload[3],
        ])),
        8 => f64::from_be_bytes([
            payload[0], payload[1], payload[2], payload[3], payload[4], payload[5], payload[6],
            payload[7],
        ]),
        _ => return None,
    };
    (value.is_finite() && value >= 0.0).then_some(value)
}

/// Reads a 1-to-4-byte EBML VINT identifier preserving its marker bit.
fn read_ebml_id(bytes: &[u8], offset: usize, limit: usize) -> Option<(u32, usize)> {
    let &first = bytes.get(offset)?;
    if first == 0 {
        return None;
    }
    let width = usize::try_from(first.leading_zeros()).ok()? + 1;
    if width > 4 {
        return None;
    }
    let end = offset.checked_add(width)?;
    if end > limit {
        return None;
    }
    let mut id: u32 = 0;
    for &byte in &bytes[offset..end] {
        id = (id << 8) | u32::from(byte);
    }
    Some((id, end))
}

/// Reads a 1-to-8-byte EBML VINT payload size stripping its marker bit.
fn read_ebml_size(bytes: &[u8], offset: usize, limit: usize) -> Option<(EbmlSize, usize)> {
    let &first = bytes.get(offset)?;
    if first == 0 {
        return None;
    }
    let width = usize::try_from(first.leading_zeros()).ok()? + 1;
    if width > 8 {
        return None;
    }
    let end = offset.checked_add(width)?;
    if end > limit {
        return None;
    }
    let first_mask = if width == 8 {
        0_u8
    } else {
        (1_u8 << (8 - width)) - 1
    };
    let mut value = u64::from(first & first_mask);
    for &byte in &bytes[offset + 1..end] {
        value = (value << 8) | u64::from(byte);
    }
    let all_ones = (1_u64 << (width * 7)) - 1;
    let size = if value == all_ones {
        EbmlSize::Unknown
    } else {
        EbmlSize::Known(value)
    };
    Some((size, end))
}

/// Decodes an unsigned big-endian EBML integer (`0..=8` bytes).
fn read_ebml_uint(payload: &[u8]) -> Option<u64> {
    if payload.len() > 8 {
        return None;
    }
    let mut value: u64 = 0;
    for &byte in payload {
        value = (value << 8) | u64::from(byte);
    }
    Some(value)
}

/// Clamps an EBML element's end offset within `limit`.
fn resolve_element_end(payload_start: usize, payload_size: EbmlSize, limit: usize) -> usize {
    match payload_size {
        EbmlSize::Known(size) => usize::try_from(size)
            .ok()
            .and_then(|length| payload_start.checked_add(length))
            .map_or(limit, |end| end.min(limit)),
        EbmlSize::Unknown => limit,
    }
}
