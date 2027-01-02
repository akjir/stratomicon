// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure `ISO BMFF` / `QuickTime` sample-entry codec decoders (`avcC`, `hvcC`, `vpcC`, `av1C`,
//! `esds`, `dOps`, `dfLa`, `alac`) and bounded slice box-header framing.

use crate::media_probe::flac::parse_flac_streaminfo;
use crate::media_probe::ogg::parse_vorbis_ident_header;
use crate::media_probe::types::{
    sanitize_ascii_token, MediaProbeAudioTrack, MediaProbeVideoTrack, MAX_MEDIA_PROBE_BOXES,
};

/// ISO 14496-3 channel configuration counts (`0..=7`).
const AAC_CHANNEL_COUNTS: [u16; 8] = [0, 1, 2, 3, 4, 5, 6, 8];

/// ISO 14496-3 `AudioSpecificConfig` sampling frequencies (`0..=12`).
const AAC_SAMPLE_RATES: [u32; 13] = [
    96_000, 88_200, 64_000, 48_000, 44_100, 32_000, 24_000, 22_050, 16_000, 12_000, 11_025, 8_000,
    7_350,
];

/// Maximum nested container recursion depth inside sample-entry child boxes (`wave -> esds`).
const MAX_AUDIO_CHILD_NESTING_DEPTH: u8 = 4;

/// Maximum descriptor iterations scanned inside a single `esds` box.
const MAX_ESDS_DESCRIPTORS: usize = 64;

/// Maximum Xiph lacing header bytes scanned inside an MP4 `esds` Vorbis `DecoderSpecificInfo`.
const MAX_VORBIS_XIPH_LACING_BYTES: usize = 64;

/// Parsed ISO BMFF box header framing returned by [`parse_isobmff_box_header_streaming`].
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct IsoBmffBoxStep {
    /// Four-character ISO BMFF box type identifier (for example `*b"moov"` or `*b"mdat"`).
    pub box_type: [u8; 4],
    /// Byte length of the box header (`8` for 32-bit/EOF boxes, `16` for 64-bit `largesize`).
    pub header_len: usize,
    /// Byte length of the box payload immediately following the header.
    pub payload_len: u64,
}

/// Mutable accumulator filled while scanning `AudioSampleEntry` child boxes.
#[derive(Default)]
struct AudioChildrenAccumulator {
    bit_depth: Option<u16>,
    channels: Option<u16>,
    esds_info: Option<EsdsAudioInfo>,
    sample_rate_hz: Option<u32>,
}

/// Parsed `esds` (Elementary Stream Descriptor) audio codec profile details.
#[derive(Clone, Debug, Default)]
struct EsdsAudioInfo {
    audio_object_type: Option<u8>,
    avg_bitrate_kbps: Option<u32>,
    channels: Option<u16>,
    object_type_indication: Option<u8>,
    sample_rate_hz: Option<u32>,
}

