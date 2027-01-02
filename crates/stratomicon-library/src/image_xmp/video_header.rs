// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Header-only video container metadata extraction (playback duration and natural frame dimensions)
//! for ISO BMFF `moov` boxes (`MP4`/`M4V`/`MOV`), EBML (`WebM`/`Matroska`), and ASF (`WMV`) containers.

use crate::image_xmp::isobmff::parse_isobmff_box_header;
use crate::image_xmp::types::MAX_IMAGE_CONTAINER_SCAN_CHUNKS;
use crate::media_probe::inspect_asf_header_summary;

/// Default Matroska/WebM `TimestampScale` in nanoseconds (`1 ms`).
const DEFAULT_EBML_TIMESTAMP_SCALE_NS: u64 = 1_000_000;

/// Canonical 4-byte EBML root element identifier (`WebM` / `Matroska`).
const EBML_MAGIC_ID: [u8; 4] = [0x1A, 0x45, 0xDF, 0xA3];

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

/// Decoded EBML VINT element payload size.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum EbmlElementSize {
    Known(u64),
    Unknown,
}

/// Inspects leading `ASF` (`WMV`) container bytes without decoding frames, returning playback
/// duration (minus preroll) and natural video dimensions from the first video stream header.
#[must_use]
pub fn inspect_asf_video_header(bytes: &[u8]) -> Option<VideoHeaderMetadata> {
    let (duration_ms, width, height) = inspect_asf_header_summary(bytes)?;
    Some(VideoHeaderMetadata {
        duration_ms,
        height,
        width,
    })
}

/// Inspects leading EBML (`WebM` / `Matroska`) container bytes without decoding frames,
/// returning duration from `Segment -> Info` (`TimestampScale` + `Duration`) and natural video
/// dimensions from the first video `Tracks -> TrackEntry -> Video` (`PixelWidth` / `PixelHeight`).
#[must_use]
pub fn inspect_ebml_video_header(bytes: &[u8]) -> Option<VideoHeaderMetadata> {
    if !bytes.starts_with(&EBML_MAGIC_ID) {
        return None;
    }

    let mut elements_scanned: usize = 0;
    let (segment_start, segment_end) = find_ebml_segment_range(bytes, &mut elements_scanned)?;
    let mut metadata = VideoHeaderMetadata::default();
    let mut offset = segment_start;

    while offset < segment_end {
        elements_scanned = elements_scanned.saturating_add(1);
        if elements_scanned > MAX_IMAGE_CONTAINER_SCAN_CHUNKS {
            break;
        }
        let Some((element_id, payload_size, payload_start)) =
            read_ebml_element_header(bytes, offset, segment_end)
        else {
            break;
        };

        let payload_end = match payload_size {
            EbmlElementSize::Known(size) => usize::try_from(size)
                .ok()
                .and_then(|len| payload_start.checked_add(len))
                .map_or(segment_end, |end| end.min(segment_end)),
            EbmlElementSize::Unknown => {
                // Unknown-size Cluster or trailing container cannot be skipped safely.
                if element_id == 0x1549_A966 {
                    parse_ebml_info_section(
                        bytes,
                        payload_start,
                        segment_end,
                        &mut elements_scanned,
                        &mut metadata,
                    );
                } else if element_id == 0x1654_AE6B {
                    parse_ebml_tracks_section(
                        bytes,
                        payload_start,
                        segment_end,
                        &mut elements_scanned,
                        &mut metadata,
                    );
                }
                break;
            }
        };

        match element_id {
            0x1549_A966 => {
                parse_ebml_info_section(
                    bytes,
                    payload_start,
                    payload_end,
                    &mut elements_scanned,
                    &mut metadata,
                );
            }
            0x1654_AE6B => {
                parse_ebml_tracks_section(
                    bytes,
                    payload_start,
                    payload_end,
                    &mut elements_scanned,
                    &mut metadata,
                );
            }
            0x1F43_B675
                if metadata.duration_ms.is_some()
                    && metadata.width.is_some()
                    && metadata.height.is_some() =>
            {
                break;
            }
            _ => {}
        }

        if metadata.duration_ms.is_some() && metadata.width.is_some() && metadata.height.is_some() {
            break;
        }
        if payload_end <= offset {
            break;
        }
        offset = payload_end;
    }

    (metadata.duration_ms.is_some() || metadata.width.is_some() || metadata.height.is_some())
        .then_some(metadata)
}

