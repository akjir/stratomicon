// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure header inspection for `ISO BMFF` / `QuickTime` containers covering video/audio
//! (`.mp4`, `.m4v`, `.mov`, `.m4a`, `.3gp`) and still/animated images (`.avif`, `.heic`, `.heif`).

use crate::media_probe::isobmff_codecs::{
    decode_audio_sample_entry, decode_video_sample_entry, parse_isobmff_box_header,
};
use crate::media_probe::types::{
    compute_bitrate_kbps, sanitize_ascii_token, MediaProbeImageInfo, MediaProbeKind,
    MediaProbeReport, MediaProbeVideoTrack, MAX_MEDIA_PROBE_BOXES,
};

/// Maximum recursion depth for AVIF/HEIF `meta -> iprp -> ipco` property container scanning.
const MAX_META_IMAGE_NESTING_DEPTH: u8 = 4;

/// Parsed `ftyp` major and compatible brands.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct FtypInfo {
    pub(crate) compatible_brands: Vec<String>,
    pub(crate) major_brand: String,
}

/// Mutable accumulator filled while scanning AVIF/HEIF `meta -> iprp -> ipco` boxes.
struct IsoImagePropsAccumulator {
    bit_depth: Option<u8>,
    compression: Option<String>,
    has_alpha: Option<bool>,
    height: Option<u32>,
    width: Option<u32>,
}

/// Parsed child metadata inside an ISO BMFF `mdia` box.
#[derive(Default)]
struct MdiaParsed {
    handler_type: Option<[u8; 4]>,
    stsd_payload: Option<(usize, usize)>,
    stts_first_delta: Option<u32>,
    timescale: Option<u32>,
}

/// Populates `report` from pre-extracted `ftyp` and `moov` payloads (used for streaming disk probes
/// as well as in-memory ISO BMFF probes).
pub(crate) fn finalize_isobmff_report(
    ftyp: Option<&FtypInfo>,
    moov_payload: Option<&[u8]>,
    moov_placement: Option<&str>,
    moov_issue: Option<&str>,
    report: &mut MediaProbeReport,
) {
    apply_ftyp_container_metadata(ftyp, report);
    if let Some(placement) = moov_placement {
        report.moov_placement = Some(placement.to_owned());
    }
    if let Some(issue) = moov_issue {
        report.push_issue(issue);
    }
    if let Some(moov) = moov_payload {
        parse_moov_box(moov, report);
    }
    finalize_isobmff_classification(ftyp, report);
}

/// Inspects an ISO BMFF `moov` box payload without decoding media samples and returns
/// `(duration_ms, width, height)` from `mvhd` and the first video track (`stsd` or `tkhd`).
pub(crate) fn inspect_moov_header_summary(
    moov_payload: &[u8],
) -> Option<(Option<u64>, Option<u32>, Option<u32>)> {
    let mut report = MediaProbeReport::new(
        u64::try_from(moov_payload.len()).unwrap_or(u64::MAX),
        ".mp4",
        "video/mp4",
    );
    parse_moov_box(moov_payload, &mut report);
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

/// Returns true when `ftyp` identifies an AVIF or HEIF image container rather than timed media.
#[must_use]
pub(crate) fn is_isobmff_image_ftyp(ftyp: &FtypInfo) -> bool {
    let is_image_brand = |brand: &str| {
        matches!(
            brand,
            "avif" | "avis" | "heic" | "heif" | "heix" | "hevc" | "hevx" | "mif1" | "msf1"
        )
    };
    is_image_brand(&ftyp.major_brand)
        || ftyp
            .compatible_brands
            .iter()
            .any(|brand| is_image_brand(brand))
}

/// Returns true when leading bytes begin with a structurally valid ISO BMFF / `QuickTime` video
/// box header (`ftyp`, `wide`, `moov`, `mdat`, `free`, `skip`, or `uuid`), explicitly excluding
/// AVIF / HEIF still-image brands (`avif`, `avis`, `heic`, `heif`, `heix`, `hevc`, `hevx`, `mif1`, `msf1`).
#[must_use]
pub fn looks_like_isobmff(bytes: &[u8]) -> bool {
    if bytes.len() < 8 {
        return false;
    }
    let raw_size = u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]);
    let box_type = &bytes[4..8];
    if box_type == b"ftyp" {
        if bytes.len() < 12 || !(raw_size == 0 || (16..=1024).contains(&raw_size)) {
            return false;
        }
        if is_isobmff_image_brand_bytes(&bytes[8..12]) {
            return false;
        }
        let ftyp_end = if raw_size == 0 {
            bytes.len().min(1024)
        } else {
            usize::try_from(raw_size).unwrap_or(1024).min(bytes.len())
        };
        if ftyp_end >= 20 {
            let (brands, _) = bytes[16..ftyp_end].as_chunks::<4>();
            for brand in brands {
                if is_isobmff_image_brand_bytes(brand) {
                    return false;
                }
            }
        }
        return true;
    }
    matches!(
        box_type,
        b"free" | b"mdat" | b"moov" | b"skip" | b"uuid" | b"wide"
    ) && (raw_size == 0 || raw_size == 1 || raw_size >= 8)
}

