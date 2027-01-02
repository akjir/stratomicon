// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure header inspection for `MPEG` video containers (`MPEG-1`/`MPEG-2` Program Stream,
//! Elementary Video Stream, and `MPEG-2` Transport Stream) extracting video/audio codecs,
//! natural dimensions, frame rate, and nominal mux bitrate without decoding frames.

use crate::media_probe::mpeg_adts::parse_mpeg_audio_frame_header;
use crate::media_probe::types::{
    MediaProbeAudioTrack, MediaProbeKind, MediaProbeReport, MediaProbeVideoTrack,
    MAX_MEDIA_PROBE_BOXES,
};

/// Standard ISO/IEC 11172-2 / 13818-2 video frame rates scaled by `100` indexed by `frame_rate_code`.
const MPEG_FRAME_RATES_X100: [u32; 9] = [0, 2_398, 2_400, 2_500, 2_997, 3_000, 5_000, 5_994, 6_000];

/// Maximum total bytes scanned across unbounded (`pes_len == 0`) video PES payloads, guaranteeing
/// strictly linear `O(N)` worst-case CPU cost even on crafted zero-length PES floods.
const MAX_MPEG_UNBOUNDED_PES_SCAN_BYTES: usize = 16 * 1024;

/// Maximum number of `188`-byte `MPEG-TS` packets scanned during header inspection.
const MAX_MPEG_TS_PACKETS: usize = 256;

/// Canonical 4-byte `MPEG-1`/`MPEG-2` Program Stream pack start code (`0x000001BA`).
pub const MPEG_PS_PACK_START_CODE: [u8; 4] = [0x00, 0x00, 0x01, 0xBA];

/// Byte length of one standard `MPEG-2` Transport Stream packet.
const MPEG_TS_PACKET_LEN: usize = 188;

/// Leading sync byte of every `MPEG-2` Transport Stream packet (`0x47`).
const MPEG_TS_SYNC_BYTE: u8 = 0x47;

/// Canonical 4-byte `MPEG-1`/`MPEG-2` Video Sequence Header start code (`0x000001B3`).
pub const MPEG_VIDEO_SEQ_START_CODE: [u8; 4] = [0x00, 0x00, 0x01, 0xB3];

/// Parsed `MPEG-1`/`MPEG-2` Video Sequence Header metadata.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct MpegVideoSequenceInfo {
    fps_x100: Option<u32>,
    height: u32,
    is_mpeg2: bool,
    width: u32,
}

/// Returns true when leading bytes begin with a structurally valid `MPEG-1`/`MPEG-2` Program
/// Stream, Elementary Video Stream, or `188`-byte `MPEG-2` Transport Stream.
#[must_use]
pub fn looks_like_mpeg_video(bytes: &[u8]) -> bool {
    looks_like_mpeg_ps(bytes)
        || looks_like_mpeg_elementary_video(bytes)
        || looks_like_mpeg_ts(bytes)
}

/// Inspects leading `MPEG` video bytes and returns `(duration_ms, width, height)` when natural
/// frame dimensions are declared in a leading video sequence header.
pub(crate) fn inspect_mpeg_header_summary(
    bytes: &[u8],
) -> Option<(Option<u64>, Option<u32>, Option<u32>)> {
    if !looks_like_mpeg_video(bytes) {
        return None;
    }
    let size_bytes = u64::try_from(bytes.len()).unwrap_or(u64::MAX);
    let mut report = MediaProbeReport::new(size_bytes, ".mpg", "video/mpeg");
    probe_mpeg_bytes(bytes, &mut report);
    let first_video = report.video_tracks.first()?;
    if first_video.width.is_none() && first_video.height.is_none() {
        return None;
    }
    Some((report.duration_ms, first_video.width, first_video.height))
}

/// Inspects a leading `MPEG` Program Stream, Elementary Video Stream, or Transport Stream buffer
/// and populates `report` with video/audio codec metadata.
pub(crate) fn probe_mpeg_bytes(bytes: &[u8], report: &mut MediaProbeReport) {
    report.set_container("mpeg");
    report.detected_mime = Some("video/mpeg".to_owned());
    report.media_kind = MediaProbeKind::Video;

    if looks_like_mpeg_ps(bytes) {
        probe_mpeg_ps_bytes(bytes, report);
    } else if looks_like_mpeg_elementary_video(bytes) {
        probe_mpeg_es_bytes(bytes, report);
    } else if looks_like_mpeg_ts(bytes) {
        probe_mpeg_ts_bytes(bytes, report);
    } else {
        report.push_issue("truncated_header");
        return;
    }

    if report.video_tracks.is_empty() && report.audio_tracks.is_empty() {
        report.push_issue("no_media_tracks");
    }
}