/// Decodes an ISO BMFF / `QuickTime` `AudioSampleEntry` (`mp4a`, `Opus`, `fLaC`, `ac-3`, `alac`, etc.).
pub(crate) fn decode_audio_sample_entry(
    fourcc: [u8; 4],
    payload: &[u8],
    boxes_scanned: &mut usize,
) -> MediaProbeAudioTrack {
    let raw_fourcc = sanitize_ascii_token(&fourcc, 4);
    let version = if payload.len() >= 10 {
        u16::from_be_bytes([payload[8], payload[9]])
    } else {
        0
    };
    let (channels, bit_depth, sample_rate_hz, child_start_offset) = if version == 2
        && payload.len() >= 64
    {
        let qt_rate = f64::from_be_bytes([
            payload[40],
            payload[41],
            payload[42],
            payload[43],
            payload[44],
            payload[45],
            payload[46],
            payload[47],
        ]);
        let parsed_rate = positive_f64_to_u32(qt_rate);
        let qt_channels = u32::from_be_bytes([payload[48], payload[49], payload[50], payload[51]]);
        let qt_bits = u32::from_be_bytes([payload[56], payload[57], payload[58], payload[59]]);
        (
            u16::try_from(qt_channels).ok().filter(|&count| count > 0),
            u16::try_from(qt_bits).ok().filter(|&bits| bits > 0),
            parsed_rate,
            64_usize,
        )
    } else if payload.len() >= 28 {
        let channel_count = u16::from_be_bytes([payload[16], payload[17]]);
        let sample_size = u16::from_be_bytes([payload[18], payload[19]]);
        let rate_fixed = u16::from_be_bytes([payload[24], payload[25]]);
        let next_offset = if version == 1 && payload.len() >= 44 {
            44
        } else {
            28
        };
        (
            (channel_count > 0).then_some(channel_count),
            (sample_size > 0).then_some(sample_size),
            (rate_fixed > 0).then_some(u32::from(rate_fixed)),
            next_offset,
        )
    } else {
        (None, None, None, payload.len())
    };

    let mut accumulator = AudioChildrenAccumulator {
        bit_depth,
        channels,
        esds_info: None,
        sample_rate_hz,
    };

    if child_start_offset < payload.len() {
        scan_audio_sample_children(
            payload,
            child_start_offset,
            payload.len(),
            0,
            boxes_scanned,
            &mut accumulator,
        );
    }

    let mut bitrate_kbps: Option<u32> = None;
    if let Some(ref esds) = accumulator.esds_info {
        if esds.channels.is_some() {
            accumulator.channels = esds.channels;
        }
        if esds.sample_rate_hz.is_some() {
            accumulator.sample_rate_hz = esds.sample_rate_hz;
        }
        bitrate_kbps = esds.avg_bitrate_kbps;
    }

    let (codec_id, codec_name, codec_rfc6381) =
        resolve_isobmff_audio_codec(&raw_fourcc, accumulator.esds_info.as_ref());

    // Compressed codecs (AAC, MP3, Opus, AC-3) often report nominal 16 in AudioSampleEntry.
    let effective_bit_depth = match raw_fourcc.as_str() {
        "fLaC" | "alac" | "lpcm" | "sowt" | "twos" | "in24" | "in32" | "fl32" | "fl64" => {
            accumulator.bit_depth
        }
        _ => None,
    };

    MediaProbeAudioTrack {
        bit_depth: effective_bit_depth,
        bitrate_kbps,
        channels: accumulator.channels,
        codec_id,
        codec_name,
        codec_rfc6381,
        sample_rate_hz: accumulator.sample_rate_hz,
    }
}

/// Decodes an ISO BMFF `VisualSampleEntry` (`avc1`, `hvc1`, `vp09`, `av01`, etc.) and codec boxes.
pub(crate) fn decode_video_sample_entry(
    fourcc: [u8; 4],
    payload: &[u8],
    tkhd_dims: Option<(u32, u32)>,
    fps_x100: Option<u32>,
    boxes_scanned: &mut usize,
) -> MediaProbeVideoTrack {
    let raw_fourcc = sanitize_ascii_token(&fourcc, 4);
    let entry_dims = if payload.len() >= 28 {
        let width = u32::from(u16::from_be_bytes([payload[24], payload[25]]));
        let height = u32::from(u16::from_be_bytes([payload[26], payload[27]]));
        (width > 0 && height > 0).then_some((width, height))
    } else {
        None
    };
    let (width, height) = match entry_dims.or(tkhd_dims) {
        Some((frame_width, frame_height)) => (Some(frame_width), Some(frame_height)),
        None => (None, None),
    };

    let codec_rfc6381 = find_video_sample_rfc6381(&raw_fourcc, payload, boxes_scanned);

    let (codec_name, default_rfc) = match raw_fourcc.as_str() {
        "avc1" | "avc3" => ("H.264", Some(raw_fourcc.clone())),
        "hvc1" | "hev1" => ("HEVC", Some(raw_fourcc.clone())),
        "dvh1" | "dvhe" => ("Dolby Vision HEVC", Some(raw_fourcc.clone())),
        "vp08" => ("VP8", Some("vp8".to_owned())),
        "vp09" => ("VP9", Some("vp09".to_owned())),
        "av01" => ("AV1", Some("av01".to_owned())),
        "mp4v" => ("MPEG-4", Some("mp4v".to_owned())),
        "s263" | "h263" => ("H.263", Some(raw_fourcc.clone())),
        "mjpa" | "mjpb" | "jpeg" => ("MJPEG", None),
        "apch" | "apcn" | "apcs" | "apco" | "ap4h" | "ap4x" => ("Apple ProRes", None),
        "svq1" | "svq3" => ("Sorenson Video", None),
        "cvid" => ("Cinepak", None),
        "rle" => ("Apple Animation", None),
        "dvc" | "dvcp" | "dvhp" | "dvpp" => ("DV", None),
        _ => ("Unknown video", None),
    };
    let resolved_rfc = codec_rfc6381.or(default_rfc);
    let codec_id = resolved_rfc.clone().unwrap_or_else(|| {
        if raw_fourcc.is_empty() {
            "unknown".to_owned()
        } else {
            raw_fourcc
        }
    });

    MediaProbeVideoTrack {
        codec_id,
        codec_name: codec_name.to_owned(),
        codec_rfc6381: resolved_rfc,
        fps_x100,
        height,
        width,
    }
}

