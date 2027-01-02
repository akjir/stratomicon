// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure header inspection for `RealNetworks` `RealMedia` (`RMFF`, `.rm`) containers extracting
//! playback duration, bitrate, `RealVideo` (`RV10`..`RV40`) and `RealAudio` stream codecs,
//! natural dimensions, and frame rate without reading media data packets or user `CONT` tags.

use crate::media_probe::types::{
    compute_bitrate_kbps, sanitize_ascii_token, MediaProbeAudioTrack, MediaProbeKind,
    MediaProbeReport, MediaProbeVideoTrack, MAX_MEDIA_PROBE_BOXES,
};

/// Canonical 4-byte `RealAudio` header magic inside `MDPR` `type_specific_data` (`.ra\xFD`).
const REALAUDIO_HEADER_MAGIC: [u8; 4] = [0x2E, 0x72, 0x61, 0xFD];

/// Minimum chunk header length for versioned `RMFF` chunks (`FourCC` + `u32` size + `u16` version).
const REALMEDIA_CHUNK_HEADER_BYTES: usize = 10;

/// Canonical 4-byte `RealMedia` File Format (`RMFF`) signature (`.RMF`).
pub const REALMEDIA_MAGIC: [u8; 4] = *b".RMF";

/// Minimum valid byte length of the leading `.RMF` file header chunk.
const REALMEDIA_MIN_FILE_HEADER_BYTES: usize = 18;

/// Returns the declared byte offset of the `DATA` chunk when a leading `RMFF` header spans beyond
/// `sample`, enabling bounded follow-up reads up to `MAX_MEDIA_PROBE_EBML_BYTES`.
pub(crate) fn inspect_realmedia_header_size(sample: &[u8]) -> Option<u64> {
    if sample.len() < REALMEDIA_MIN_FILE_HEADER_BYTES || !sample.starts_with(&REALMEDIA_MAGIC) {
        return None;
    }
    let rmf_size = usize::try_from(u32::from_be_bytes([
        sample[4], sample[5], sample[6], sample[7],
    ]))
    .ok()?;
    if rmf_size < REALMEDIA_MIN_FILE_HEADER_BYTES {
        return None;
    }
    let mut offset = rmf_size;
    let mut chunks_scanned: usize = 0;

    while offset.saturating_add(REALMEDIA_CHUNK_HEADER_BYTES) <= sample.len()
        && chunks_scanned < MAX_MEDIA_PROBE_BOXES
    {
        chunks_scanned += 1;
        let chunk_id = &sample[offset..offset + 4];
        let chunk_size = usize::try_from(u32::from_be_bytes([
            sample[offset + 4],
            sample[offset + 5],
            sample[offset + 6],
            sample[offset + 7],
        ]))
        .ok()?;
        if chunk_size < REALMEDIA_CHUNK_HEADER_BYTES {
            return None;
        }
        if chunk_id == b"PROP" {
            let payload_start = offset + REALMEDIA_CHUNK_HEADER_BYTES;
            if payload_start + 40 <= sample.len() && chunk_size >= 50 {
                let data_offset = u32::from_be_bytes([
                    sample[payload_start + 36],
                    sample[payload_start + 37],
                    sample[payload_start + 38],
                    sample[payload_start + 39],
                ]);
                let data_offset_u64 = u64::from(data_offset);
                let min_header = u64::try_from(REALMEDIA_MIN_FILE_HEADER_BYTES).ok()?;
                if data_offset_u64 >= min_header {
                    return Some(data_offset_u64);
                }
            }
            // Streaming RMFF files may set `data_offset == 0`; continue scanning chunks past PROP.
        }
        if chunk_id == b"DATA" || chunk_id == b"INDX" {
            return None;
        }
        let next = offset.checked_add(chunk_size)?;
        if next <= offset {
            return None;
        }
        if next > sample.len() {
            return Some(u64::try_from(next.saturating_add(64 * 1024)).unwrap_or(u64::MAX));
        }
        offset = next;
    }
    None
}

