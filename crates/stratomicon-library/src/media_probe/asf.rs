// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure header inspection for `ASF` (`Advanced Systems Format`, `.wmv`) containers extracting
//! playback duration, bitrate, video/audio stream codecs, natural video dimensions, frame rate,
//! and DRM encryption flags without reading media data packets or user metadata tags.

use crate::media_probe::riff::parse_wav_fmt_chunk;
use crate::media_probe::types::{
    compute_bitrate_kbps, sanitize_ascii_token, MediaProbeKind, MediaProbeReport,
    MediaProbeVideoTrack, MAX_MEDIA_PROBE_BOXES, MAX_MEDIA_PROBE_VIDEO_TRACKS,
};

/// Canonical 16-byte `ASF_Header_Object` GUID (`75B22630-668E-11CF-A6D9-00AA0062CE6C`).
pub const ASF_HEADER_OBJECT_GUID: [u8; 16] = [
    0x30, 0x26, 0xB2, 0x75, 0x8E, 0x66, 0xCF, 0x11, 0xA6, 0xD9, 0x00, 0xAA, 0x00, 0x62, 0xCE, 0x6C,
];

/// `ASF_Audio_Media` stream type GUID (`F8699E40-5B4D-11CF-A8FD-00805F5C442B`).
const ASF_AUDIO_MEDIA_GUID: [u8; 16] = [
    0x40, 0x9E, 0x69, 0xF8, 0x4D, 0x5B, 0xCF, 0x11, 0xA8, 0xFD, 0x00, 0x80, 0x5F, 0x5C, 0x44, 0x2B,
];

/// `ASF_Content_Encryption_Object` GUID (`2211B3FB-BD23-11D2-B4B7-00A0C955FC6E`).
const ASF_CONTENT_ENCRYPTION_GUID: [u8; 16] = [
    0xFB, 0xB3, 0x11, 0x22, 0x23, 0xBD, 0xD2, 0x11, 0xB4, 0xB7, 0x00, 0xA0, 0xC9, 0x55, 0xFC, 0x6E,
];

/// `ASF_Extended_Content_Encryption_Object` GUID (`298AE614-2622-4C17-B935-DAE07EE9289C`).
const ASF_EXTENDED_CONTENT_ENCRYPTION_GUID: [u8; 16] = [
    0x14, 0xE6, 0x8A, 0x29, 0x22, 0x26, 0x17, 0x4C, 0xB9, 0x35, 0xDA, 0xE0, 0x7E, 0xE9, 0x28, 0x9C,
];

/// `ASF_Extended_Stream_Properties_Object` GUID (`14E6A5CB-C672-4332-8399-A96952065B5A`).
const ASF_EXTENDED_STREAM_PROPERTIES_GUID: [u8; 16] = [
    0xCB, 0xA5, 0xE6, 0x14, 0x72, 0xC6, 0x32, 0x43, 0x83, 0x99, 0xA9, 0x69, 0x52, 0x06, 0x5B, 0x5A,
];

/// `ASF_File_Properties_Object` GUID (`8CABDCA1-A947-11CF-8EE4-00C00C205365`).
const ASF_FILE_PROPERTIES_GUID: [u8; 16] = [
    0xA1, 0xDC, 0xAB, 0x8C, 0x47, 0xA9, 0xCF, 0x11, 0x8E, 0xE4, 0x00, 0xC0, 0x0C, 0x20, 0x53, 0x65,
];

/// `ASF_Header_Extension_Object` GUID (`5FBF03B5-A92E-11CF-8EE3-00C00C205365`).
const ASF_HEADER_EXTENSION_GUID: [u8; 16] = [
    0xB5, 0x03, 0xBF, 0x5F, 0x2E, 0xA9, 0xCF, 0x11, 0x8E, 0xE3, 0x00, 0xC0, 0x0C, 0x20, 0x53, 0x65,
];

/// Minimum byte length of an `ASF_Header_Object` (`16` GUID + `8` size + `4` count + `2` reserved).
const ASF_HEADER_MIN_BYTES: usize = 30;