/// Parses one ISO BMFF box header inside `bytes[offset..limit]`, returning
/// `(box_type, payload_start, box_end)` or `None` when truncated or malformed.
#[must_use]
pub(crate) fn parse_isobmff_box_header(
    bytes: &[u8],
    offset: usize,
    limit: usize,
) -> Option<([u8; 4], usize, usize)> {
    let header_end = offset.checked_add(8)?;
    if header_end > limit {
        return None;
    }
    let header = bytes.get(offset..header_end)?;
    let raw_size = u32::from_be_bytes([header[0], header[1], header[2], header[3]]);
    let box_type = [header[4], header[5], header[6], header[7]];
    let (header_len, box_end) = match raw_size {
        0 => (8_usize, limit),
        1 => {
            let ext_end = offset.checked_add(16)?;
            if ext_end > limit {
                return None;
            }
            let ext = bytes.get(offset + 8..ext_end)?;
            let large_size = u64::from_be_bytes([
                ext[0], ext[1], ext[2], ext[3], ext[4], ext[5], ext[6], ext[7],
            ]);
            if large_size < 16 {
                return None;
            }
            let extended_len = usize::try_from(large_size).ok()?;
            let end = offset.checked_add(extended_len)?;
            (16_usize, end)
        }
        size if size >= 8 => {
            let len = usize::try_from(size).ok()?;
            let end = offset.checked_add(len)?;
            (8_usize, end)
        }
        _ => return None,
    };
    if box_end > limit || box_end <= offset {
        return None;
    }
    let payload_start = offset.checked_add(header_len)?;
    if payload_start > box_end {
        return None;
    }
    Some((box_type, payload_start, box_end))
}

/// Parses one ISO BMFF box header from a leading 8- or 16-byte buffer for streaming file seekers.
///
/// Handles 32-bit box sizes (`>= 8`), 64-bit `largesize` headers (`size == 1`), and EOF-to-end
/// boxes (`size == 0`, computing `remaining_file_bytes - header_len`). Returns `None` when
/// truncated, malformed, or extending past `remaining_file_bytes`.
#[must_use]
pub fn parse_isobmff_box_header_streaming(
    bytes: &[u8],
    remaining_file_bytes: u64,
) -> Option<IsoBmffBoxStep> {
    if bytes.len() < 8 || remaining_file_bytes < 8 {
        return None;
    }
    let raw_size = u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]);
    let box_type = [bytes[4], bytes[5], bytes[6], bytes[7]];
    match raw_size {
        0 => Some(IsoBmffBoxStep {
            box_type,
            header_len: 8,
            payload_len: remaining_file_bytes.checked_sub(8)?,
        }),
        1 => {
            if bytes.len() < 16 || remaining_file_bytes < 16 {
                return None;
            }
            let large_size = u64::from_be_bytes([
                bytes[8], bytes[9], bytes[10], bytes[11], bytes[12], bytes[13], bytes[14],
                bytes[15],
            ]);
            if large_size < 16 || large_size > remaining_file_bytes {
                return None;
            }
            Some(IsoBmffBoxStep {
                box_type,
                header_len: 16,
                payload_len: large_size - 16,
            })
        }
        size if size >= 8 => {
            let total_size = u64::from(size);
            if total_size > remaining_file_bytes {
                return None;
            }
            Some(IsoBmffBoxStep {
                box_type,
                header_len: 8,
                payload_len: total_size - 8,
            })
        }
        _ => None,
    }
}