/// Returns true when a 4-byte ISO BMFF brand identifies an AVIF or HEIF still-image container.
fn is_isobmff_image_brand_bytes(brand: &[u8]) -> bool {
    matches!(
        brand,
        b"avif" | b"avis" | b"heic" | b"heif" | b"heix" | b"hevc" | b"hevx" | b"mif1" | b"msf1"
    )
}

/// Returns true when leading bytes begin with any ISO BMFF box (including `avif`/`heic` brands).
#[must_use]
pub(crate) fn looks_like_any_isobmff(bytes: &[u8]) -> bool {
    if bytes.len() < 8 {
        return false;
    }
    let raw_size = u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]);
    let box_type = &bytes[4..8];
    if box_type == b"ftyp" {
        return bytes.len() >= 12 && (raw_size == 0 || (16..=1024).contains(&raw_size));
    }
    matches!(
        box_type,
        b"free" | b"mdat" | b"meta" | b"moov" | b"skip" | b"uuid" | b"wide"
    ) && (raw_size == 0 || raw_size == 1 || raw_size >= 8)
}

/// Extracts `ftyp` major and compatible brands from leading ISO BMFF bytes.
#[must_use]
pub(crate) fn parse_ftyp_info(bytes: &[u8]) -> Option<FtypInfo> {
    let (box_type, payload_start, box_end) = parse_isobmff_box_header(bytes, 0, bytes.len())?;
    if &box_type != b"ftyp" || box_end < payload_start + 8 {
        return None;
    }
    let major_brand = sanitize_ascii_token(&bytes[payload_start..payload_start + 4], 4);
    let mut compatible_brands = Vec::new();
    let mut cursor = payload_start + 8;
    while cursor + 4 <= box_end && compatible_brands.len() < 16 {
        let brand = sanitize_ascii_token(&bytes[cursor..cursor + 4], 4);
        if !brand.is_empty() && !compatible_brands.iter().any(|existing| existing == &brand) {
            compatible_brands.push(brand);
        }
        cursor += 4;
    }
    Some(FtypInfo {
        compatible_brands,
        major_brand,
    })
}