/// Finds the next `0x00 0x00 0x01` start code prefix at or after `start` inside `bytes`, using a
/// fast 3-byte skip whenever `bytes[cursor + 2] > 1`.
fn find_start_code(bytes: &[u8], start: usize) -> Option<usize> {
    if bytes.len() < 4 || start + 4 > bytes.len() {
        return None;
    }
    let limit = bytes.len() - 3;
    let mut cursor = start;
    while cursor < limit {
        let third = bytes[cursor + 2];
        if third > 1 {
            cursor += 3;
            continue;
        }
        if third == 0x01 && bytes[cursor] == 0x00 && bytes[cursor + 1] == 0x00 {
            return Some(cursor);
        }
        cursor += 1;
    }
    None
}

/// Returns true when leading bytes begin with a valid `MPEG-1`/`MPEG-2` Video Sequence Header.
fn looks_like_mpeg_elementary_video(bytes: &[u8]) -> bool {
    parse_mpeg_video_sequence_header(bytes).is_some()
}

/// Returns true when leading bytes begin with a valid `MPEG-1` or `MPEG-2` Program Stream pack header.
fn looks_like_mpeg_ps(bytes: &[u8]) -> bool {
    if bytes.len() < 12 || !bytes.starts_with(&MPEG_PS_PACK_START_CODE) {
        return false;
    }
    let marker = bytes[4];
    (marker & 0xF0) == 0x20 || (marker & 0xC0) == 0x40
}

/// Returns true when leading bytes contain three consecutive aligned `188`-byte `MPEG-TS` sync markers.
fn looks_like_mpeg_ts(bytes: &[u8]) -> bool {
    if bytes.len() < MPEG_TS_PACKET_LEN * 2 + 4 {
        return false;
    }
    for packet_index in 0..3 {
        let base = packet_index * MPEG_TS_PACKET_LEN;
        if bytes[base] != MPEG_TS_SYNC_BYTE {
            return false;
        }
        // Adaptation field control bits (`00`) are reserved and invalid in conformant TS packets.
        if (bytes[base + 3] & 0x30) == 0 {
            return false;
        }
    }
    true
}

/// Parses an `MPEG-1`/`MPEG-2` pack header starting at `offset` and returns
/// `(next_offset, is_mpeg2, optional_mux_rate_kbps)`.
fn parse_mpeg_pack_header(bytes: &[u8], offset: usize) -> Option<(usize, bool, Option<u32>)> {
    let slice = bytes.get(offset..)?;
    if slice.len() < 12 || !slice.starts_with(&MPEG_PS_PACK_START_CODE) {
        return None;
    }
    let marker = slice[4];
    if (marker & 0xC0) == 0x40 {
        if slice.len() < 14 {
            return None;
        }
        let mux_rate = (u32::from(slice[10]) << 14)
            | (u32::from(slice[11]) << 6)
            | (u32::from(slice[12]) >> 2);
        let stuffing_len = usize::from(slice[13] & 0x07);
        let next = offset.checked_add(14)?.checked_add(stuffing_len)?;
        let mux_kbps = (mux_rate > 0)
            .then(|| (u64::from(mux_rate) * 2) / 5)
            .and_then(|value| u32::try_from(value).ok())
            .filter(|&value| value > 0);
        return Some((next.min(bytes.len()), true, mux_kbps));
    }
    if (marker & 0xF0) == 0x20 {
        let mux_rate = (u32::from(slice[9] & 0x7F) << 15)
            | (u32::from(slice[10]) << 7)
            | (u32::from(slice[11]) >> 1);
        let next = offset.checked_add(12)?;
        let mux_kbps = (mux_rate > 0)
            .then(|| (u64::from(mux_rate) * 2) / 5)
            .and_then(|value| u32::try_from(value).ok())
            .filter(|&value| value > 0);
        return Some((next.min(bytes.len()), false, mux_kbps));
    }
    None
}

/// Parses a `MPEG-1`/`MPEG-2` Video Sequence Header (`0x000001B3`) at the start of `slice`,
/// optionally extending dimensions and marking `MPEG-2` if a `0x000001B5` Sequence Extension follows.
fn parse_mpeg_video_sequence_header(slice: &[u8]) -> Option<MpegVideoSequenceInfo> {
    if slice.len() < 12 || !slice.starts_with(&MPEG_VIDEO_SEQ_START_CODE) {
        return None;
    }
    let base_width = (u32::from(slice[4]) << 4) | (u32::from(slice[5]) >> 4);
    let base_height = (u32::from(slice[5] & 0x0F) << 8) | u32::from(slice[6]);
    let aspect_code = (slice[7] >> 4) & 0x0F;
    let frame_rate_code = usize::from(slice[7] & 0x0F);
    if base_width == 0
        || base_height == 0
        || aspect_code == 0
        || aspect_code == 0x0F
        || frame_rate_code == 0
        || frame_rate_code >= MPEG_FRAME_RATES_X100.len()
    {
        return None;
    }

    let mut width = base_width;
    let mut height = base_height;
    let mut is_mpeg2 = false;

    // Look for a nearby Sequence Extension (`00 00 01 B5` with extension_start_code_identifier == 1).
    let ext_scan_end = slice.len().min(256);
    if let Some(ext_pos) = find_start_code(&slice[..ext_scan_end], 12) {
        if slice.get(ext_pos + 3) == Some(&0xB5) && ext_pos + 7 <= slice.len() {
            let ext_id = (slice[ext_pos + 4] >> 4) & 0x0F;
            if ext_id == 1 {
                is_mpeg2 = true;
                let width_ext = (u32::from(slice[ext_pos + 5] & 0x01) << 1)
                    | (u32::from(slice[ext_pos + 6]) >> 7);
                let height_ext = u32::from((slice[ext_pos + 6] >> 5) & 0x03);
                width |= width_ext << 12;
                height |= height_ext << 12;
            }
        }
    }

    let fps_x100 = MPEG_FRAME_RATES_X100
        .get(frame_rate_code)
        .copied()
        .filter(|&fps| fps > 0);
    Some(MpegVideoSequenceInfo {
        fps_x100,
        height,
        is_mpeg2,
        width,
    })
}