/// Inspects an ISO BMFF `moov` box payload without decoding media samples, extracting playback
/// duration from `mvhd` (`timescale`/`duration`) and natural video dimensions from the first
/// non-zero `trak -> tkhd` (16.16 fixed-point `width`/`height`).
#[must_use]
pub fn inspect_moov_video_header(moov_payload: &[u8]) -> Option<VideoHeaderMetadata> {
    let mut metadata = VideoHeaderMetadata::default();
    let mut boxes_scanned: usize = 0;
    let mut offset: usize = 0;

    while offset < moov_payload.len() {
        boxes_scanned = boxes_scanned.saturating_add(1);
        if boxes_scanned > MAX_IMAGE_CONTAINER_SCAN_CHUNKS {
            break;
        }
        let Some((box_type, payload_start, box_end)) =
            parse_isobmff_box_header(moov_payload, offset, moov_payload.len())
        else {
            break;
        };
        let payload = &moov_payload[payload_start..box_end];
        if &box_type == b"mvhd" && metadata.duration_ms.is_none() {
            metadata.duration_ms = parse_mvhd_duration_ms(payload);
        } else if &box_type == b"trak" && (metadata.width.is_none() || metadata.height.is_none()) {
            if let Some((width, height)) =
                inspect_trak_video_dimensions(payload, &mut boxes_scanned)
            {
                metadata.width = Some(width);
                metadata.height = Some(height);
            }
        }
        if metadata.duration_ms.is_some() && metadata.width.is_some() && metadata.height.is_some() {
            break;
        }
        offset = box_end;
    }

    (metadata.duration_ms.is_some() || metadata.width.is_some() || metadata.height.is_some())
        .then_some(metadata)
}

/// Converts a non-negative finite EBML `Duration` scaled by `timestamp_scale_ns / 1_000_000` into
/// rounded milliseconds (`u64`) using pure integer bit decoding with zero lossy float casts.
fn ebml_duration_to_ms(duration_ticks: f64, timestamp_scale_ns: u64) -> Option<u64> {
    if !duration_ticks.is_finite() || duration_ticks <= 0.0 || timestamp_scale_ns == 0 {
        return None;
    }
    let bits = duration_ticks.to_bits();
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

    let scaled_num = mantissa.checked_mul(u128::from(timestamp_scale_ns))?;
    let divisor: u128 = 1_000_000;
    let ms_u128 = if exp2 >= 0 {
        let shift = u32::try_from(exp2).ok()?;
        if shift > 107 {
            return None;
        }
        let quotient = (scaled_num / divisor).checked_shl(shift)?;
        let remainder = scaled_num % divisor;
        let extra = (remainder << shift).checked_add(divisor / 2)? / divisor;
        quotient.checked_add(extra)?
    } else {
        let neg_shift = u32::try_from(exp2.checked_neg()?).ok()?;
        if neg_shift >= 128 {
            return Some(0);
        }
        if neg_shift <= 107 {
            let full_div = divisor << neg_shift;
            scaled_num.saturating_add(full_div / 2) / full_div
        } else {
            let pre_shift = neg_shift - 64;
            let shrunk = scaled_num >> pre_shift;
            let full_div = divisor << 64;
            shrunk.saturating_add(full_div / 2) / full_div
        }
    };
    u64::try_from(ms_u128).ok()
}