/// Probes an in-memory ISO BMFF container (timed video/audio or AVIF/HEIF image).
pub(crate) fn probe_isobmff_bytes(bytes: &[u8], report: &mut MediaProbeReport) {
    let mut ftyp = parse_ftyp_info(bytes);
    if let Some(ref info) = ftyp {
        if is_isobmff_image_ftyp(info) {
            probe_isobmff_image_bytes(bytes, info, report);
            return;
        }
    }

    let mut boxes_scanned: usize = 0;
    let mut offset: usize = 0;
    let mut saw_mdat = false;
    let mut moov_slice: Option<&[u8]> = None;
    let mut moov_placement: Option<&'static str> = None;

    while offset < bytes.len() && boxes_scanned < MAX_MEDIA_PROBE_BOXES {
        boxes_scanned += 1;
        let Some((box_type, payload_start, box_end)) =
            parse_isobmff_box_header(bytes, offset, bytes.len())
        else {
            break;
        };
        if &box_type == b"ftyp" && ftyp.is_none() {
            ftyp = parse_ftyp_info(&bytes[offset..box_end]);
            if let Some(ref info) = ftyp {
                if is_isobmff_image_ftyp(info) {
                    probe_isobmff_image_bytes(bytes, info, report);
                    return;
                }
            }
        } else if &box_type == b"mdat" {
            saw_mdat = true;
        } else if &box_type == b"moov" {
            moov_slice = Some(&bytes[payload_start..box_end]);
            moov_placement = Some(if saw_mdat { "eof" } else { "faststart" });
            break;
        }
        offset = box_end;
    }

    let moov_issue = if moov_slice.is_none() {
        Some(
            if report.size_bytes > u64::try_from(bytes.len()).unwrap_or(u64::MAX) {
                "truncated_header"
            } else {
                "missing_moov"
            },
        )
    } else {
        None
    };

    finalize_isobmff_report(
        ftyp.as_ref(),
        moov_slice,
        moov_placement,
        moov_issue,
        report,
    );
}

/// Probes an AVIF or HEIF ISO BMFF image buffer (`ftyp` + `meta -> iprp -> ipco`).
pub(crate) fn probe_isobmff_image_bytes(
    bytes: &[u8],
    ftyp: &FtypInfo,
    report: &mut MediaProbeReport,
) {
    let is_avif = ftyp.major_brand == "avif"
        || ftyp.major_brand == "avis"
        || ftyp
            .compatible_brands
            .iter()
            .any(|brand| brand == "avif" || brand == "avis");
    let animated = ftyp.major_brand == "avis"
        || ftyp.major_brand == "hevs"
        || ftyp.major_brand == "msf1"
        || ftyp
            .compatible_brands
            .iter()
            .any(|brand| matches!(brand.as_str(), "avis" | "hevs" | "msf1"));

    let format = if is_avif { "avif" } else { "heif" };
    report.set_container(format);
    if !ftyp.major_brand.is_empty() {
        report.container_brand = Some(ftyp.major_brand.clone());
    }
    report.media_kind = MediaProbeKind::Image;
    report.detected_mime = Some(if is_avif {
        "image/avif".to_owned()
    } else if ftyp.major_brand == "heic"
        || ftyp.compatible_brands.iter().any(|brand| brand == "heic")
    {
        "image/heic".to_owned()
    } else {
        "image/heif".to_owned()
    });

    let mut props = IsoImagePropsAccumulator {
        bit_depth: None,
        compression: Some(if is_avif {
            "AV1".to_owned()
        } else {
            "HEVC".to_owned()
        }),
        has_alpha: None,
        height: None,
        width: None,
    };
    let mut boxes_scanned: usize = 0;
    let mut offset: usize = 0;

    while offset < bytes.len() && boxes_scanned < MAX_MEDIA_PROBE_BOXES {
        boxes_scanned += 1;
        let Some((box_type, payload_start, box_end)) =
            parse_isobmff_box_header(bytes, offset, bytes.len())
        else {
            break;
        };
        if &box_type == b"meta" && box_end >= payload_start + 4 {
            scan_meta_for_image_props(
                bytes,
                payload_start + 4,
                box_end,
                0,
                &mut boxes_scanned,
                &mut props,
            );
            break;
        }
        offset = box_end;
    }

    report.image = Some(MediaProbeImageInfo {
        animated,
        bit_depth: props.bit_depth,
        color_space: Some("YCbCr".to_owned()),
        compression: props.compression,
        format: format.to_owned(),
        frame_count_hint: None,
        has_alpha: props.has_alpha,
        height: props.height,
        width: props.width,
    });
}

/// Applies initial container name and brand from `ftyp` before track-based refinement.
fn apply_ftyp_container_metadata(ftyp: Option<&FtypInfo>, report: &mut MediaProbeReport) {
    if let Some(info) = ftyp {
        if !info.major_brand.is_empty() {
            report.container_brand = Some(info.major_brand.clone());
        }
        let container_name = match info.major_brand.as_str() {
            "qt" => "mov",
            "M4A" => "m4a",
            "M4V" => "m4v",
            brand if brand.starts_with("3gp") || brand.starts_with("3g2") => "3gp",
            _ => "mp4",
        };
        report.set_container(container_name);
    } else if report.extension == ".mov" {
        report.set_container("mov");
    } else if report.extension == ".3gp" {
        report.set_container("3gp");
    } else {
        report.set_container("mp4");
    }
}