/// Inspects leading `RealMedia` (`.rm`) bytes and returns `(duration_ms, width, height)` when
/// timing or natural video dimensions are declared by `PROP` / `MDPR` headers.
pub(crate) fn inspect_realmedia_header_summary(
    bytes: &[u8],
) -> Option<(Option<u64>, Option<u32>, Option<u32>)> {
    if !bytes.starts_with(&REALMEDIA_MAGIC) {
        return None;
    }
    let size_bytes = u64::try_from(bytes.len()).unwrap_or(u64::MAX);
    let mut report = MediaProbeReport::new(size_bytes, ".rm", "application/vnd.rn-realmedia");
    probe_realmedia_bytes(bytes, &mut report);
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

/// Inspects a leading `RealMedia` (`RMFF`, `.rm`) header buffer and populates `report` with
/// duration, bitrate, video/audio codecs, natural dimensions, and frame rate.
pub(crate) fn probe_realmedia_bytes(bytes: &[u8], report: &mut MediaProbeReport) {
    report.set_container("realmedia");
    report.detected_mime = Some("application/vnd.rn-realmedia".to_owned());

    if bytes.len() < REALMEDIA_MIN_FILE_HEADER_BYTES || !bytes.starts_with(&REALMEDIA_MAGIC) {
        report.media_kind = MediaProbeKind::Video;
        report.push_issue("truncated_header");
        return;
    }

    let rmf_size =
        usize::try_from(u32::from_be_bytes([bytes[4], bytes[5], bytes[6], bytes[7]])).unwrap_or(0);
    let rmf_version = u16::from_be_bytes([bytes[8], bytes[9]]);
    if rmf_size < REALMEDIA_MIN_FILE_HEADER_BYTES || rmf_version > 1 {
        report.media_kind = MediaProbeKind::Video;
        report.push_issue("corrupt_container_structure");
        return;
    }
    if rmf_size > bytes.len() {
        report.media_kind = MediaProbeKind::Video;
        report.push_issue("truncated_header");
        return;
    }

    let mut offset = rmf_size;
    let mut chunks_scanned: usize = 0;
    let mut prop_avg_bitrate_kbps: Option<u32> = None;
    let mut max_stream_duration_ms: Option<u64> = None;

    while offset.saturating_add(REALMEDIA_CHUNK_HEADER_BYTES) <= bytes.len()
        && chunks_scanned < MAX_MEDIA_PROBE_BOXES
    {
        chunks_scanned += 1;
        let chunk_id = &bytes[offset..offset + 4];
        let chunk_size = usize::try_from(u32::from_be_bytes([
            bytes[offset + 4],
            bytes[offset + 5],
            bytes[offset + 6],
            bytes[offset + 7],
        ]))
        .unwrap_or(0);
        let chunk_version = u16::from_be_bytes([bytes[offset + 8], bytes[offset + 9]]);

        if chunk_id == b"DATA" || chunk_id == b"INDX" {
            break;
        }
        if chunk_size < REALMEDIA_CHUNK_HEADER_BYTES {
            report.push_issue("corrupt_container_structure");
            break;
        }
        let Some(chunk_end) = offset.checked_add(chunk_size) else {
            report.push_issue("corrupt_container_structure");
            break;
        };
        if chunk_end > bytes.len() {
            report.push_issue("truncated_header");
            break;
        }

        let payload = &bytes[offset + REALMEDIA_CHUNK_HEADER_BYTES..chunk_end];
        if chunk_id == b"PROP" && chunk_version == 0 {
            parse_prop_chunk(payload, &mut prop_avg_bitrate_kbps, report);
        } else if chunk_id == b"MDPR" && chunk_version == 0 {
            parse_mdpr_chunk(payload, &mut max_stream_duration_ms, report);
        }
        // `CONT` (title/author/copyright/comment) is intentionally skipped for privacy safety.

        offset = chunk_end;
    }

    if report.duration_ms.is_none() {
        report.duration_ms = max_stream_duration_ms;
    }
    if let Some(duration_ms) = report.duration_ms {
        report.bitrate_kbps =
            compute_bitrate_kbps(report.size_bytes, duration_ms).or(prop_avg_bitrate_kbps);
    } else {
        report.bitrate_kbps = prop_avg_bitrate_kbps;
    }

    if !report.video_tracks.is_empty() {
        report.media_kind = MediaProbeKind::Video;
    } else if !report.audio_tracks.is_empty() {
        report.media_kind = MediaProbeKind::Audio;
    } else {
        report.media_kind = MediaProbeKind::Video;
        if !report.issues.iter().any(|issue| {
            matches!(
                issue.as_str(),
                "corrupt_container_structure" | "truncated_header"
            )
        }) {
            report.push_issue("no_media_tracks");
        }
    }
}

/// Maps a `RealAudio` `FourCC` code to a concise human-readable codec name and optional RFC 6381 hint.
fn map_realaudio_fourcc(fourcc: &str) -> (&'static str, Option<String>) {
    match fourcc {
        "cook" => ("RealAudio Cook", None),
        "sipr" => ("RealAudio Sipro", None),
        "atrc" => ("ATRAC3", None),
        "raac" => ("AAC", Some("mp4a.40.2".to_owned())),
        "racp" => ("HE-AAC", Some("mp4a.40.5".to_owned())),
        "dnet" => ("AC-3", Some("ac-3".to_owned())),
        "ralf" => ("RealAudio Lossless", None),
        "28_8" => ("RealAudio 28.8", None),
        "14_4" | "lpcJ" => ("RealAudio 14.4", None),
        _ => ("RealAudio", None),
    }
}

/// Maps a `RealVideo` `VIDO` sub-`FourCC` to a concise human-readable codec name.
fn map_realvideo_fourcc(fourcc: &str) -> &'static str {
    match fourcc {
        "RV10" => "RealVideo 1",
        "RV20" => "RealVideo 2 (G2)",
        "RV30" => "RealVideo 3",
        "RV40" => "RealVideo 4",
        _ => "RealVideo",
    }
}