/// Skips an `MPEG-1` or `MPEG-2` PES packet header (starting after the 2-byte `PES_packet_length`)
/// and returns the elementary payload slice.
fn parse_pes_payload(pes_body: &[u8]) -> Option<&[u8]> {
    let first = *pes_body.first()?;
    if (first & 0xC0) == 0x80 {
        // MPEG-2 PES header: 2 flags bytes + 1 header_data_length byte + optional fields.
        if pes_body.len() < 3 {
            return None;
        }
        let header_data_len = usize::from(pes_body[2]);
        let payload_start = 3_usize.checked_add(header_data_len)?;
        return pes_body.get(payload_start..);
    }

    // MPEG-1 PES header: up to 16 `0xFF` stuffing bytes, optional STD buffer (`01`), then PTS/DTS.
    let mut cursor: usize = 0;
    while cursor < pes_body.len() && cursor < 16 && pes_body[cursor] == 0xFF {
        cursor += 1;
    }
    let byte = *pes_body.get(cursor)?;
    if (byte & 0xC0) == 0x40 {
        cursor = cursor.checked_add(2)?;
    }
    let timing_byte = *pes_body.get(cursor)?;
    let timing_skip = if (timing_byte & 0xF0) == 0x20 {
        5
    } else if (timing_byte & 0xF0) == 0x30 {
        10
    } else if timing_byte == 0x0F {
        1
    } else {
        return None;
    };
    let payload_start = cursor.checked_add(timing_skip)?;
    pes_body.get(payload_start..)
}

/// Extracts audio track details from an `MPEG` audio PES payload (`0xC0..=0xDF`).
fn parse_pes_mpeg_audio(payload: &[u8]) -> Option<MediaProbeAudioTrack> {
    let scan_limit = payload.len().min(512);
    let mut cursor: usize = 0;
    while cursor + 4 <= scan_limit {
        if let Some(header) = parse_mpeg_audio_frame_header(&payload[cursor..]) {
            let (codec_id, codec_name, codec_rfc6381) = match header.layer {
                1 => ("mp1", "MP1", None),
                2 => ("mp2", "MP2", None),
                _ => ("mp3", "MP3", Some("mp3".to_owned())),
            };
            return Some(MediaProbeAudioTrack {
                bit_depth: None,
                bitrate_kbps: Some(header.bitrate_kbps),
                channels: Some(header.channels),
                codec_id: codec_id.to_owned(),
                codec_name: codec_name.to_owned(),
                codec_rfc6381,
                sample_rate_hz: Some(header.sample_rate_hz),
            });
        }
        cursor += 1;
    }
    None
}

/// Extracts DVD-style Private Stream 1 (`0xBD`) audio metadata (`AC-3`, `DTS`, `LPCM`).
fn parse_pes_private_audio(payload: &[u8]) -> Option<MediaProbeAudioTrack> {
    let sub_stream_id = *payload.first()?;
    match sub_stream_id {
        0x80..=0x87 => {
            // DVD AC-3 sub-header is 4 bytes followed by AC-3 sync `0x0B 0x77`.
            let ac3 = payload.get(4..)?;
            if ac3.len() >= 2 && ac3[0] == 0x0B && ac3[1] == 0x77 {
                return Some(MediaProbeAudioTrack {
                    bit_depth: None,
                    bitrate_kbps: None,
                    channels: None,
                    codec_id: "ac-3".to_owned(),
                    codec_name: "AC-3".to_owned(),
                    codec_rfc6381: Some("ac-3".to_owned()),
                    sample_rate_hz: None,
                });
            }
            None
        }
        0x88..=0x8F => Some(MediaProbeAudioTrack {
            bit_depth: None,
            bitrate_kbps: None,
            channels: None,
            codec_id: "dtsc".to_owned(),
            codec_name: "DTS".to_owned(),
            codec_rfc6381: Some("dtsc".to_owned()),
            sample_rate_hz: None,
        }),
        0xA0..=0xA7 => {
            if payload.len() < 7 {
                return None;
            }
            let flags = payload[5];
            let bit_depth = match (flags >> 6) & 0x03 {
                0 => Some(16),
                1 => Some(20),
                2 => Some(24),
                _ => None,
            };
            let sample_rate_hz = match (flags >> 4) & 0x03 {
                0 => Some(48_000),
                1 => Some(96_000),
                _ => None,
            };
            let channels = Some(u16::from((flags & 0x07).saturating_add(1)));
            Some(MediaProbeAudioTrack {
                bit_depth,
                bitrate_kbps: None,
                channels,
                codec_id: "lpcm".to_owned(),
                codec_name: "PCM".to_owned(),
                codec_rfc6381: None,
                sample_rate_hz,
            })
        }
        _ => None,
    }
}