/// Computes `fps_x100` from `mdhd` timescale and the first non-zero `stts` sample delta.
fn compute_stts_fps_x100(timescale: Option<u32>, delta: Option<u32>) -> Option<u32> {
    let scale = u64::from(timescale.filter(|&value| value > 0)?);
    let sample_delta = u64::from(delta.filter(|&value| value > 0)?);
    let fps_x100 = (scale.checked_mul(100)?.checked_add(sample_delta / 2)?) / sample_delta;
    u32::try_from(fps_x100)
        .ok()
        .filter(|&fps| (100..=24_000).contains(&fps))
}

/// Finalizes ISO BMFF `media_kind`, `detected_mime`, `bitrate_kbps`, and `no_media_tracks` checks.
fn finalize_isobmff_classification(ftyp: Option<&FtypInfo>, report: &mut MediaProbeReport) {
    let has_video = !report.video_tracks.is_empty();
    let has_audio = !report.audio_tracks.is_empty();
    let is_quicktime =
        report.container == "mov" || ftyp.is_some_and(|info| info.major_brand == "qt");

    if has_video {
        report.media_kind = MediaProbeKind::Video;
        report.detected_mime = Some(if is_quicktime {
            "video/quicktime".to_owned()
        } else if report.container == "m4v" || report.extension == ".m4v" {
            "video/x-m4v".to_owned()
        } else if report.container == "3gp" {
            "video/3gpp".to_owned()
        } else {
            "video/mp4".to_owned()
        });
    } else if has_audio {
        report.media_kind = MediaProbeKind::Audio;
        if report.container == "mp4" && report.extension == ".m4a" {
            report.set_container("m4a");
        }
        report.detected_mime = Some("audio/mp4".to_owned());
    } else {
        report.media_kind = if report.extension == ".m4a" {
            MediaProbeKind::Audio
        } else {
            MediaProbeKind::Video
        };
        report.detected_mime = Some(if report.media_kind == MediaProbeKind::Audio {
            "audio/mp4".to_owned()
        } else if is_quicktime {
            "video/quicktime".to_owned()
        } else if report.container == "m4v" || report.extension == ".m4v" {
            "video/x-m4v".to_owned()
        } else if report.container == "3gp" || report.extension == ".3gp" {
            "video/3gpp".to_owned()
        } else {
            "video/mp4".to_owned()
        });
        if !report.issues.iter().any(|issue| {
            matches!(
                issue.as_str(),
                "missing_moov" | "moov_too_large" | "truncated_header"
            )
        }) {
            report.push_issue("no_media_tracks");
        }
    }

    if let Some(duration_ms) = report.duration_ms {
        report.bitrate_kbps = compute_bitrate_kbps(report.size_bytes, duration_ms);
    }
}

/// Parses `timescale` from an ISO BMFF `mdhd` `FullBox` (version 0 or 1).
fn parse_mdhd_timescale(payload: &[u8]) -> Option<u32> {
    let version = *payload.first()?;
    let scale = match version {
        0 if payload.len() >= 16 => {
            u32::from_be_bytes([payload[12], payload[13], payload[14], payload[15]])
        }
        1 if payload.len() >= 24 => {
            u32::from_be_bytes([payload[20], payload[21], payload[22], payload[23]])
        }
        _ => return None,
    };
    (scale > 0).then_some(scale)
}