/// Parses an `RMFF` `MDPR` (Media Properties) chunk for `RealVideo` or `RealAudio` stream headers.
fn parse_mdpr_chunk(
    payload: &[u8],
    max_stream_duration_ms: &mut Option<u64>,
    report: &mut MediaProbeReport,
) {
    // Fixed MDPR body before `stream_name_size`: 2 + 4*7 = 30 bytes, followed by u8 stream_name_size.
    if payload.len() < 32 {
        return;
    }
    let avg_bit_rate = u32::from_be_bytes([payload[6], payload[7], payload[8], payload[9]]);
    let avg_bitrate_kbps = (avg_bit_rate > 0)
        .then(|| avg_bit_rate.saturating_add(500) / 1_000)
        .filter(|&kbps| kbps > 0);
    let stream_duration_ms = u64::from(u32::from_be_bytes([
        payload[26],
        payload[27],
        payload[28],
        payload[29],
    ]));
    if stream_duration_ms > 0 {
        *max_stream_duration_ms = Some(
            max_stream_duration_ms.map_or(stream_duration_ms, |prev| prev.max(stream_duration_ms)),
        );
    }

    // Skip `stream_name` without decoding user text.
    let stream_name_len = usize::from(payload[30]);
    let Some(mime_len_pos) = 31_usize.checked_add(stream_name_len) else {
        return;
    };
    let Some(&mime_len_byte) = payload.get(mime_len_pos) else {
        return;
    };
    let mime_start = mime_len_pos + 1;
    let Some(mime_end) = mime_start.checked_add(usize::from(mime_len_byte)) else {
        return;
    };
    let Some(mime_bytes) = payload.get(mime_start..mime_end) else {
        return;
    };
    let mime_type = sanitize_ascii_token(mime_bytes, 64).to_ascii_lowercase();

    let Some(ts_len_slice) = payload.get(mime_end..mime_end + 4) else {
        return;
    };
    let ts_len = usize::try_from(u32::from_be_bytes([
        ts_len_slice[0],
        ts_len_slice[1],
        ts_len_slice[2],
        ts_len_slice[3],
    ]))
    .unwrap_or(0);
    let ts_start = mime_end + 4;
    let ts_end = ts_start.saturating_add(ts_len).min(payload.len());
    let type_specific = &payload[ts_start..ts_end];

    if mime_type == "video/x-pn-realvideo" {
        if let Some(track) = parse_realvideo_type_specific(type_specific) {
            report.push_video_track(track);
        }
    } else if mime_type == "audio/x-pn-realaudio" {
        let track = parse_realaudio_type_specific(type_specific, avg_bitrate_kbps);
        report.push_audio_track(track);
    }
}