/// Probes a raw `MPEG-1`/`MPEG-2` Elementary Video Stream (`0x000001B3`).
fn probe_mpeg_es_bytes(bytes: &[u8], report: &mut MediaProbeReport) {
    let Some(seq) = parse_mpeg_video_sequence_header(bytes) else {
        report.push_issue("truncated_header");
        return;
    };
    report.container_brand = Some(if seq.is_mpeg2 { "mpeg2-es" } else { "mpeg1-es" }.to_owned());
    push_mpeg_video_track(seq, report);
}

/// Probes an `MPEG-1`/`MPEG-2` Program Stream (`0x000001BA`) for video and audio streams.
fn probe_mpeg_ps_bytes(bytes: &[u8], report: &mut MediaProbeReport) {
    let mut offset: usize = 0;
    let mut packets_scanned: usize = 0;
    let mut unbounded_pes_budget: usize = MAX_MPEG_UNBOUNDED_PES_SCAN_BYTES;
    let mut is_mpeg2_pack = false;
    let mut mux_bitrate_kbps: Option<u32> = None;
    let mut found_video = false;
    let mut found_audio = false;

    while offset + 4 <= bytes.len() && packets_scanned < MAX_MEDIA_PROBE_BOXES {
        let Some(pos) = find_start_code(bytes, offset) else {
            break;
        };
        packets_scanned += 1;
        let stream_id = bytes[pos + 3];

        if stream_id == 0xBA {
            if let Some((next, mpeg2, mux_kbps)) = parse_mpeg_pack_header(bytes, pos) {
                is_mpeg2_pack |= mpeg2;
                if mux_bitrate_kbps.is_none() {
                    mux_bitrate_kbps = mux_kbps;
                }
                if next <= pos {
                    break;
                }
                offset = next;
                continue;
            }
            if pos == 0 {
                report.push_issue("corrupt_container_structure");
                break;
            }
            offset = pos + 4;
            continue;
        }

        if stream_id == 0xB9 {
            // MPEG Program End Code.
            break;
        }

        if matches!(stream_id, 0xBB | 0xBC | 0xBE | 0xBF) {
            let Some(len_slice) = bytes.get(pos + 4..pos + 6) else {
                break;
            };
            let length = usize::from(u16::from_be_bytes([len_slice[0], len_slice[1]]));
            let next = pos.saturating_add(6).saturating_add(length);
            if next <= pos || next > bytes.len() {
                break;
            }
            offset = next;
            continue;
        }

        if (0xC0..=0xEF).contains(&stream_id) || stream_id == 0xBD {
            let Some(len_slice) = bytes.get(pos + 4..pos + 6) else {
                break;
            };
            let pes_len = usize::from(u16::from_be_bytes([len_slice[0], len_slice[1]]));
            let body_start = pos + 6;
            let body_end = if pes_len == 0 {
                let allowed = unbounded_pes_budget.min(bytes.len().saturating_sub(body_start));
                unbounded_pes_budget = unbounded_pes_budget.saturating_sub(allowed);
                body_start.saturating_add(allowed)
            } else {
                body_start.saturating_add(pes_len).min(bytes.len())
            };
            if let Some(pes_body) = bytes.get(body_start..body_end) {
                if let Some(payload) = parse_pes_payload(pes_body) {
                    if (0xE0..=0xEF).contains(&stream_id) && !found_video {
                        if let Some(seq) = scan_mpeg_video_sequence(payload) {
                            push_mpeg_video_track(seq, report);
                            found_video = true;
                        }
                    } else if (0xC0..=0xDF).contains(&stream_id) && !found_audio {
                        if let Some(audio) = parse_pes_mpeg_audio(payload) {
                            report.push_audio_track(audio);
                            found_audio = true;
                        }
                    } else if stream_id == 0xBD && !found_audio {
                        if let Some(audio) = parse_pes_private_audio(payload) {
                            report.push_audio_track(audio);
                            found_audio = true;
                        }
                    }
                }
            }
            if found_video && found_audio {
                break;
            }
            let next = if pes_len == 0 {
                if body_end > body_start {
                    body_end
                } else {
                    break;
                }
            } else {
                body_start.saturating_add(pes_len)
            };
            if next <= pos || next >= bytes.len() {
                break;
            }
            offset = next;
            continue;
        }

        offset = pos + 4;
    }

    report.container_brand = Some(
        if is_mpeg2_pack {
            "mpeg2-ps"
        } else {
            "mpeg1-ps"
        }
        .to_owned(),
    );
    if report.bitrate_kbps.is_none() {
        report.bitrate_kbps = mux_bitrate_kbps;
    }
}