/// Extracts the raw `\x01vorbis` identification header slice from direct, 2-byte big-endian
/// length-prefixed (GPAC), or Xiph-laced (`Lavf`) `esds` `DecoderSpecificInfo` bytes.
fn extract_esds_vorbis_ident_slice(specific_config: &[u8]) -> Option<&[u8]> {
    if specific_config.starts_with(b"\x01vorbis") {
        return Some(specific_config);
    }
    if specific_config.len() >= 30 && specific_config[2..].starts_with(b"\x01vorbis") {
        return Some(&specific_config[2..]);
    }
    if specific_config.first() != Some(&2) {
        return None;
    }
    let mut cursor: usize = 1;
    let mut lacing_bytes: usize = 0;
    for _ in 0..2 {
        let mut terminated = false;
        while cursor < specific_config.len() && lacing_bytes < MAX_VORBIS_XIPH_LACING_BYTES {
            let lace = specific_config[cursor];
            cursor += 1;
            lacing_bytes += 1;
            if lace < 0xFF {
                terminated = true;
                break;
            }
        }
        if !terminated {
            return None;
        }
    }
    specific_config
        .get(cursor..)
        .filter(|slice| slice.starts_with(b"\x01vorbis"))
}

/// Finds the first codec configuration child box (`avcC`, `hvcC`, `vpcC`, `av1C`) inside a
/// `VisualSampleEntry` and formats its RFC 6381 codec string at most once outside the scan loop.
fn find_video_sample_rfc6381(
    raw_fourcc: &str,
    payload: &[u8],
    boxes_scanned: &mut usize,
) -> Option<String> {
    if payload.len() <= 78 {
        return None;
    }
    let mut matched: Option<([u8; 4], &[u8])> = None;
    let mut child_offset: usize = 78;
    while child_offset < payload.len() && *boxes_scanned < MAX_MEDIA_PROBE_BOXES {
        *boxes_scanned += 1;
        let Some((child_type, child_start, child_end)) =
            parse_isobmff_box_header(payload, child_offset, payload.len())
        else {
            break;
        };
        let child_bytes = &payload[child_start..child_end];
        let is_matching_config = (&child_type == b"avcC" && child_bytes.len() >= 4)
            || (&child_type == b"hvcC" && child_bytes.len() >= 13)
            || (&child_type == b"vpcC" && child_bytes.len() >= 7)
            || (&child_type == b"av1C" && child_bytes.len() >= 4);
        if is_matching_config {
            matched = Some((child_type, child_bytes));
            break;
        }
        child_offset = child_end;
    }

    let (box_type, config_bytes) = matched?;
    match &box_type {
        b"avcC" => Some(format!(
            "{}.{:02X}{:02X}{:02X}",
            if raw_fourcc == "avc3" { "avc3" } else { "avc1" },
            config_bytes[1],
            config_bytes[2],
            config_bytes[3]
        )),
        b"hvcC" => {
            let profile_idc = config_bytes[1] & 0x1F;
            let tier_flag = if (config_bytes[1] & 0x20) != 0 {
                'H'
            } else {
                'L'
            };
            let level_idc = config_bytes[12];
            let prefix = if raw_fourcc == "hev1" { "hev1" } else { "hvc1" };
            Some(format!(
                "{prefix}.{profile_idc}.6.{tier_flag}{level_idc}.B0"
            ))
        }
        b"vpcC" => {
            // FullBox (4 bytes version/flags) + profile, level, bitDepth(4)|chroma(3)|range(1).
            let profile = config_bytes[4];
            let level = config_bytes[5];
            let bit_depth = (config_bytes[6] >> 4) & 0x0F;
            Some(format!("vp09.{profile:02}.{level:02}.{bit_depth:02}"))
        }
        b"av1C" => {
            let seq_profile = (config_bytes[1] >> 5) & 0x07;
            let seq_level = config_bytes[1] & 0x1F;
            let seq_tier = if (config_bytes[2] & 0x80) != 0 {
                'H'
            } else {
                'M'
            };
            let high_bitdepth = (config_bytes[2] & 0x40) != 0;
            let twelve_bit = (config_bytes[2] & 0x20) != 0;
            let bit_depth = if high_bitdepth {
                if twelve_bit {
                    12
                } else {
                    10
                }
            } else {
                8
            };
            Some(format!(
                "av01.{seq_profile}.{seq_level:02}{seq_tier}.{bit_depth:02}"
            ))
        }
        _ => None,
    }
}