/// Byte length of every ASF child object header (`16` GUID + `8` `u64` object size).
const ASF_OBJECT_HEADER_BYTES: usize = 24;

/// `ASF_Stream_Properties_Object` GUID (`B7DC0791-A9B7-11CF-8EE6-00C00C205365`).
const ASF_STREAM_PROPERTIES_GUID: [u8; 16] = [
    0x91, 0x07, 0xDC, 0xB7, 0xB7, 0xA9, 0xCF, 0x11, 0x8E, 0xE6, 0x00, 0xC0, 0x0C, 0x20, 0x53, 0x65,
];

/// `ASF_Video_Media` stream type GUID (`BC19EFC0-5B4D-11CF-A8FD-00805F5C442B`).
const ASF_VIDEO_MEDIA_GUID: [u8; 16] = [
    0xC0, 0xEF, 0x19, 0xBC, 0x4D, 0x5B, 0xCF, 0x11, 0xA8, 0xFD, 0x00, 0x80, 0x5F, 0x5C, 0x44, 0x2B,
];

/// Returns the declared byte size of the leading `ASF_Header_Object` when `sample` begins with
/// [`ASF_HEADER_OBJECT_GUID`] and declares a valid size (`>= 30` bytes).
pub(crate) fn inspect_asf_header_size(sample: &[u8]) -> Option<u64> {
    if sample.len() < ASF_OBJECT_HEADER_BYTES || !sample.starts_with(&ASF_HEADER_OBJECT_GUID) {
        return None;
    }
    let header_size = u64::from_le_bytes([
        sample[16], sample[17], sample[18], sample[19], sample[20], sample[21], sample[22],
        sample[23],
    ]);
    let min_header = u64::try_from(ASF_HEADER_MIN_BYTES).ok()?;
    (header_size >= min_header).then_some(header_size)
}