/// Parses an `RMFF` `PROP` (File Properties) chunk for duration and nominal average bitrate.
fn parse_prop_chunk(
    payload: &[u8],
    prop_avg_bitrate_kbps: &mut Option<u32>,
    report: &mut MediaProbeReport,
) {
    if payload.len() < 40 {
        return;
    }
    let avg_bit_rate = u32::from_be_bytes([payload[4], payload[5], payload[6], payload[7]]);
    if avg_bit_rate > 0 {
        let kbps = avg_bit_rate.saturating_add(500) / 1_000;
        if kbps > 0 {
            *prop_avg_bitrate_kbps = Some(kbps);
        }
    }
    let duration_ms = u64::from(u32::from_be_bytes([
        payload[24],
        payload[25],
        payload[26],
        payload[27],
    ]));
    if duration_ms > 0 {
        report.duration_ms = Some(duration_ms);
    }
}

/// Parses `RealAudio` `.ra\xFD` v4 or v5 `type_specific_data` into a [`MediaProbeAudioTrack`].
fn parse_realaudio_type_specific(
    data: &[u8],
    fallback_bitrate_kbps: Option<u32>,
) -> MediaProbeAudioTrack {
    if data.len() < 6 || !data.starts_with(&REALAUDIO_HEADER_MAGIC) {
        return MediaProbeAudioTrack {
            bit_depth: None,
            bitrate_kbps: fallback_bitrate_kbps,
            channels: None,
            codec_id: "realaudio".to_owned(),
            codec_name: "RealAudio".to_owned(),
            codec_rfc6381: None,
            sample_rate_hz: None,
        };
    }

    let version = u16::from_be_bytes([data[4], data[5]]);
    let (sample_rate_hz, bit_depth, channels, raw_fourcc) = match version {
        4 if data.len() >= 58 => {
            let sr = u32::from(u16::from_be_bytes([data[48], data[49]]));
            let bits = u16::from_be_bytes([data[52], data[53]]);
            let ch = u16::from_be_bytes([data[54], data[55]]);
            let interleave_len = usize::from(data[56]);
            let codec_len_pos = 57_usize.saturating_add(interleave_len);
            let fourcc = data
                .get(codec_len_pos)
                .and_then(|&len| {
                    let start = codec_len_pos + 1;
                    let end = start.checked_add(usize::from(len))?;
                    data.get(start..end)
                })
                .map_or_else(String::new, |raw| sanitize_ascii_token(raw, 8));
            (
                (sr > 0).then_some(sr),
                (1..=64).contains(&bits).then_some(bits),
                (1..=32).contains(&ch).then_some(ch),
                fourcc,
            )
        }
        5 if data.len() >= 70 => {
            let sr = u32::from(u16::from_be_bytes([data[54], data[55]]));
            let bits = u16::from_be_bytes([data[58], data[59]]);
            let ch = u16::from_be_bytes([data[60], data[61]]);
            let fourcc = sanitize_ascii_token(&data[66..70], 8);
            (
                (sr > 0).then_some(sr),
                (1..=64).contains(&bits).then_some(bits),
                (1..=32).contains(&ch).then_some(ch),
                fourcc,
            )
        }
        _ => (None, None, None, String::new()),
    };

    let (codec_name, codec_rfc6381) = map_realaudio_fourcc(&raw_fourcc);
    let codec_id = if raw_fourcc.is_empty() {
        "realaudio".to_owned()
    } else {
        raw_fourcc
    };
    MediaProbeAudioTrack {
        bit_depth,
        bitrate_kbps: fallback_bitrate_kbps,
        channels,
        codec_id,
        codec_name: codec_name.to_owned(),
        codec_rfc6381,
        sample_rate_hz,
    }
}