/// Locates the payload byte range of the root EBML `Segment` (`0x1853_8067`) element.
fn find_ebml_segment_range(bytes: &[u8], elements_scanned: &mut usize) -> Option<(usize, usize)> {
    let mut offset: usize = 0;
    while offset < bytes.len() {
        *elements_scanned = elements_scanned.saturating_add(1);
        if *elements_scanned > MAX_IMAGE_CONTAINER_SCAN_CHUNKS {
            return None;
        }
        let (element_id, payload_size, payload_start) =
            read_ebml_element_header(bytes, offset, bytes.len())?;
        if element_id == 0x1853_8067 {
            let segment_end = match payload_size {
                EbmlElementSize::Known(size) => usize::try_from(size)
                    .ok()
                    .and_then(|len| payload_start.checked_add(len))
                    .map_or(bytes.len(), |end| end.min(bytes.len())),
                EbmlElementSize::Unknown => bytes.len(),
            };
            return Some((payload_start, segment_end));
        }
        let EbmlElementSize::Known(size) = payload_size else {
            return None;
        };
        let next = usize::try_from(size)
            .ok()
            .and_then(|len| payload_start.checked_add(len))?;
        if next <= offset || next > bytes.len() {
            return None;
        }
        offset = next;
    }
    None
}

/// Scans direct children of a `trak` box for a `tkhd` box carrying non-zero 16.16 dimensions.
fn inspect_trak_video_dimensions(
    trak_payload: &[u8],
    boxes_scanned: &mut usize,
) -> Option<(u32, u32)> {
    let mut offset: usize = 0;
    while offset < trak_payload.len() {
        *boxes_scanned = boxes_scanned.saturating_add(1);
        if *boxes_scanned > MAX_IMAGE_CONTAINER_SCAN_CHUNKS {
            return None;
        }
        let (box_type, payload_start, box_end) =
            parse_isobmff_box_header(trak_payload, offset, trak_payload.len())?;
        if &box_type == b"tkhd" {
            return parse_tkhd_dimensions(&trak_payload[payload_start..box_end]);
        }
        offset = box_end;
    }
    None
}

/// Parses `TimestampScale` and `Duration` from an EBML `Segment -> Info` section.
fn parse_ebml_info_section(
    bytes: &[u8],
    start: usize,
    end: usize,
    elements_scanned: &mut usize,
    metadata: &mut VideoHeaderMetadata,
) {
    let mut timestamp_scale_ns = DEFAULT_EBML_TIMESTAMP_SCALE_NS;
    let mut duration_ticks: Option<f64> = None;
    let mut offset = start;

    while offset < end {
        *elements_scanned = elements_scanned.saturating_add(1);
        if *elements_scanned > MAX_IMAGE_CONTAINER_SCAN_CHUNKS {
            break;
        }
        let Some((element_id, EbmlElementSize::Known(size), payload_start)) =
            read_ebml_element_header(bytes, offset, end)
        else {
            break;
        };
        let Some(payload_end) = usize::try_from(size)
            .ok()
            .and_then(|len| payload_start.checked_add(len))
        else {
            break;
        };
        if payload_end > end {
            break;
        }
        let payload = &bytes[payload_start..payload_end];
        if element_id == 0x002A_D7B1 {
            if let Some(scale) = read_ebml_uint(payload) {
                if scale > 0 {
                    timestamp_scale_ns = scale;
                }
            }
        } else if element_id == 0x0000_4489 {
            duration_ticks = read_ebml_float(payload);
        }
        offset = payload_end;
    }

    if metadata.duration_ms.is_none() {
        if let Some(ticks) = duration_ticks {
            metadata.duration_ms = ebml_duration_to_ms(ticks, timestamp_scale_ns);
        }
    }
}