/// Walks `mdia` to extract `mdhd` timescale, `hdlr` type, and `minf -> stbl -> {stsd, stts}`.
fn parse_mdia_box(mdia_bytes: &[u8], boxes_scanned: &mut usize) -> MdiaParsed {
    let mut parsed = MdiaParsed::default();
    let mut offset: usize = 0;

    while offset < mdia_bytes.len() && *boxes_scanned < MAX_MEDIA_PROBE_BOXES {
        *boxes_scanned += 1;
        let Some((box_type, payload_start, box_end)) =
            parse_isobmff_box_header(mdia_bytes, offset, mdia_bytes.len())
        else {
            break;
        };
        if &box_type == b"mdhd" {
            parsed.timescale = parse_mdhd_timescale(&mdia_bytes[payload_start..box_end]);
        } else if &box_type == b"hdlr" && box_end >= payload_start + 12 {
            let handler = &mdia_bytes[payload_start + 8..payload_start + 12];
            parsed.handler_type = Some([handler[0], handler[1], handler[2], handler[3]]);
        } else if &box_type == b"minf" {
            parse_minf_box(
                mdia_bytes,
                payload_start,
                box_end,
                boxes_scanned,
                &mut parsed,
            );
        }
        offset = box_end;
    }
    parsed
}

/// Walks `minf -> stbl` inside `mdia_bytes` keeping absolute offsets into `mdia_bytes`.
fn parse_minf_box(
    mdia_bytes: &[u8],
    start: usize,
    end: usize,
    boxes_scanned: &mut usize,
    parsed: &mut MdiaParsed,
) {
    let mut offset = start;
    while offset < end && *boxes_scanned < MAX_MEDIA_PROBE_BOXES {
        *boxes_scanned += 1;
        let Some((box_type, payload_start, box_end)) =
            parse_isobmff_box_header(mdia_bytes, offset, end)
        else {
            break;
        };
        if &box_type == b"stbl" {
            let mut stbl_offset = payload_start;
            while stbl_offset < box_end && *boxes_scanned < MAX_MEDIA_PROBE_BOXES {
                *boxes_scanned += 1;
                let Some((stbl_type, stbl_payload_start, stbl_box_end)) =
                    parse_isobmff_box_header(mdia_bytes, stbl_offset, box_end)
                else {
                    break;
                };
                if &stbl_type == b"stsd" && parsed.stsd_payload.is_none() {
                    parsed.stsd_payload = Some((stbl_payload_start, stbl_box_end));
                } else if &stbl_type == b"stts" && parsed.stts_first_delta.is_none() {
                    parsed.stts_first_delta =
                        parse_stts_first_delta(&mdia_bytes[stbl_payload_start..stbl_box_end]);
                }
                stbl_offset = stbl_box_end;
            }
            break;
        }
        offset = box_end;
    }
}

/// Parses an ISO BMFF `moov` payload for `mvhd` duration and `trak` codecs (falling back to
/// `tkhd` video dimensions when a minimal video `trak` omits `mdia`/`stsd`).
fn parse_moov_box(moov_payload: &[u8], report: &mut MediaProbeReport) {
    let mut boxes_scanned: usize = 0;
    let mut offset: usize = 0;
    let mut fallback_tkhd_dims: Option<(u32, u32)> = None;

    while offset < moov_payload.len() && boxes_scanned < MAX_MEDIA_PROBE_BOXES {
        boxes_scanned += 1;
        let Some((box_type, payload_start, box_end)) =
            parse_isobmff_box_header(moov_payload, offset, moov_payload.len())
        else {
            report.push_issue("corrupt_container_structure");
            break;
        };
        let payload = &moov_payload[payload_start..box_end];
        if &box_type == b"mvhd" && report.duration_ms.is_none() {
            report.duration_ms = parse_mvhd_duration_ms(payload);
        } else if &box_type == b"trak" {
            let tkhd_dims = parse_trak_box(payload, &mut boxes_scanned, report);
            if fallback_tkhd_dims.is_none() {
                fallback_tkhd_dims = tkhd_dims;
            }
        }
        offset = box_end;
    }

    if report.video_tracks.is_empty() {
        if let Some((width, height)) = fallback_tkhd_dims {
            report.push_video_track(MediaProbeVideoTrack {
                codec_id: "unknown".to_owned(),
                codec_name: "Unknown video".to_owned(),
                codec_rfc6381: None,
                fps_x100: None,
                height: Some(height),
                width: Some(width),
            });
        }
    }
}