/// Parses `RealVideo` `VIDO` `type_specific_data` into a [`MediaProbeVideoTrack`].
fn parse_realvideo_type_specific(data: &[u8]) -> Option<MediaProbeVideoTrack> {
    if data.len() < 16 || &data[4..8] != b"VIDO" {
        return None;
    }
    let vido_len = u32::from_be_bytes([data[0], data[1], data[2], data[3]]);
    if vido_len < 16 {
        return None;
    }
    let fourcc = sanitize_ascii_token(&data[8..12], 8);
    let width = u32::from(u16::from_be_bytes([data[12], data[13]]));
    let height = u32::from(u16::from_be_bytes([data[14], data[15]]));
    let fps_x100 = if data.len() >= 26 {
        let fps_int = u32::from(u16::from_be_bytes([data[22], data[23]]));
        let fps_frac = u32::from(u16::from_be_bytes([data[24], data[25]]));
        let scaled = fps_int
            .saturating_mul(100)
            .saturating_add((fps_frac.saturating_mul(100).saturating_add(32_768)) >> 16);
        (100..=24_000).contains(&scaled).then_some(scaled)
    } else {
        None
    };

    let codec_id = if fourcc.is_empty() {
        "realvideo".to_owned()
    } else {
        fourcc
    };
    Some(MediaProbeVideoTrack {
        codec_name: map_realvideo_fourcc(&codec_id).to_owned(),
        codec_id,
        codec_rfc6381: None,
        fps_x100,
        height: (1..=16_384).contains(&height).then_some(height),
        width: (1..=16_384).contains(&width).then_some(width),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::media_probe::{
        inspect_media_header_follow_up, probe_media_bytes, MediaProbeFollowUp,
    };

    fn build_rm_chunk(fourcc: [u8; 4], version: u16, payload: &[u8]) -> Vec<u8> {
        let size = u32::try_from(10 + payload.len()).expect("rm chunk size");
        let mut out = Vec::with_capacity(10 + payload.len());
        out.extend_from_slice(&fourcc);
        out.extend_from_slice(&size.to_be_bytes());
        out.extend_from_slice(&version.to_be_bytes());
        out.extend_from_slice(payload);
        out
    }

    fn build_prop_payload(avg_bps: u32, duration_ms: u32, data_offset: u32) -> Vec<u8> {
        let mut prop = vec![0_u8; 40];
        prop[4..8].copy_from_slice(&avg_bps.to_be_bytes());
        prop[24..28].copy_from_slice(&duration_ms.to_be_bytes());
        prop[36..40].copy_from_slice(&data_offset.to_be_bytes());
        prop
    }

    fn build_mdpr_payload(
        avg_bps: u32,
        duration_ms: u32,
        mime: &str,
        type_specific: &[u8],
    ) -> Vec<u8> {
        let mut body = vec![0_u8; 30];
        body[6..10].copy_from_slice(&avg_bps.to_be_bytes());
        body[26..30].copy_from_slice(&duration_ms.to_be_bytes());
        body.push(5); // stream_name_size
        body.extend_from_slice(b"Video");
        body.push(u8::try_from(mime.len()).expect("mime len"));
        body.extend_from_slice(mime.as_bytes());
        body.extend_from_slice(
            &u32::try_from(type_specific.len())
                .expect("ts len")
                .to_be_bytes(),
        );
        body.extend_from_slice(type_specific);
        body
    }

    fn build_vido_payload(fourcc: [u8; 4], width: u16, height: u16, fps_int: u16) -> Vec<u8> {
        let mut vido = vec![0_u8; 26];
        vido[0..4].copy_from_slice(&26_u32.to_be_bytes());
        vido[4..8].copy_from_slice(b"VIDO");
        vido[8..12].copy_from_slice(&fourcc);
        vido[12..14].copy_from_slice(&width.to_be_bytes());
        vido[14..16].copy_from_slice(&height.to_be_bytes());
        vido[22..24].copy_from_slice(&fps_int.to_be_bytes());
        vido
    }

    fn build_ra_v5_payload(fourcc: [u8; 4], sample_rate: u16, bits: u16, channels: u16) -> Vec<u8> {
        let mut ra = vec![0_u8; 70];
        ra[0..4].copy_from_slice(&REALAUDIO_HEADER_MAGIC);
        ra[4..6].copy_from_slice(&5_u16.to_be_bytes());
        ra[54..56].copy_from_slice(&sample_rate.to_be_bytes());
        ra[58..60].copy_from_slice(&bits.to_be_bytes());
        ra[60..62].copy_from_slice(&channels.to_be_bytes());
        ra[66..70].copy_from_slice(&fourcc);
        ra
    }

    #[test]
    fn probes_realmedia_rv40_and_cook_audio_skipping_cont_and_validating_bounds() {
        let rmf = build_rm_chunk(*b".RMF", 0, &[0, 0, 0, 0, 0, 0, 0, 5]);
        let prop = build_rm_chunk(*b"PROP", 0, &build_prop_payload(800_000, 45_000, 512));
        let cont = build_rm_chunk(*b"CONT", 0, b"\x00\x06Secret\x00\x00\x00\x00\x00\x00");
        let mdpr_v = build_rm_chunk(
            *b"MDPR",
            0,
            &build_mdpr_payload(
                640_000,
                45_000,
                "video/x-pn-realvideo",
                &build_vido_payload(*b"RV40", 640, 360, 24),
            ),
        );
        let mdpr_a = build_rm_chunk(
            *b"MDPR",
            0,
            &build_mdpr_payload(
                64_000,
                45_000,
                "audio/x-pn-realaudio",
                &build_ra_v5_payload(*b"cook", 44_100, 16, 2),
            ),
        );
        let data = build_rm_chunk(*b"DATA", 0, &[0_u8; 16]);

        let mut rm = Vec::new();
        rm.extend_from_slice(&rmf);
        rm.extend_from_slice(&prop);
        rm.extend_from_slice(&cont);
        rm.extend_from_slice(&mdpr_v);
        rm.extend_from_slice(&mdpr_a);
        rm.extend_from_slice(&data);

        let report = probe_media_bytes(&rm, 4_500_000, ".rm", "application/vnd.rn-realmedia");
        assert_eq!(report.container, "realmedia");
        assert_eq!(report.media_kind, MediaProbeKind::Video);
        assert_eq!(
            report.detected_mime.as_deref(),
            Some("application/vnd.rn-realmedia")
        );
        assert_eq!(report.duration_ms, Some(45_000));
        assert_eq!(report.bitrate_kbps, Some(800));
        assert!(!report.extension_mismatch);
        assert!(report.issues.is_empty(), "issues: {:?}", report.issues);
        assert_eq!(report.video_tracks.len(), 1);
        assert_eq!(report.video_tracks[0].codec_id, "RV40");
        assert_eq!(report.video_tracks[0].codec_name, "RealVideo 4");
        assert_eq!(report.video_tracks[0].width, Some(640));
        assert_eq!(report.video_tracks[0].height, Some(360));
        assert_eq!(report.video_tracks[0].fps_x100, Some(2400));
        assert_eq!(report.audio_tracks.len(), 1);
        assert_eq!(report.audio_tracks[0].codec_id, "cook");
        assert_eq!(report.audio_tracks[0].codec_name, "RealAudio Cook");
        assert_eq!(report.audio_tracks[0].sample_rate_hz, Some(44_100));
        assert_eq!(report.audio_tracks[0].channels, Some(2));
        assert_eq!(report.audio_tracks[0].bit_depth, Some(16));
        assert_eq!(report.audio_tracks[0].bitrate_kbps, Some(64));

        // Corrupt chunk size (< 10) terminates safely with corrupt_container_structure.
        let mut corrupt = rmf.clone();
        corrupt.extend_from_slice(b"PROP\x00\x00\x00\x04\x00\x00");
        let corrupt_report = probe_media_bytes(
            &corrupt,
            u64::try_from(corrupt.len()).expect("len"),
            ".rm",
            "application/vnd.rn-realmedia",
        );
        assert!(corrupt_report
            .issues
            .iter()
            .any(|issue| issue == "corrupt_container_structure"));

        // Large header (PROP data_offset > sample) requests bounded ReadRange follow-up.
        let mut large_prefix = rmf;
        large_prefix.extend_from_slice(&build_rm_chunk(
            *b"PROP",
            0,
            &build_prop_payload(800_000, 45_000, 128 * 1024),
        ));
        assert_eq!(
            inspect_media_header_follow_up(&large_prefix, 500_000),
            MediaProbeFollowUp::ReadRange {
                max_bytes: 128 * 1024,
                offset: 0,
            }
        );

        // PROP with data_offset == 0 followed by >64 KiB CONT still requests bounded follow-up.
        let mut zero_offset_prefix = build_rm_chunk(*b".RMF", 0, &[0, 0, 0, 0, 0, 0, 0, 4]);
        zero_offset_prefix.extend_from_slice(&build_rm_chunk(
            *b"PROP",
            0,
            &build_prop_payload(800_000, 45_000, 0),
        ));
        zero_offset_prefix.extend_from_slice(b"CONT");
        zero_offset_prefix.extend_from_slice(&(80 * 1024_u32).to_be_bytes());
        zero_offset_prefix.extend_from_slice(&0_u16.to_be_bytes());
        assert_eq!(
            inspect_media_header_follow_up(&zero_offset_prefix, 500_000),
            MediaProbeFollowUp::ReadRange {
                max_bytes: 18 + 50 + 80 * 1024 + 64 * 1024,
                offset: 0,
            }
        );
    }
}