/// Parses one EBML `TrackEntry` (`0xAE`) for video track `PixelWidth`/`PixelHeight`.
fn parse_ebml_track_entry(
    bytes: &[u8],
    start: usize,
    end: usize,
    elements_scanned: &mut usize,
) -> Option<(u32, u32)> {
    let mut track_type: Option<u64> = None;
    let mut video_dims: Option<(u32, u32)> = None;
    let mut offset = start;

    while offset < end {
        *elements_scanned = elements_scanned.saturating_add(1);
        if *elements_scanned > MAX_IMAGE_CONTAINER_SCAN_CHUNKS {
            break;
        }
        let Some((element_id, EbmlElementSize::Known(size), payload_start)) =
            read_ebml_element_header(bytes, offset, end)
        else {
            break;
        };
        let payload_end = usize::try_from(size)
            .ok()
            .and_then(|len| payload_start.checked_add(len))
            .map_or(end, |value| value.min(end));
        if element_id == 0x0000_0083 && payload_end <= end {
            track_type = read_ebml_uint(&bytes[payload_start..payload_end]);
        } else if element_id == 0x0000_00E0 && video_dims.is_none() {
            video_dims =
                parse_ebml_video_section(bytes, payload_start, payload_end, elements_scanned);
        }
        if payload_end <= offset {
            break;
        }
        offset = payload_end;
    }

    if track_type.is_none() || track_type == Some(1) {
        video_dims
    } else {
        None
    }
}

/// Parses `PixelWidth` and `PixelHeight` from the first video track inside EBML `Segment -> Tracks`.
fn parse_ebml_tracks_section(
    bytes: &[u8],
    start: usize,
    end: usize,
    elements_scanned: &mut usize,
    metadata: &mut VideoHeaderMetadata,
) {
    let mut offset = start;
    while offset < end && (metadata.width.is_none() || metadata.height.is_none()) {
        *elements_scanned = elements_scanned.saturating_add(1);
        if *elements_scanned > MAX_IMAGE_CONTAINER_SCAN_CHUNKS {
            break;
        }
        let Some((element_id, payload_size, payload_start)) =
            read_ebml_element_header(bytes, offset, end)
        else {
            break;
        };
        let EbmlElementSize::Known(size) = payload_size else {
            break;
        };
        let payload_end = usize::try_from(size)
            .ok()
            .and_then(|len| payload_start.checked_add(len))
            .map_or(end, |value| value.min(end));
        if element_id == 0x0000_00AE {
            if let Some((width, height)) =
                parse_ebml_track_entry(bytes, payload_start, payload_end, elements_scanned)
            {
                metadata.width = Some(width);
                metadata.height = Some(height);
                break;
            }
        }
        if payload_end <= offset {
            break;
        }
        offset = payload_end;
    }
}

/// Parses `PixelWidth` (`0xB0`) and `PixelHeight` (`0xBA`) inside an EBML `Video` (`0xE0`) section.
fn parse_ebml_video_section(
    bytes: &[u8],
    start: usize,
    end: usize,
    elements_scanned: &mut usize,
) -> Option<(u32, u32)> {
    let mut pixel_width: Option<u32> = None;
    let mut pixel_height: Option<u32> = None;
    let mut offset = start;

    while offset < end {
        *elements_scanned = elements_scanned.saturating_add(1);
        if *elements_scanned > MAX_IMAGE_CONTAINER_SCAN_CHUNKS {
            break;
        }
        let Some((element_id, EbmlElementSize::Known(size), payload_start)) =
            read_ebml_element_header(bytes, offset, end)
        else {
            break;
        };
        let Some(payload_end) = usize::try_from(size)
            .ok()
            .and_then(|len| payload_start.checked_add(len))
        else {
            break;
        };
        if payload_end > end {
            break;
        }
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
        if pixel_width.is_some() && pixel_height.is_some() {
            break;
        }
        offset = payload_end;
    }

    match (pixel_width, pixel_height) {
        (Some(width), Some(height)) => Some((width, height)),
        _ => None,
    }
}