/// Inspects leading `ASF` / `WMV` header bytes and returns `(duration_ms, width, height)` when
/// any timing or video dimension metadata is present.
pub(crate) fn inspect_asf_header_summary(
    bytes: &[u8],
) -> Option<(Option<u64>, Option<u32>, Option<u32>)> {
    if !bytes.starts_with(&ASF_HEADER_OBJECT_GUID) {
        return None;
    }
    let size_bytes = u64::try_from(bytes.len()).unwrap_or(u64::MAX);
    let mut report = MediaProbeReport::new(size_bytes, ".wmv", "video/x-ms-wmv");
    probe_asf_bytes(bytes, &mut report);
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

/// Inspects a leading `ASF` (`Advanced Systems Format`) header buffer and populates `report`.
pub(crate) fn probe_asf_bytes(bytes: &[u8], report: &mut MediaProbeReport) {
    report.set_container("asf");

    if bytes.len() < ASF_HEADER_MIN_BYTES {
        report.media_kind = MediaProbeKind::Video;
        report.detected_mime = Some("video/x-ms-wmv".to_owned());
        report.push_issue("truncated_header");
        return;
    }

    let header_size_u64 = u64::from_le_bytes([
        bytes[16], bytes[17], bytes[18], bytes[19], bytes[20], bytes[21], bytes[22], bytes[23],
    ]);
    let child_count = u32::from_le_bytes([bytes[24], bytes[25], bytes[26], bytes[27]]);
    let min_header_u64 = u64::try_from(ASF_HEADER_MIN_BYTES).unwrap_or(30);
    if header_size_u64 < min_header_u64 {
        report.media_kind = MediaProbeKind::Video;
        report.detected_mime = Some("video/x-ms-wmv".to_owned());
        report.push_issue("corrupt_container_structure");
        return;
    }

    let buffer_len_u64 = u64::try_from(bytes.len()).unwrap_or(u64::MAX);
    if header_size_u64 > report.size_bytes {
        report.push_issue("truncated_header");
    }

    let scan_end = usize::try_from(header_size_u64)
        .ok()
        .map_or(bytes.len(), |declared| declared.min(bytes.len()));

    let mut objects_scanned: usize = 0;
    let mut child_index: u32 = 0;
    let mut offset: usize = ASF_HEADER_MIN_BYTES;
    let mut max_bitrate_bps: Option<u32> = None;
    let mut video_stream_indices: Vec<(u16, usize)> = Vec::new();
    let mut extended_fps_entries: Vec<(u16, u32)> = Vec::new();

    while child_index < child_count
        && offset.saturating_add(ASF_OBJECT_HEADER_BYTES) <= scan_end
        && objects_scanned < MAX_MEDIA_PROBE_BOXES
    {
        objects_scanned += 1;
        let guid = &bytes[offset..offset + 16];
        let object_size_u64 = u64::from_le_bytes([
            bytes[offset + 16],
            bytes[offset + 17],
            bytes[offset + 18],
            bytes[offset + 19],
            bytes[offset + 20],
            bytes[offset + 21],
            bytes[offset + 22],
            bytes[offset + 23],
        ]);
        let min_object_u64 = u64::try_from(ASF_OBJECT_HEADER_BYTES).unwrap_or(24);
        if object_size_u64 < min_object_u64 {
            report.push_issue("corrupt_container_structure");
            break;
        }
        let Some(object_end) = usize::try_from(object_size_u64)
            .ok()
            .and_then(|size| offset.checked_add(size))
        else {
            report.push_issue("truncated_header");
            break;
        };
        if object_end > scan_end {
            if buffer_len_u64 >= report.size_bytes {
                report.push_issue("truncated_header");
            }
            break;
        }

        let payload = &bytes[offset + ASF_OBJECT_HEADER_BYTES..object_end];
        if guid == ASF_FILE_PROPERTIES_GUID {
            parse_asf_file_properties(payload, &mut max_bitrate_bps, report);
        } else if guid == ASF_STREAM_PROPERTIES_GUID {
            parse_asf_stream_properties(payload, &mut video_stream_indices, report);
        } else if guid == ASF_HEADER_EXTENSION_GUID {
            parse_asf_header_extension(payload, &mut objects_scanned, &mut extended_fps_entries);
        } else if guid == ASF_CONTENT_ENCRYPTION_GUID
            || guid == ASF_EXTENDED_CONTENT_ENCRYPTION_GUID
        {
            report.push_issue("drm_encrypted_stream");
        }

        offset = object_end;
        child_index += 1;
    }

    if child_index < child_count && objects_scanned >= MAX_MEDIA_PROBE_BOXES {
        report.push_issue("box_limit_exceeded");
    }

    for &(stream_number, fps_x100) in &extended_fps_entries {
        if let Some(&(_, track_index)) = video_stream_indices
            .iter()
            .find(|&&(candidate_stream, _)| candidate_stream == stream_number)
        {
            if let Some(video_track) = report.video_tracks.get_mut(track_index) {
                if video_track.fps_x100.is_none() {
                    video_track.fps_x100 = Some(fps_x100);
                }
            }
        }
    }

    if !report.video_tracks.is_empty() || report.extension == ".wmv" {
        report.media_kind = MediaProbeKind::Video;
        report.detected_mime = Some("video/x-ms-wmv".to_owned());
    } else if !report.audio_tracks.is_empty() {
        report.media_kind = MediaProbeKind::Audio;
        report.detected_mime = Some("audio/x-ms-wma".to_owned());
    } else {
        report.media_kind = MediaProbeKind::Video;
        report.detected_mime = Some("video/x-ms-wmv".to_owned());
    }

    if report.video_tracks.is_empty() && report.audio_tracks.is_empty() {
        report.push_issue("no_media_tracks");
    }

    if let Some(duration_ms) = report.duration_ms {
        report.bitrate_kbps = compute_bitrate_kbps(report.size_bytes, duration_ms);
    }
    if report.bitrate_kbps.is_none() {
        if let Some(max_bps) = max_bitrate_bps {
            let kbps = (u64::from(max_bps) + 500) / 1_000;
            report.bitrate_kbps = u32::try_from(kbps).ok().filter(|&value| value > 0);
        }
    }
}

/// Maps an ASF video `BITMAPINFOHEADER` `FourCC` token to `(codec_name, optional_rfc6381)`
/// without allocating a temporary uppercase string.
fn map_asf_video_fourcc(fourcc: &str) -> (&'static str, Option<&'static str>) {
    let raw = fourcc.as_bytes();
    if raw.len() != 4 {
        return ("Unknown video", None);
    }
    let upper = [
        raw[0].to_ascii_uppercase(),
        raw[1].to_ascii_uppercase(),
        raw[2].to_ascii_uppercase(),
        raw[3].to_ascii_uppercase(),
    ];
    match &upper {
        b"WMV1" => ("WMV1", None),
        b"WMV2" => ("WMV2", None),
        b"WMV3" => ("WMV3 (VC-1 Simple/Main)", None),
        b"WVC1" => ("VC-1 Advanced", None),
        b"WMVA" => ("WMVA (VC-1)", None),
        b"WMVP" | b"WVP2" => ("WMV Image", None),
        b"MSS1" | b"MSS2" => ("Windows Media Video Screen", None),
        b"MP4S" | b"M4S2" | b"MP43" | b"MP42" | b"XVID" | b"DIVX" | b"DX50" => ("MPEG-4", None),
        b"H264" | b"X264" | b"AVC1" => ("H.264", Some("avc1")),
        b"HEVC" | b"H265" | b"HVC1" => ("HEVC", None),
        b"MJPG" | b"JPEG" => ("MJPEG", None),
        _ => ("Unknown video", None),
    }
}

/// Extracts `(stream_number, fps_x100)` from an `ASF_Extended_Stream_Properties_Object` payload.
fn parse_asf_extended_stream_fps(payload: &[u8]) -> Option<(u16, u32)> {
    if payload.len() < 60 {
        return None;
    }
    let stream_number = u16::from_le_bytes([payload[48], payload[49]]) & 0x007F;
    let avg_time_per_frame_100ns = u64::from_le_bytes([
        payload[52],
        payload[53],
        payload[54],
        payload[55],
        payload[56],
        payload[57],
        payload[58],
        payload[59],
    ]);
    if avg_time_per_frame_100ns == 0 {
        return None;
    }
    let denominator = u128::from(avg_time_per_frame_100ns);
    let scaled = 1_000_000_000_u128
        .checked_add(denominator / 2)
        .map(|numerator| numerator / denominator)?;
    let fps_x100 = u32::try_from(scaled)
        .ok()
        .filter(|&value| value > 0 && value <= 24_000)?;
    Some((stream_number, fps_x100))
}

/// Parses duration (subtracting preroll when non-broadcast) and maximum bitrate from an
/// `ASF_File_Properties_Object` payload.
fn parse_asf_file_properties(
    payload: &[u8],
    max_bitrate_bps: &mut Option<u32>,
    report: &mut MediaProbeReport,
) {
    if payload.len() < 80 {
        report.push_issue("truncated_header");
        return;
    }
    let play_duration_100ns = u64::from_le_bytes([
        payload[40],
        payload[41],
        payload[42],
        payload[43],
        payload[44],
        payload[45],
        payload[46],
        payload[47],
    ]);
    let preroll_ms = u64::from_le_bytes([
        payload[56],
        payload[57],
        payload[58],
        payload[59],
        payload[60],
        payload[61],
        payload[62],
        payload[63],
    ]);
    let flags = u32::from_le_bytes([payload[64], payload[65], payload[66], payload[67]]);
    let declared_max_bps = u32::from_le_bytes([payload[76], payload[77], payload[78], payload[79]]);
    if declared_max_bps > 0 && max_bitrate_bps.is_none() {
        *max_bitrate_bps = Some(declared_max_bps);
    }

    let is_broadcast = (flags & 0x01) != 0;
    if !is_broadcast && play_duration_100ns > 0 && report.duration_ms.is_none() {
        let total_ms = play_duration_100ns.saturating_add(5_000) / 10_000;
        let effective_ms = total_ms.saturating_sub(preroll_ms);
        if effective_ms > 0 {
            report.duration_ms = Some(effective_ms);
        }
    }
}

/// Scans nested objects inside an `ASF_Header_Extension_Object` payload for per-stream average
/// frame intervals (`ASF_Extended_Stream_Properties_Object`).
fn parse_asf_header_extension(
    payload: &[u8],
    objects_scanned: &mut usize,
    extended_fps_entries: &mut Vec<(u16, u32)>,
) {
    if payload.len() < 22 {
        return;
    }
    let data_len = usize::try_from(u32::from_le_bytes([
        payload[18],
        payload[19],
        payload[20],
        payload[21],
    ]))
    .unwrap_or(0);
    let data_end = 22_usize.saturating_add(data_len).min(payload.len());
    let mut offset: usize = 22;

    while offset.saturating_add(ASF_OBJECT_HEADER_BYTES) <= data_end
        && *objects_scanned < MAX_MEDIA_PROBE_BOXES
    {
        *objects_scanned += 1;
        let guid = &payload[offset..offset + 16];
        let object_size_u64 = u64::from_le_bytes([
            payload[offset + 16],
            payload[offset + 17],
            payload[offset + 18],
            payload[offset + 19],
            payload[offset + 20],
            payload[offset + 21],
            payload[offset + 22],
            payload[offset + 23],
        ]);
        let min_object_u64 = u64::try_from(ASF_OBJECT_HEADER_BYTES).unwrap_or(24);
        if object_size_u64 < min_object_u64 {
            break;
        }
        let Some(object_end) = usize::try_from(object_size_u64)
            .ok()
            .and_then(|size| offset.checked_add(size))
        else {
            break;
        };
        if object_end > data_end {
            break;
        }
        if guid == ASF_EXTENDED_STREAM_PROPERTIES_GUID
            && extended_fps_entries.len() < MAX_MEDIA_PROBE_VIDEO_TRACKS
        {
            if let Some(entry) = parse_asf_extended_stream_fps(
                &payload[offset + ASF_OBJECT_HEADER_BYTES..object_end],
            ) {
                extended_fps_entries.push(entry);
            }
        }
        offset = object_end;
    }
}

/// Parses one `ASF_Stream_Properties_Object` payload into a video or audio track and records
/// stream-level DRM encryption when bit 15 of `Flags` is set.
fn parse_asf_stream_properties(
    payload: &[u8],
    video_stream_indices: &mut Vec<(u16, usize)>,
    report: &mut MediaProbeReport,
) {
    if payload.len() < 54 {
        report.push_issue("truncated_header");
        return;
    }
    let stream_type_guid = &payload[0..16];
    let type_specific_len = usize::try_from(u32::from_le_bytes([
        payload[40],
        payload[41],
        payload[42],
        payload[43],
    ]))
    .unwrap_or(0);
    let flags = u16::from_le_bytes([payload[48], payload[49]]);
    let stream_number = flags & 0x007F;
    if (flags & 0x8000) != 0 {
        report.push_issue("drm_encrypted_stream");
    }

    let type_specific_end = 54_usize
        .saturating_add(type_specific_len)
        .min(payload.len());
    let type_specific = &payload[54..type_specific_end];

    if stream_type_guid == ASF_VIDEO_MEDIA_GUID {
        let track_index = report.video_tracks.len();
        report.push_video_track(parse_asf_video_type_specific(type_specific));
        if report.video_tracks.len() > track_index
            && video_stream_indices.len() < MAX_MEDIA_PROBE_VIDEO_TRACKS
        {
            video_stream_indices.push((stream_number, track_index));
        }
    } else if stream_type_guid == ASF_AUDIO_MEDIA_GUID {
        if let Some((audio_track, _, _)) = parse_wav_fmt_chunk(type_specific) {
            report.push_audio_track(audio_track);
        }
    }
}

/// Parses `ASF_Video_Media` Type-Specific Data (`EncodedImageWidth`/`Height` + `BITMAPINFOHEADER`).
fn parse_asf_video_type_specific(type_specific: &[u8]) -> MediaProbeVideoTrack {
    let encoded_width = type_specific
        .get(0..4)
        .map(|slice| u32::from_le_bytes([slice[0], slice[1], slice[2], slice[3]]))
        .filter(|&value| value > 0);
    let encoded_height = type_specific
        .get(4..8)
        .map(|slice| u32::from_le_bytes([slice[0], slice[1], slice[2], slice[3]]))
        .filter(|&value| value > 0);

    let (width, height, fourcc) = if type_specific.len() >= 31 {
        let raw_bitmap_width = i32::from_le_bytes([
            type_specific[15],
            type_specific[16],
            type_specific[17],
            type_specific[18],
        ]);
        let bitmap_width = u32::try_from(raw_bitmap_width)
            .ok()
            .filter(|&value| value > 0);
        let bitmap_height = i32::from_le_bytes([
            type_specific[19],
            type_specific[20],
            type_specific[21],
            type_specific[22],
        ])
        .unsigned_abs();
        let compression = sanitize_ascii_token(&type_specific[27..31], 8);
        (
            bitmap_width.or(encoded_width),
            (bitmap_height > 0)
                .then_some(bitmap_height)
                .or(encoded_height),
            compression,
        )
    } else {
        (encoded_width, encoded_height, String::new())
    };

    let codec_id = if fourcc.is_empty() {
        "unknown".to_owned()
    } else {
        fourcc
    };
    let (codec_name, codec_rfc6381) = map_asf_video_fourcc(&codec_id);
    MediaProbeVideoTrack {
        codec_id,
        codec_name: codec_name.to_owned(),
        codec_rfc6381: codec_rfc6381.map(str::to_owned),
        fps_x100: None,
        height,
        width,
    }
}

#[cfg(test)]
mod tests {
    use crate::media_probe::probe_media_bytes;

    use super::*;

    #[test]
    fn rejects_negative_bitmap_width_and_handles_truncated_and_box_limit_asf_headers() {
        // 1. Truncated ASF header (< 30 bytes) flags truncated_header cleanly.
        let truncated = &ASF_HEADER_OBJECT_GUID[..16];
        let truncated_report = probe_media_bytes(truncated, 16, ".wmv", "video/x-ms-wmv");
        assert_eq!(truncated_report.container, "asf");
        assert!(truncated_report
            .issues
            .iter()
            .any(|issue| issue == "truncated_header"));

        // 2. Negative BITMAPINFOHEADER biWidth falls back to positive EncodedImageWidth.
        let mut type_specific = vec![0_u8; 51];
        type_specific[0..4].copy_from_slice(&640_u32.to_le_bytes());
        type_specific[4..8].copy_from_slice(&360_u32.to_le_bytes());
        type_specific[15..19].copy_from_slice(&(-1_i32).to_le_bytes());
        type_specific[19..23].copy_from_slice(&(-360_i32).to_le_bytes());
        type_specific[27..31].copy_from_slice(b"wmv3");
        let track = parse_asf_video_type_specific(&type_specific);
        assert_eq!(track.width, Some(640));
        assert_eq!(track.height, Some(360));
        assert_eq!(track.codec_name, "WMV3 (VC-1 Simple/Main)");

        // 3. Exceeding MAX_MEDIA_PROBE_BOXES stops scanning and reports box_limit_exceeded.
        let child_count = u32::try_from(MAX_MEDIA_PROBE_BOXES + 2).expect("child count");
        let total_size =
            u64::try_from(ASF_HEADER_MIN_BYTES + (MAX_MEDIA_PROBE_BOXES + 2) * 24).expect("size");
        let mut huge = Vec::with_capacity(usize::try_from(total_size).expect("cap"));
        huge.extend_from_slice(&ASF_HEADER_OBJECT_GUID);
        huge.extend_from_slice(&total_size.to_le_bytes());
        huge.extend_from_slice(&child_count.to_le_bytes());
        huge.push(0x01);
        huge.push(0x02);
        for _ in 0..(MAX_MEDIA_PROBE_BOXES + 2) {
            huge.extend_from_slice(&[0x74; 16]);
            huge.extend_from_slice(&24_u64.to_le_bytes());
        }
        let limited = probe_media_bytes(&huge, total_size, ".wmv", "video/x-ms-wmv");
        assert!(limited
            .issues
            .iter()
            .any(|issue| issue == "box_limit_exceeded"));
    }
}