/// Parses `duration_ms` from an ISO BMFF `mvhd` `FullBox` (version 0 or 1).
fn parse_mvhd_duration_ms(payload: &[u8]) -> Option<u64> {
    let version = *payload.first()?;
    let (timescale, duration): (u32, u64) = match version {
        0 if payload.len() >= 20 => {
            let scale = u32::from_be_bytes([payload[12], payload[13], payload[14], payload[15]]);
            let raw = u32::from_be_bytes([payload[16], payload[17], payload[18], payload[19]]);
            if raw == u32::MAX {
                return None;
            }
            (scale, u64::from(raw))
        }
        1 if payload.len() >= 32 => {
            let scale = u32::from_be_bytes([payload[20], payload[21], payload[22], payload[23]]);
            let raw = u64::from_be_bytes([
                payload[24],
                payload[25],
                payload[26],
                payload[27],
                payload[28],
                payload[29],
                payload[30],
                payload[31],
            ]);
            if raw == u64::MAX {
                return None;
            }
            (scale, raw)
        }
        _ => return None,
    };
    if timescale == 0 || duration == 0 {
        return None;
    }
    let scale_u128 = u128::from(timescale);
    let ms = u128::from(duration)
        .checked_mul(1_000)?
        .checked_add(scale_u128 / 2)?
        / scale_u128;
    u64::try_from(ms).ok().filter(|&value| value > 0)
}

/// Parses the first `sample_delta` from an ISO BMFF `stts` `FullBox`.
fn parse_stts_first_delta(payload: &[u8]) -> Option<u32> {
    if payload.len() < 16 {
        return None;
    }
    let entry_count = u32::from_be_bytes([payload[4], payload[5], payload[6], payload[7]]);
    if entry_count == 0 {
        return None;
    }
    let sample_delta = u32::from_be_bytes([payload[12], payload[13], payload[14], payload[15]]);
    (sample_delta > 0).then_some(sample_delta)
}

/// Parses 16.16 integer `(width, height)` from a `tkhd` `FullBox` (version 0 or 1).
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

/// Parses one ISO BMFF `trak` box (`tkhd` + `mdia`) and returns non-zero `tkhd` dimensions when present.
fn parse_trak_box(
    trak_payload: &[u8],
    boxes_scanned: &mut usize,
    report: &mut MediaProbeReport,
) -> Option<(u32, u32)> {
    let mut tkhd_dims: Option<(u32, u32)> = None;
    let mut mdia_range: Option<(usize, usize)> = None;
    let mut offset: usize = 0;

    while offset < trak_payload.len() && *boxes_scanned < MAX_MEDIA_PROBE_BOXES {
        *boxes_scanned += 1;
        let Some((box_type, payload_start, box_end)) =
            parse_isobmff_box_header(trak_payload, offset, trak_payload.len())
        else {
            break;
        };
        if &box_type == b"tkhd" && tkhd_dims.is_none() {
            tkhd_dims = parse_tkhd_dimensions(&trak_payload[payload_start..box_end]);
        } else if &box_type == b"mdia" && mdia_range.is_none() {
            mdia_range = Some((payload_start, box_end));
        }
        offset = box_end;
    }

    let Some((mdia_start, mdia_end)) = mdia_range else {
        return tkhd_dims;
    };
    let mdia_bytes = &trak_payload[mdia_start..mdia_end];
    let mdia = parse_mdia_box(mdia_bytes, boxes_scanned);

    match mdia.handler_type.as_ref() {
        Some(b"subt" | b"sbtl" | b"text" | b"clcp") => {
            report.subtitle_track_count = report.subtitle_track_count.saturating_add(1);
            return None;
        }
        Some(b"vide" | b"soun") => {}
        _ => return None,
    }

    let video_fallback_dims = (mdia.handler_type == Some(*b"vide"))
        .then_some(tkhd_dims)
        .flatten();
    let Some((stsd_start, stsd_end)) = mdia.stsd_payload else {
        return video_fallback_dims;
    };
    let stsd_bytes = &mdia_bytes[stsd_start..stsd_end];
    if stsd_bytes.len() < 8 {
        return video_fallback_dims;
    }
    let entry_count =
        u32::from_be_bytes([stsd_bytes[4], stsd_bytes[5], stsd_bytes[6], stsd_bytes[7]]);
    let mut entry_offset: usize = 8;
    let max_entries = usize::try_from(entry_count).unwrap_or(0).min(4);

    for _ in 0..max_entries {
        if entry_offset >= stsd_bytes.len() || *boxes_scanned >= MAX_MEDIA_PROBE_BOXES {
            break;
        }
        *boxes_scanned += 1;
        let Some((fourcc, entry_payload_start, entry_end)) =
            parse_isobmff_box_header(stsd_bytes, entry_offset, stsd_bytes.len())
        else {
            break;
        };
        let entry_payload = &stsd_bytes[entry_payload_start..entry_end];
        if mdia.handler_type == Some(*b"vide") {
            let fps_x100 = compute_stts_fps_x100(mdia.timescale, mdia.stts_first_delta);
            let track = decode_video_sample_entry(
                fourcc,
                entry_payload,
                tkhd_dims,
                fps_x100,
                boxes_scanned,
            );
            report.push_video_track(track);
        } else if mdia.handler_type == Some(*b"soun") {
            let track = decode_audio_sample_entry(fourcc, entry_payload, boxes_scanned);
            report.push_audio_track(track);
        }
        entry_offset = entry_end;
    }
    video_fallback_dims
}