/// Probes an `MPEG-2` Transport Stream (`188`-byte packets with `0x47` sync) via PAT/PMT and
/// leading video PES inspection.
fn probe_mpeg_ts_bytes(bytes: &[u8], report: &mut MediaProbeReport) {
    report.container_brand = Some("mpeg-ts".to_owned());

    let packet_count = (bytes.len() / MPEG_TS_PACKET_LEN).min(MAX_MPEG_TS_PACKETS);
    let mut pmt_pid: Option<u16> = None;
    let mut video_pid: Option<u16> = None;
    let mut parsed_pmt = false;
    let mut parsed_seq = false;

    for packet_index in 0..packet_count {
        let packet =
            &bytes[packet_index * MPEG_TS_PACKET_LEN..(packet_index + 1) * MPEG_TS_PACKET_LEN];
        if packet[0] != MPEG_TS_SYNC_BYTE {
            break;
        }
        let pusi = (packet[1] & 0x40) != 0;
        let pid = (u16::from(packet[1] & 0x1F) << 8) | u16::from(packet[2]);
        let adaptation_ctrl = (packet[3] >> 4) & 0x03;
        if (adaptation_ctrl & 0x01) == 0 {
            continue;
        }
        let mut payload_start: usize = 4;
        if (adaptation_ctrl & 0x02) != 0 {
            let adaptation_len = usize::from(packet[4]);
            payload_start = 5_usize.saturating_add(adaptation_len);
            if payload_start >= MPEG_TS_PACKET_LEN {
                continue;
            }
        }
        let payload = &packet[payload_start..];

        if pid == 0x0000 && pusi && pmt_pid.is_none() {
            pmt_pid = parse_ts_pat_pmt_pid(payload);
        } else if Some(pid) == pmt_pid && pusi && !parsed_pmt {
            video_pid = parse_ts_pmt_tracks(payload, report);
            parsed_pmt = true;
        } else if !parsed_seq && (Some(pid) == video_pid || (video_pid.is_none() && pusi)) {
            if let Some(seq) = scan_ts_video_sequence(payload) {
                if let Some(first_video) = report.video_tracks.first_mut() {
                    if first_video.width.is_none() {
                        first_video.width = Some(seq.width);
                    }
                    if first_video.height.is_none() {
                        first_video.height = Some(seq.height);
                    }
                    if first_video.fps_x100.is_none() {
                        first_video.fps_x100 = seq.fps_x100;
                    }
                } else {
                    push_mpeg_video_track(seq, report);
                }
                parsed_seq = true;
            }
        }

        if parsed_pmt && (parsed_seq || video_pid.is_none()) {
            break;
        }
    }
}

/// Extracts the first non-zero `program_map_pid` from an `MPEG-TS` PAT section payload.
fn parse_ts_pat_pmt_pid(payload: &[u8]) -> Option<u16> {
    let pointer = usize::from(*payload.first()?);
    let section = payload.get(1_usize.checked_add(pointer)?..)?;
    if section.len() < 12 || section[0] != 0x00 {
        return None;
    }
    let section_len = usize::from(((u16::from(section[1] & 0x0F)) << 8) | u16::from(section[2]));
    let section_end = 3_usize.checked_add(section_len)?.min(section.len());
    let table_end = section_end.saturating_sub(4);
    let mut cursor: usize = 8;
    while cursor + 4 <= table_end {
        let program_number = u16::from_be_bytes([section[cursor], section[cursor + 1]]);
        let pid = ((u16::from(section[cursor + 2] & 0x1F)) << 8) | u16::from(section[cursor + 3]);
        if program_number != 0 && pid != 0 {
            return Some(pid);
        }
        cursor += 4;
    }
    None
}