/// Parses duration in milliseconds from an ISO BMFF `mvhd` box payload (version 0 or 1).
fn parse_mvhd_duration_ms(payload: &[u8]) -> Option<u64> {
    let version = *payload.first()?;
    let (timescale, duration): (u32, u64) = match version {
        0 => {
            if payload.len() < 20 {
                return None;
            }
            let scale = u32::from_be_bytes([payload[12], payload[13], payload[14], payload[15]]);
            let raw_duration =
                u32::from_be_bytes([payload[16], payload[17], payload[18], payload[19]]);
            if raw_duration == u32::MAX {
                return None;
            }
            (scale, u64::from(raw_duration))
        }
        1 => {
            if payload.len() < 32 {
                return None;
            }
            let scale = u32::from_be_bytes([payload[20], payload[21], payload[22], payload[23]]);
            let raw_duration = u64::from_be_bytes([
                payload[24],
                payload[25],
                payload[26],
                payload[27],
                payload[28],
                payload[29],
                payload[30],
                payload[31],
            ]);
            if raw_duration == u64::MAX {
                return None;
            }
            (scale, raw_duration)
        }
        _ => return None,
    };
    if timescale == 0 || duration == 0 {
        return None;
    }
    let scale_u128 = u128::from(timescale);
    let ms_u128 = u128::from(duration)
        .checked_mul(1_000)?
        .checked_add(scale_u128 / 2)?
        / scale_u128;
    u64::try_from(ms_u128).ok()
}

/// Parses 16.16 fixed-point integer `(width, height)` from a `tkhd` payload (version 0 or 1).
fn parse_tkhd_dimensions(payload: &[u8]) -> Option<(u32, u32)> {
    let version = *payload.first()?;
    let dim_offset = match version {
        0 => 76_usize,
        1 => 88_usize,
        _ => return None,
    };
    let slice = payload.get(dim_offset..dim_offset + 8)?;
    let width = u32::from(u16::from_be_bytes([slice[0], slice[1]]));
    let height = u32::from(u16::from_be_bytes([slice[4], slice[5]]));
    (width > 0 && height > 0).then_some((width, height))
}

/// Reads an EBML element `(id, payload_size, payload_start)` within `bytes[offset..limit]`.
fn read_ebml_element_header(
    bytes: &[u8],
    offset: usize,
    limit: usize,
) -> Option<(u32, EbmlElementSize, usize)> {
    let (element_id, size_offset) = read_ebml_id(bytes, offset, limit)?;
    let (payload_size, payload_start) = read_ebml_size(bytes, size_offset, limit)?;
    Some((element_id, payload_size, payload_start))
}

/// Decodes an EBML IEEE-754 big-endian floating-point element (`0`, `4`, or `8` bytes).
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

/// Reads a 1-to-4-byte EBML VINT element identifier keeping its marker bit.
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

/// Reads a 1-to-8-byte EBML VINT payload size stripping its marker bit and detecting unknown sizes.
fn read_ebml_size(bytes: &[u8], offset: usize, limit: usize) -> Option<(EbmlElementSize, usize)> {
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
        EbmlElementSize::Unknown
    } else {
        EbmlElementSize::Known(value)
    };
    Some((size, end))
}

/// Decodes a big-endian EBML unsigned integer (`0..=8` bytes).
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

#[cfg(test)]
mod tests {
    use crate::image_xmp::isobmff::{parse_isobmff_box_header_streaming, IsoBmffBoxStep};

    use super::*;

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
        // 1. Streaming box header: 32-bit, 64-bit largesize, EOF size==0, and invalid sizes.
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

        // 2. moov with v0 mvhd (timescale 1000, duration 12500 -> 12500 ms), audio trak (0x0),
        //    and video trak (1920x1080 in 16.16 fixed-point).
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

        // 3. moov with v1 64-bit mvhd (timescale 90000, duration 270000 -> 3000 ms) + v1 tkhd (3840x2160).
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
        // TimestampScale = 1_000_000 ns (1 ms)
        info_payload.extend_from_slice(&ebml_element(
            &[0x2A, 0xD7, 0xB1],
            &1_000_000_u32.to_be_bytes(),
        ));
        // Duration = 8450.0 ticks (8450 ms) as IEEE-754 f64
        info_payload.extend_from_slice(&ebml_element(&[0x44, 0x89], &8450.0_f64.to_be_bytes()));
        let info_el = ebml_element(&[0x15, 0x49, 0xA9, 0x66], &info_payload);

        // Audio track entry (TrackType = 2) before video track entry (TrackType = 1)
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

        // Segment with unknown/streaming size (0x01FFFFFFFFFFFFFF)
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