/// Parses ISO 14496-3 `AudioSpecificConfig` (object type, sampling frequency, channel count).
fn parse_aac_audio_specific_config(
    specific_config: &[u8],
    include_object_type: bool,
    info: &mut EsdsAudioInfo,
) {
    let Some(raw_object_type) = read_be_bits(specific_config, 0, 5) else {
        return;
    };
    let (audio_object_type, mut bit_offset) = if raw_object_type == 31 {
        let Some(extension) = read_be_bits(specific_config, 5, 6) else {
            return;
        };
        (32_u32.saturating_add(extension), 11_usize)
    } else {
        (raw_object_type, 5_usize)
    };
    if include_object_type && audio_object_type > 0 {
        if let Ok(narrowed) = u8::try_from(audio_object_type) {
            info.audio_object_type = Some(narrowed);
        }
    }

    let Some(frequency_index) = read_be_bits(specific_config, bit_offset, 4) else {
        return;
    };
    bit_offset += 4;
    if frequency_index == 15 {
        let Some(explicit_rate) = read_be_bits(specific_config, bit_offset, 24) else {
            return;
        };
        if explicit_rate > 0 {
            info.sample_rate_hz = Some(explicit_rate);
        }
        bit_offset += 24;
    } else if let Some(&rate) = usize::try_from(frequency_index)
        .ok()
        .and_then(|index| AAC_SAMPLE_RATES.get(index))
    {
        info.sample_rate_hz = Some(rate);
    }

    let Some(channel_config) = read_be_bits(specific_config, bit_offset, 4) else {
        return;
    };
    if let Some(&channel_count) = usize::try_from(channel_config)
        .ok()
        .and_then(|index| AAC_CHANNEL_COUNTS.get(index))
    {
        if channel_count > 0 {
            info.channels = Some(channel_count);
        }
    }
}

/// Parses ISO 14496-1 `ES_Descriptor` (`0x03`) -> `DecoderConfigDescriptor` (`0x04`) -> `DecoderSpecificInfo` (`0x05`).
fn parse_esds_audio_info(bytes: &[u8]) -> Option<EsdsAudioInfo> {
    let mut info = EsdsAudioInfo::default();
    let mut cursor: usize = 0;
    let mut iterations: usize = 0;

    while cursor < bytes.len() && iterations < MAX_ESDS_DESCRIPTORS {
        iterations += 1;
        let tag = bytes[cursor];
        cursor += 1;
        let (desc_len, next_cursor) = read_esds_length(bytes, cursor)?;
        cursor = next_cursor;
        let desc_end = cursor.checked_add(desc_len)?.min(bytes.len());

        match tag {
            0x03 => {
                // ES_ID (2 bytes) + flags (1 byte).
                if cursor + 3 > desc_end {
                    return None;
                }
                let flags = bytes[cursor + 2];
                cursor += 3;
                if (flags & 0x80) != 0 {
                    cursor = cursor.checked_add(2)?;
                }
                if (flags & 0x40) != 0 {
                    let url_len = usize::from(*bytes.get(cursor)?);
                    cursor = cursor.checked_add(1)?.checked_add(url_len)?;
                }
                if (flags & 0x20) != 0 {
                    cursor = cursor.checked_add(2)?;
                }
                if cursor > desc_end {
                    return None;
                }
            }
            0x04 => {
                // objectTypeIndication (1), streamType (1), bufferSizeDB (3), maxBitrate (4), avgBitrate (4).
                if cursor + 13 > desc_end {
                    return None;
                }
                info.object_type_indication = Some(bytes[cursor]);
                let avg_bps = u32::from_be_bytes([
                    bytes[cursor + 9],
                    bytes[cursor + 10],
                    bytes[cursor + 11],
                    bytes[cursor + 12],
                ]);
                if avg_bps >= 1_000 {
                    info.avg_bitrate_kbps = Some(avg_bps.saturating_add(500) / 1_000);
                }
                cursor += 13;
            }
            0x05 => {
                let specific_config = &bytes[cursor..desc_end];
                match info.object_type_indication {
                    Some(0x40) => {
                        parse_aac_audio_specific_config(specific_config, true, &mut info);
                    }
                    Some(0x66..=0x68) => {
                        parse_aac_audio_specific_config(specific_config, false, &mut info);
                    }
                    Some(0xDD) => {
                        parse_esds_vorbis_specific_info(specific_config, &mut info);
                    }
                    _ => {}
                }
                break;
            }
            _ => {
                cursor = desc_end;
            }
        }
    }

    (info.object_type_indication.is_some() || info.audio_object_type.is_some()).then_some(info)
}