/// Parses an `MPEG-TS` PMT section and records elementary video/audio tracks, returning the first
/// elementary video PID when present.
fn parse_ts_pmt_tracks(payload: &[u8], report: &mut MediaProbeReport) -> Option<u16> {
    let pointer = usize::from(*payload.first()?);
    let section = payload.get(1_usize.checked_add(pointer)?..)?;
    if section.len() < 16 || section[0] != 0x02 {
        return None;
    }
    let section_len = usize::from(((u16::from(section[1] & 0x0F)) << 8) | u16::from(section[2]));
    let section_end = 3_usize.checked_add(section_len)?.min(section.len());
    let table_end = section_end.saturating_sub(4);
    let program_info_len =
        usize::from(((u16::from(section[10] & 0x0F)) << 8) | u16::from(section[11]));
    let mut cursor = 12_usize.checked_add(program_info_len)?;
    let mut first_video_pid: Option<u16> = None;

    while cursor + 5 <= table_end {
        let stream_type = section[cursor];
        let elementary_pid =
            ((u16::from(section[cursor + 1] & 0x1F)) << 8) | u16::from(section[cursor + 2]);
        let es_info_len = usize::from(
            ((u16::from(section[cursor + 3] & 0x0F)) << 8) | u16::from(section[cursor + 4]),
        );
        match stream_type {
            0x01 => {
                if first_video_pid.is_none() {
                    first_video_pid = Some(elementary_pid);
                }
                report.push_video_track(MediaProbeVideoTrack {
                    codec_id: "mpeg1".to_owned(),
                    codec_name: "MPEG-1".to_owned(),
                    codec_rfc6381: None,
                    fps_x100: None,
                    height: None,
                    width: None,
                });
            }
            0x02 => {
                if first_video_pid.is_none() {
                    first_video_pid = Some(elementary_pid);
                }
                report.push_video_track(MediaProbeVideoTrack {
                    codec_id: "mpeg2".to_owned(),
                    codec_name: "MPEG-2".to_owned(),
                    codec_rfc6381: None,
                    fps_x100: None,
                    height: None,
                    width: None,
                });
            }
            0x10 => {
                if first_video_pid.is_none() {
                    first_video_pid = Some(elementary_pid);
                }
                report.push_video_track(MediaProbeVideoTrack {
                    codec_id: "mp4v".to_owned(),
                    codec_name: "MPEG-4".to_owned(),
                    codec_rfc6381: Some("mp4v".to_owned()),
                    fps_x100: None,
                    height: None,
                    width: None,
                });
            }
            0x1B => {
                if first_video_pid.is_none() {
                    first_video_pid = Some(elementary_pid);
                }
                report.push_video_track(MediaProbeVideoTrack {
                    codec_id: "avc1".to_owned(),
                    codec_name: "H.264".to_owned(),
                    codec_rfc6381: Some("avc1".to_owned()),
                    fps_x100: None,
                    height: None,
                    width: None,
                });
            }
            0x24 => {
                if first_video_pid.is_none() {
                    first_video_pid = Some(elementary_pid);
                }
                report.push_video_track(MediaProbeVideoTrack {
                    codec_id: "hvc1".to_owned(),
                    codec_name: "HEVC".to_owned(),
                    codec_rfc6381: Some("hvc1".to_owned()),
                    fps_x100: None,
                    height: None,
                    width: None,
                });
            }
            0x03 | 0x04 => {
                report.push_audio_track(MediaProbeAudioTrack {
                    bit_depth: None,
                    bitrate_kbps: None,
                    channels: None,
                    codec_id: "mp2".to_owned(),
                    codec_name: "MPEG Audio".to_owned(),
                    codec_rfc6381: None,
                    sample_rate_hz: None,
                });
            }
            0x0F => {
                report.push_audio_track(MediaProbeAudioTrack {
                    bit_depth: None,
                    bitrate_kbps: None,
                    channels: None,
                    codec_id: "mp4a.40.2".to_owned(),
                    codec_name: "AAC".to_owned(),
                    codec_rfc6381: Some("mp4a.40.2".to_owned()),
                    sample_rate_hz: None,
                });
            }
            0x81 => {
                report.push_audio_track(MediaProbeAudioTrack {
                    bit_depth: None,
                    bitrate_kbps: None,
                    channels: None,
                    codec_id: "ac-3".to_owned(),
                    codec_name: "AC-3".to_owned(),
                    codec_rfc6381: Some("ac-3".to_owned()),
                    sample_rate_hz: None,
                });
            }
            _ => {}
        }
        let Some(next) = cursor
            .checked_add(5)
            .and_then(|base| base.checked_add(es_info_len))
        else {
            break;
        };
        if next <= cursor {
            break;
        }
        cursor = next;
    }

    first_video_pid
}

/// Appends one parsed `MPEG-1`/`MPEG-2` video sequence track onto `report`.
fn push_mpeg_video_track(seq: MpegVideoSequenceInfo, report: &mut MediaProbeReport) {
    let (codec_id, codec_name) = if seq.is_mpeg2 {
        ("mpeg2", "MPEG-2")
    } else {
        ("mpeg1", "MPEG-1")
    };
    report.push_video_track(MediaProbeVideoTrack {
        codec_id: codec_id.to_owned(),
        codec_name: codec_name.to_owned(),
        codec_rfc6381: None,
        fps_x100: seq.fps_x100,
        height: Some(seq.height),
        width: Some(seq.width),
    });
}