/// Scans an AVIF/HEIF `meta` container payload for `iprp -> ipco` image properties with an
/// explicit recursion-depth bound against hostile nested containers.
fn scan_meta_for_image_props(
    bytes: &[u8],
    start: usize,
    end: usize,
    depth: u8,
    boxes_scanned: &mut usize,
    props: &mut IsoImagePropsAccumulator,
) {
    if depth >= MAX_META_IMAGE_NESTING_DEPTH {
        return;
    }
    let mut offset = start;
    while offset < end && *boxes_scanned < MAX_MEDIA_PROBE_BOXES {
        *boxes_scanned += 1;
        let Some((box_type, payload_start, box_end)) = parse_isobmff_box_header(bytes, offset, end)
        else {
            break;
        };
        if &box_type == b"iprp" || &box_type == b"ipco" {
            scan_meta_for_image_props(
                bytes,
                payload_start,
                box_end,
                depth.saturating_add(1),
                boxes_scanned,
                props,
            );
        } else if &box_type == b"ispe" && box_end >= payload_start + 12 {
            let prop_width = u32::from_be_bytes([
                bytes[payload_start + 4],
                bytes[payload_start + 5],
                bytes[payload_start + 6],
                bytes[payload_start + 7],
            ]);
            let prop_height = u32::from_be_bytes([
                bytes[payload_start + 8],
                bytes[payload_start + 9],
                bytes[payload_start + 10],
                bytes[payload_start + 11],
            ]);
            if prop_width > 0 && prop_height > 0 && props.width.is_none() {
                props.width = Some(prop_width);
                props.height = Some(prop_height);
            }
        } else if &box_type == b"av1C" && box_end >= payload_start + 4 {
            props.compression = Some("AV1".to_owned());
            let high_bitdepth = (bytes[payload_start + 2] & 0x40) != 0;
            let twelve_bit = (bytes[payload_start + 2] & 0x20) != 0;
            props.bit_depth = Some(if high_bitdepth {
                if twelve_bit {
                    12
                } else {
                    10
                }
            } else {
                8
            });
        } else if &box_type == b"hvcC" && box_end >= payload_start + 17 {
            props.compression = Some("HEVC".to_owned());
            let luma_depth = (bytes[payload_start + 16] & 0x07).saturating_add(8);
            props.bit_depth = Some(luma_depth);
        } else if &box_type == b"pixi" && box_end >= payload_start + 6 && props.bit_depth.is_none()
        {
            let channel_count = bytes[payload_start + 4];
            if channel_count > 0 {
                props.bit_depth = Some(bytes[payload_start + 5]);
            }
        } else if &box_type == b"auxC" && box_end > payload_start + 4 {
            let urn = &bytes[payload_start + 4..box_end];
            if urn.windows(5).any(|window| window == b"alpha") {
                props.has_alpha = Some(true);
            }
        }
        offset = box_end;
    }
}