/// Parses Vorbis channels, sample rate, and fallback nominal bitrate from an `esds` `0xDD` payload.
fn parse_esds_vorbis_specific_info(specific_config: &[u8], info: &mut EsdsAudioInfo) {
    let Some(header) =
        extract_esds_vorbis_ident_slice(specific_config).and_then(parse_vorbis_ident_header)
    else {
        return;
    };
    if header.channels.is_some() {
        info.channels = header.channels;
    }
    if header.sample_rate_hz.is_some() {
        info.sample_rate_hz = header.sample_rate_hz;
    }
    if info.avg_bitrate_kbps.is_none() && header.bitrate_kbps.is_some() {
        info.avg_bitrate_kbps = header.bitrate_kbps;
    }
}

/// Converts a positive finite `f64` (such as `QuickTime` `AudioSampleEntry` v2 sample rate) into `u32`
/// without lossy float-to-int casts.
fn positive_f64_to_u32(value: f64) -> Option<u32> {
    if !value.is_finite() || value < 1.0 || value > f64::from(u32::MAX) {
        return None;
    }
    let bits = value.to_bits();
    let raw_exp = u32::try_from((bits >> 52) & 0x7FF).ok()?;
    let frac = bits & 0x000F_FFFF_FFFF_FFFF;
    let mantissa = (1_u64 << 52) | frac;
    let exp2 = i32::try_from(raw_exp).ok()? - 1075;
    let integer = if exp2 >= 0 {
        let shift = u32::try_from(exp2).ok()?;
        mantissa.checked_shl(shift)?
    } else {
        let shift = u32::try_from(exp2.checked_neg()?).ok()?;
        if shift >= 64 {
            return None;
        }
        let half = 1_u64 << (shift - 1);
        mantissa.saturating_add(half) >> shift
    };
    u32::try_from(integer).ok().filter(|&rate| rate > 0)
}

/// Reads `bit_count` (`1..=24`) big-endian bits starting at `bit_offset` inside `bytes`.
fn read_be_bits(bytes: &[u8], bit_offset: usize, bit_count: u8) -> Option<u32> {
    if bit_count == 0 || bit_count > 24 {
        return None;
    }
    let count = usize::from(bit_count);
    let end_bit = bit_offset.checked_add(count)?;
    if end_bit > bytes.len().checked_mul(8)? {
        return None;
    }
    let mut value: u32 = 0;
    for index in 0..count {
        let absolute_bit = bit_offset + index;
        let byte_index = absolute_bit / 8;
        let shift = 7 - (absolute_bit % 8);
        let bit = u32::from((bytes[byte_index] >> shift) & 1);
        value = (value << 1) | bit;
    }
    Some(value)
}

/// Reads an ISO 14496-1 variable-length descriptor size (`1..=4` bytes with `0x80` continuation bit).
fn read_esds_length(bytes: &[u8], start: usize) -> Option<(usize, usize)> {
    let mut length: usize = 0;
    let mut offset = start;
    for _ in 0..4 {
        let &byte = bytes.get(offset)?;
        offset += 1;
        length = (length << 7) | usize::from(byte & 0x7F);
        if (byte & 0x80) == 0 {
            return Some((length, offset));
        }
    }
    Some((length, offset))
}