/// Scans an elementary video slice for the first valid `0x000001B3` sequence header.
fn scan_mpeg_video_sequence(payload: &[u8]) -> Option<MpegVideoSequenceInfo> {
    let mut cursor: usize = 0;
    let mut attempts: usize = 0;
    while cursor + 12 <= payload.len() && attempts < 64 {
        let pos = find_start_code(payload, cursor)?;
        attempts += 1;
        if payload[pos + 3] == 0xB3 {
            if let Some(seq) = parse_mpeg_video_sequence_header(&payload[pos..]) {
                return Some(seq);
            }
        }
        cursor = pos + 4;
    }
    None
}

/// Scans an `MPEG-TS` packet payload (stripping optional PES header) for an MPEG video sequence header.
fn scan_ts_video_sequence(payload: &[u8]) -> Option<MpegVideoSequenceInfo> {
    if payload.len() >= 9
        && payload[0] == 0x00
        && payload[1] == 0x00
        && payload[2] == 0x01
        && (0xE0..=0xEF).contains(&payload[3])
    {
        if let Some(es_payload) = parse_pes_payload(&payload[6..]) {
            return scan_mpeg_video_sequence(es_payload);
        }
    }
    scan_mpeg_video_sequence(payload)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::media_probe::probe_media_bytes;

    fn build_mpeg_video_seq(width: u16, height: u16, fps_code: u8, mpeg2: bool) -> Vec<u8> {
        let mut out = vec![0x00, 0x00, 0x01, 0xB3];
        out.push(u8::try_from((width >> 4) & 0xFF).expect("width high byte"));
        out.push(
            u8::try_from(((width & 0x0F) << 4) | ((height >> 8) & 0x0F)).expect("dims mid byte"),
        );
        out.push(u8::try_from(height & 0xFF).expect("height low byte"));
        out.push(0x20 | (fps_code & 0x0F)); // aspect 4:3 (2) + fps_code
        out.extend_from_slice(&[0x00, 0x00, 0x00, 0x00]);
        if mpeg2 {
            // Sequence Extension: start code 00 00 01 B5, ext_id = 1, width_ext = 0, height_ext = 0.
            out.extend_from_slice(&[0x00, 0x00, 0x01, 0xB5, 0x14, 0x82, 0x00, 0x01, 0x00, 0x00]);
        }
        out
    }

    #[test]
    fn probes_mpeg2_program_stream_with_video_and_mp2_audio() {
        let mut mpeg = Vec::new();
        // MPEG-2 pack header (14 bytes, mux_rate = 10_000 -> 4000 kbps, 0 stuffing).
        mpeg.extend_from_slice(&[
            0x00, 0x00, 0x01, 0xBA, 0x44, 0x00, 0x04, 0x00, 0x04, 0x01, 0x00, 0x9C, 0x43, 0xF8,
        ]);
        // Video PES (0xE0) carrying 720x576 25 fps MPEG-2 Sequence Header + Extension.
        let seq = build_mpeg_video_seq(720, 576, 3, true);
        let mut video_pes_body = vec![0x80, 0x00, 0x00];
        video_pes_body.extend_from_slice(&seq);
        mpeg.extend_from_slice(&[0x00, 0x00, 0x01, 0xE0]);
        mpeg.extend_from_slice(
            &u16::try_from(video_pes_body.len())
                .expect("video pes len")
                .to_be_bytes(),
        );
        mpeg.extend_from_slice(&video_pes_body);

        // Audio PES (0xC0) carrying MPEG-1 Layer II 192 kbps 48 kHz stereo frame header.
        let mut audio_pes_body = vec![0x80, 0x00, 0x00, 0xFF, 0xFD, 0xA4, 0x00, 0x00, 0x00];
        let audio_len = u16::try_from(audio_pes_body.len()).expect("audio pes len");
        mpeg.extend_from_slice(&[0x00, 0x00, 0x01, 0xC0]);
        mpeg.extend_from_slice(&audio_len.to_be_bytes());
        mpeg.append(&mut audio_pes_body);

        let report = probe_media_bytes(&mpeg, 2_000_000, ".mpg", "video/mpeg");
        assert_eq!(report.container, "mpeg");
        assert_eq!(report.container_brand.as_deref(), Some("mpeg2-ps"));
        assert_eq!(report.media_kind, MediaProbeKind::Video);
        assert_eq!(report.detected_mime.as_deref(), Some("video/mpeg"));
        assert!(!report.extension_mismatch);
        assert_eq!(report.video_tracks.len(), 1);
        assert_eq!(report.video_tracks[0].codec_id, "mpeg2");
        assert_eq!(report.video_tracks[0].codec_name, "MPEG-2");
        assert_eq!(report.video_tracks[0].width, Some(720));
        assert_eq!(report.video_tracks[0].height, Some(576));
        assert_eq!(report.video_tracks[0].fps_x100, Some(2500));
        assert_eq!(report.audio_tracks.len(), 1);
        assert_eq!(report.audio_tracks[0].codec_id, "mp2");
        assert_eq!(report.audio_tracks[0].codec_name, "MP2");
        assert_eq!(report.audio_tracks[0].sample_rate_hz, Some(48_000));
        assert_eq!(report.audio_tracks[0].channels, Some(2));
        assert_eq!(report.audio_tracks[0].bitrate_kbps, Some(192));
    }

    #[test]
    fn probes_mpeg1_elementary_stream_and_mpeg_ts_and_rejects_non_mpeg() {
        let mpeg1_es = build_mpeg_video_seq(352, 240, 4, false);
        let es_report = probe_media_bytes(
            &mpeg1_es,
            u64::try_from(mpeg1_es.len()).expect("len"),
            ".mpeg",
            "video/mpeg",
        );
        assert_eq!(es_report.container, "mpeg");
        assert_eq!(es_report.container_brand.as_deref(), Some("mpeg1-es"));
        assert_eq!(es_report.video_tracks[0].codec_name, "MPEG-1");
        assert_eq!(es_report.video_tracks[0].width, Some(352));
        assert_eq!(es_report.video_tracks[0].height, Some(240));
        assert_eq!(es_report.video_tracks[0].fps_x100, Some(2997));

        // 3 aligned 188-byte TS packets: PAT (PID 0 -> PMT 0x0100), PMT (H.264 0x0101 + AAC 0x0102), dummy.
        let mut ts = vec![0xFF_u8; MPEG_TS_PACKET_LEN * 3];
        // Packet 0: PAT
        ts[0..4].copy_from_slice(&[0x47, 0x40, 0x00, 0x10]);
        ts[4] = 0x00; // pointer_field
        ts[5..17].copy_from_slice(&[
            0x00, 0xB0, 0x0D, 0x00, 0x01, 0xC1, 0x00, 0x00, 0x00, 0x01, 0xE1, 0x00,
        ]);
        // Packet 1: PMT (PID 0x0100)
        let p1 = MPEG_TS_PACKET_LEN;
        ts[p1..p1 + 4].copy_from_slice(&[0x47, 0x41, 0x00, 0x10]);
        ts[p1 + 4] = 0x00; // pointer_field
        ts[p1 + 5..p1 + 27].copy_from_slice(&[
            0x02, 0xB0, 0x17, 0x00, 0x01, 0xC1, 0x00, 0x00, 0xE1, 0x01, 0xF0, 0x00, 0x1B, 0xE1,
            0x01, 0xF0, 0x00, 0x0F, 0xE1, 0x02, 0xF0, 0x00,
        ]);
        // Packet 2: filler packet with sync + payload-only flag.
        let p2 = MPEG_TS_PACKET_LEN * 2;
        ts[p2..p2 + 4].copy_from_slice(&[0x47, 0x01, 0x01, 0x10]);

        let ts_report = probe_media_bytes(
            &ts,
            u64::try_from(ts.len()).expect("ts len"),
            ".mpg",
            "video/mpeg",
        );
        assert_eq!(ts_report.container, "mpeg");
        assert_eq!(ts_report.container_brand.as_deref(), Some("mpeg-ts"));
        assert_eq!(ts_report.video_tracks.len(), 1);
        assert_eq!(ts_report.video_tracks[0].codec_name, "H.264");
        assert_eq!(ts_report.audio_tracks.len(), 1);
        assert_eq!(ts_report.audio_tracks[0].codec_name, "AAC");

        assert!(!looks_like_mpeg_video(b"<html>not mpeg</html>"));
        assert!(!looks_like_mpeg_video(
            b"\x00\x00\x01\xBA\x00\x00\x00\x00\x00\x00\x00\x00"
        ));
    }

    #[test]
    fn hostile_repeated_unbounded_pes_packets_terminate_in_linear_time() {
        let mut crafted = vec![
            0x00, 0x00, 0x01, 0xBA, 0x44, 0x00, 0x04, 0x00, 0x04, 0x01, 0x00, 0x9C, 0x43, 0xF8,
        ];
        // Flood with 64 KiB of zero-length video PES packets (`pes_len == 0`) with no sequence header.
        while crafted.len() < 64 * 1024 {
            crafted.extend_from_slice(&[0x00, 0x00, 0x01, 0xE0, 0x00, 0x00, 0x80, 0x00, 0x00]);
        }
        let report = probe_media_bytes(
            &crafted,
            u64::try_from(crafted.len()).expect("len"),
            ".mpg",
            "video/mpeg",
        );
        assert_eq!(report.container, "mpeg");
        assert_eq!(report.video_tracks, Vec::new());
        assert!(report.issues.iter().any(|issue| issue == "no_media_tracks"));
    }
}