/// Maps an ISO BMFF audio `FourCC` and optional `esds` descriptor into `(codec_id, codec_name, rfc6381)`.
fn resolve_isobmff_audio_codec(
    raw_fourcc: &str,
    esds: Option<&EsdsAudioInfo>,
) -> (String, String, Option<String>) {
    if raw_fourcc == "mp4a" {
        if let Some(info) = esds {
            match info.object_type_indication {
                Some(0x40) => {
                    let object_type = info.audio_object_type.unwrap_or(2);
                    let rfc = format!("mp4a.40.{object_type}");
                    let name = match object_type {
                        1 => "AAC-Main",
                        2 => "AAC-LC",
                        3 => "AAC-SSR",
                        4 => "AAC-LTP",
                        5 => "HE-AAC",
                        29 => "HE-AACv2",
                        42 => "USAC",
                        _ => "AAC",
                    };
                    return (rfc.clone(), name.to_owned(), Some(rfc));
                }
                Some(object_type_indication) => {
                    let static_mapping = match object_type_indication {
                        0x66 => Some(("mp4a.66", "AAC-Main (MPEG-2)", "mp4a.66")),
                        0x67 => Some(("mp4a.67", "AAC-LC (MPEG-2)", "mp4a.67")),
                        0x68 => Some(("mp4a.68", "AAC-SSR (MPEG-2)", "mp4a.68")),
                        0x69 => Some(("mp4a.69", "MP3", "mp4a.69")),
                        0x6B => Some(("mp4a.6B", "MP3", "mp4a.6B")),
                        0xA5 => Some(("ac-3", "AC-3", "ac-3")),
                        0xA6 => Some(("ec-3", "E-AC-3", "ec-3")),
                        0xA9 => Some(("dtsc", "DTS", "dtsc")),
                        0xAA => Some(("dtsh", "DTS-HD", "dtsh")),
                        0xAB => Some(("dtsl", "DTS-HD Master Audio", "dtsl")),
                        0xAC => Some(("dtse", "DTS Express", "dtse")),
                        0xAD => Some(("opus", "Opus", "opus")),
                        0xAE => Some(("ac-4", "AC-4", "ac-4")),
                        0xDD => Some(("mp4a.DD", "Vorbis", "vorbis")),
                        0xE1 => Some(("mp4a.E1", "QCELP", "mp4a.E1")),
                        _ => None,
                    };
                    if let Some((codec_id, codec_name, codec_rfc)) = static_mapping {
                        return (
                            codec_id.to_owned(),
                            codec_name.to_owned(),
                            Some(codec_rfc.to_owned()),
                        );
                    }
                    let rfc = format!("mp4a.{object_type_indication:02X}");
                    return (rfc.clone(), "MPEG-4 Audio".to_owned(), Some(rfc));
                }
                None => {}
            }
        }
        return (
            "mp4a.40.2".to_owned(),
            "AAC".to_owned(),
            Some("mp4a.40.2".to_owned()),
        );
    }

    match raw_fourcc {
        "Opus" => (
            "Opus".to_owned(),
            "Opus".to_owned(),
            Some("opus".to_owned()),
        ),
        "fLaC" => (
            "fLaC".to_owned(),
            "FLAC".to_owned(),
            Some("flac".to_owned()),
        ),
        "ac-3" => (
            "ac-3".to_owned(),
            "AC-3".to_owned(),
            Some("ac-3".to_owned()),
        ),
        "ec-3" => (
            "ec-3".to_owned(),
            "E-AC-3".to_owned(),
            Some("ec-3".to_owned()),
        ),
        "ac-4" => (
            "ac-4".to_owned(),
            "AC-4".to_owned(),
            Some("ac-4".to_owned()),
        ),
        "alac" => (
            "alac".to_owned(),
            "ALAC".to_owned(),
            Some("alac".to_owned()),
        ),
        "dtsc" | "dtse" | "dtsh" | "dtsl" => (
            raw_fourcc.to_owned(),
            "DTS".to_owned(),
            Some(raw_fourcc.to_owned()),
        ),
        "mlpa" => (
            "mlpa".to_owned(),
            "TrueHD".to_owned(),
            Some("mlpa".to_owned()),
        ),
        "sowt" | "twos" | "lpcm" | "in24" | "in32" | "raw" => {
            (raw_fourcc.to_owned(), "PCM".to_owned(), None)
        }
        "fl32" | "fl64" => (raw_fourcc.to_owned(), "IEEE Float PCM".to_owned(), None),
        "ulaw" => ("ulaw".to_owned(), "mu-law PCM".to_owned(), None),
        "alaw" => ("alaw".to_owned(), "A-law PCM".to_owned(), None),
        "samr" => (
            "samr".to_owned(),
            "AMR-NB".to_owned(),
            Some("samr".to_owned()),
        ),
        "sawb" => (
            "sawb".to_owned(),
            "AMR-WB".to_owned(),
            Some("sawb".to_owned()),
        ),
        "QDM2" | "QDMC" => (raw_fourcc.to_owned(), "QDesign Music".to_owned(), None),
        "ima4" => ("ima4".to_owned(), "IMA ADPCM".to_owned(), None),
        ".mp3" | "mp3" => ("mp3".to_owned(), "MP3".to_owned(), Some("mp3".to_owned())),
        other => (
            if other.is_empty() {
                "unknown".to_owned()
            } else {
                other.to_owned()
            },
            "Unknown audio".to_owned(),
            None,
        ),
    }
}

/// Scans child boxes of an `AudioSampleEntry` (`esds`, `wave -> esds`, `dOps`, `dfLa`, `alac`)
/// with an explicit recursion-depth bound against hostile nested `wave` boxes.
fn scan_audio_sample_children(
    payload: &[u8],
    start: usize,
    end: usize,
    depth: u8,
    boxes_scanned: &mut usize,
    accumulator: &mut AudioChildrenAccumulator,
) {
    if depth >= MAX_AUDIO_CHILD_NESTING_DEPTH {
        return;
    }
    let mut offset = start;
    while offset < end && *boxes_scanned < MAX_MEDIA_PROBE_BOXES {
        *boxes_scanned += 1;
        let Some((child_type, child_start, child_end)) =
            parse_isobmff_box_header(payload, offset, end)
        else {
            break;
        };
        let child_bytes = &payload[child_start..child_end];
        if &child_type == b"esds" && child_bytes.len() > 4 {
            accumulator.esds_info = parse_esds_audio_info(&child_bytes[4..]);
        } else if &child_type == b"wave" {
            // QuickTime MOV nests `esds` inside a `wave` atom.
            scan_audio_sample_children(
                payload,
                child_start,
                child_end,
                depth.saturating_add(1),
                boxes_scanned,
                accumulator,
            );
        } else if &child_type == b"dOps" && child_bytes.len() >= 10 {
            let opus_channels = u16::from(child_bytes[1]);
            if opus_channels > 0 {
                accumulator.channels = Some(opus_channels);
            }
            let input_rate = u32::from_be_bytes([
                child_bytes[4],
                child_bytes[5],
                child_bytes[6],
                child_bytes[7],
            ]);
            if input_rate > 0 {
                accumulator.sample_rate_hz = Some(input_rate);
            }
        } else if &child_type == b"dfLa" && child_bytes.len() >= 42 {
            // FullBox (4 bytes) + 4-byte metadata header + 34-byte FLAC STREAMINFO.
            if let Some(flac) = parse_flac_streaminfo(&child_bytes[8..42]) {
                accumulator.channels = Some(flac.channels);
                accumulator.sample_rate_hz = Some(flac.sample_rate_hz);
                accumulator.bit_depth = Some(flac.bit_depth);
            }
        } else if &child_type == b"alac" && child_bytes.len() >= 28 {
            // FullBox (4 bytes) + 24-byte ALACSpecificConfig.
            let alac_config = &child_bytes[4..];
            let alac_bits = u16::from(alac_config[5]);
            let alac_channels = u16::from(alac_config[9]);
            let alac_rate = u32::from_be_bytes([
                alac_config[20],
                alac_config[21],
                alac_config[22],
                alac_config[23],
            ]);
            if alac_bits > 0 {
                accumulator.bit_depth = Some(alac_bits);
            }
            if alac_channels > 0 {
                accumulator.channels = Some(alac_channels);
            }
            if alac_rate > 0 {
                accumulator.sample_rate_hz = Some(alac_rate);
            }
        }
        offset = child_end;
    }
}
