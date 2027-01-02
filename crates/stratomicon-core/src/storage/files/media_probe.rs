// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Bounded off-lock streaming header prober inspecting opened media and image file descriptors
//! in `O(1)` memory without reading full media payloads.

use std::fs::File;
use std::io::{Error as IoError, Read, Seek, SeekFrom};

use stratomicon_library::{
    finalize_isobmff_media_probe, inspect_media_header_follow_up,
    parse_isobmff_box_header_streaming, probe_media_bytes, probe_media_bytes_at_offset,
    split_file_name_stem_extension, MediaProbeFollowUp, MediaProbeReport, MAX_MEDIA_PROBE_BOXES,
    MAX_MEDIA_PROBE_EBML_BYTES, MAX_MEDIA_PROBE_HEADER_BYTES, MAX_MEDIA_PROBE_MOOV_BYTES,
};

use crate::error::CoreError;

/// Maximum `ftyp` box length retained while streaming top-level `ISO BMFF` boxes (`1 KiB`).
const MAX_ISOBMFF_FTYP_BOX_BYTES: u64 = 1024;

/// Inspects an already-opened verified regular media or image file descriptor in bounded memory
/// and returns a privacy-safe [`MediaProbeReport`].
///
/// Reads at most `64 KiB` for leading container headers, or performs a single bounded follow-up
/// seek/read (`<= 2 MiB` for `EBML` / post-`ID3v2` audio, or top-level `ISO BMFF` box seeking
/// skipping `mdat` to read `moov <= 4 MiB`) so multi-gigabyte media files probe in `O(1)` RAM.
///
/// # Errors
///
/// Returns [`CoreError::Io`] when seeking or reading the leading header sample fails.
pub fn probe_opened_media_file(
    file: &mut File,
    size_bytes: u64,
    file_name: &str,
    declared_mime: &str,
) -> Result<MediaProbeReport, CoreError> {
    let (_, extension) = split_file_name_stem_extension(file_name);
    if size_bytes == 0 {
        return Ok(probe_media_bytes(&[], 0, extension, declared_mime));
    }

    let sample_limit = usize::try_from(size_bytes)
        .unwrap_or(MAX_MEDIA_PROBE_HEADER_BYTES)
        .min(MAX_MEDIA_PROBE_HEADER_BYTES);
    file.seek(SeekFrom::Start(0)).map_err(CoreError::Io)?;
    let sample = read_up_to_bytes(file, sample_limit).map_err(CoreError::Io)?;
    probe_opened_media_file_with_sample(file, &sample, size_bytes, file_name, declared_mime)
}

/// Inspects an already-opened verified regular media or image file descriptor reusing an
/// already-read leading header `sample` (`<= 64 KiB`) to avoid redundant disk reads.
///
/// # Errors
///
/// Returns [`CoreError::Io`] when any bounded follow-up seek or read fails.
pub(crate) fn probe_opened_media_file_with_sample(
    file: &mut File,
    sample: &[u8],
    size_bytes: u64,
    file_name: &str,
    declared_mime: &str,
) -> Result<MediaProbeReport, CoreError> {
    let (_, extension) = split_file_name_stem_extension(file_name);
    if size_bytes == 0 || sample.is_empty() {
        return Ok(probe_media_bytes(&[], size_bytes, extension, declared_mime));
    }

    match inspect_media_header_follow_up(sample, size_bytes) {
        MediaProbeFollowUp::None => Ok(probe_media_bytes(
            sample,
            size_bytes,
            extension,
            declared_mime,
        )),
        MediaProbeFollowUp::ReadRange { max_bytes, offset } => probe_follow_up_range(
            file,
            sample,
            offset,
            max_bytes,
            size_bytes,
            extension,
            declared_mime,
        ),
        MediaProbeFollowUp::ScanIsoBmffMoov => {
            probe_isobmff_opened_file(file, sample, size_bytes, extension, declared_mime)
        }
    }
}

/// Executes a bounded `ReadRange` follow-up (`EBML` extended header or post-`ID3v2` audio frame).
fn probe_follow_up_range(
    file: &mut File,
    sample: &[u8],
    offset: u64,
    max_bytes: usize,
    size_bytes: u64,
    extension: &str,
    declared_mime: &str,
) -> Result<MediaProbeReport, CoreError> {
    let hard_cap = MAX_MEDIA_PROBE_EBML_BYTES.max(MAX_MEDIA_PROBE_HEADER_BYTES);
    let remaining = size_bytes.saturating_sub(offset);
    let read_limit = usize::try_from(remaining)
        .unwrap_or(hard_cap)
        .min(max_bytes)
        .min(hard_cap);
    if read_limit == 0 {
        return Ok(probe_media_bytes(
            sample,
            size_bytes,
            extension,
            declared_mime,
        ));
    }

    file.seek(SeekFrom::Start(offset)).map_err(CoreError::Io)?;
    let range_bytes = read_up_to_bytes(file, read_limit).map_err(CoreError::Io)?;
    if range_bytes.is_empty() && offset == 0 {
        return Ok(probe_media_bytes(
            sample,
            size_bytes,
            extension,
            declared_mime,
        ));
    }
    Ok(probe_media_bytes_at_offset(
        &range_bytes,
        offset,
        size_bytes,
        extension,
        declared_mime,
    ))
}

/// Seeks across top-level `ISO BMFF` boxes skipping `mdat` media payloads until locating `ftyp`
/// and a bounded `moov` atom (`<= 4 MiB`), reusing `sample` bytes when boxes fall within the
/// initial `64 KiB` read.
fn probe_isobmff_opened_file(
    file: &mut File,
    sample: &[u8],
    size_bytes: u64,
    extension: &str,
    declared_mime: &str,
) -> Result<MediaProbeReport, CoreError> {
    let max_moov_u64 = u64::try_from(MAX_MEDIA_PROBE_MOOV_BYTES).unwrap_or(u64::MAX);
    let sample_len_u64 = u64::try_from(sample.len()).unwrap_or(u64::MAX);
    let mut offset: u64 = 0;
    let mut header_buf = [0_u8; 16];
    let mut boxes_scanned: usize = 0;
    let mut saw_mdat = false;
    let mut ftyp_bytes: Option<Vec<u8>> = None;
    let mut moov_payload: Option<Vec<u8>> = None;
    let mut moov_placement: Option<&'static str> = None;
    let mut moov_issue: Option<&'static str> = None;

    while offset.saturating_add(8) <= size_bytes && boxes_scanned < MAX_MEDIA_PROBE_BOXES {
        boxes_scanned += 1;
        let remaining = size_bytes.saturating_sub(offset);
        let header_read_len = usize::try_from(remaining).unwrap_or(16).min(16);
        let Some(header_slice) = read_isobmff_box_header_bytes(
            file,
            sample,
            sample_len_u64,
            offset,
            header_read_len,
            &mut header_buf,
        )?
        else {
            moov_issue = Some("truncated_header");
            break;
        };

        let Some(step) = parse_isobmff_box_header_streaming(header_slice, remaining) else {
            moov_issue = Some("truncated_header");
            break;
        };
        let Ok(header_len_u64) = u64::try_from(step.header_len) else {
            moov_issue = Some("truncated_header");
            break;
        };
        let Some(payload_start) = offset.checked_add(header_len_u64) else {
            moov_issue = Some("truncated_header");
            break;
        };
        let Some(next_offset) = payload_start.checked_add(step.payload_len) else {
            moov_issue = Some("truncated_header");
            break;
        };
        if next_offset <= offset || next_offset > size_bytes {
            moov_issue = Some("truncated_header");
            break;
        }

        if &step.box_type == b"ftyp" && ftyp_bytes.is_none() {
            let total_box_len = next_offset.saturating_sub(offset);
            if total_box_len <= MAX_ISOBMFF_FTYP_BOX_BYTES {
                ftyp_bytes = read_box_span(
                    file,
                    sample,
                    sample_len_u64,
                    offset,
                    usize::try_from(total_box_len).unwrap_or(0),
                )?;
            }
        } else if &step.box_type == b"mdat" {
            saw_mdat = true;
        } else if &step.box_type == b"moov" {
            moov_placement = Some(if saw_mdat { "eof" } else { "faststart" });
            if step.payload_len == 0 {
                moov_issue = Some("truncated_header");
            } else if step.payload_len > max_moov_u64 {
                moov_issue = Some("moov_too_large");
            } else {
                let expected_len = usize::try_from(step.payload_len).unwrap_or(0);
                let payload =
                    read_box_span(file, sample, sample_len_u64, payload_start, expected_len)?;
                if payload
                    .as_ref()
                    .is_some_and(|buf| buf.len() == expected_len)
                {
                    moov_payload = payload;
                } else {
                    moov_issue = Some("truncated_header");
                }
            }
            break;
        }

        offset = next_offset;
    }

    if moov_payload.is_none() && moov_issue.is_none() {
        moov_issue = Some(if boxes_scanned >= MAX_MEDIA_PROBE_BOXES {
            "box_limit_exceeded"
        } else {
            "missing_moov"
        });
    }

    Ok(finalize_isobmff_media_probe(
        ftyp_bytes.as_deref(),
        moov_payload.as_deref(),
        moov_placement,
        moov_issue,
        size_bytes,
        extension,
        declared_mime,
    ))
}

/// Reads an exact bounded byte span from `sample` when covered, or seeks and reads from `file`.
fn read_box_span(
    file: &mut File,
    sample: &[u8],
    sample_len_u64: u64,
    start: u64,
    length: usize,
) -> Result<Option<Vec<u8>>, CoreError> {
    if length == 0 {
        return Ok(Some(Vec::new()));
    }
    let length_u64 = u64::try_from(length).unwrap_or(u64::MAX);
    if let Some(end) = start.checked_add(length_u64) {
        if end <= sample_len_u64 {
            if let (Ok(start_idx), Ok(end_idx)) = (usize::try_from(start), usize::try_from(end)) {
                if let Some(slice) = sample.get(start_idx..end_idx) {
                    return Ok(Some(slice.to_vec()));
                }
            }
        }
    }
    file.seek(SeekFrom::Start(start)).map_err(CoreError::Io)?;
    let bytes = read_up_to_bytes(file, length).map_err(CoreError::Io)?;
    if bytes.is_empty() {
        Ok(None)
    } else {
        Ok(Some(bytes))
    }
}

/// Reads `header_len` (`8..=16`) leading `ISO BMFF` box header bytes from `sample` or `file`.
fn read_isobmff_box_header_bytes<'a>(
    file: &mut File,
    sample: &'a [u8],
    sample_len_u64: u64,
    offset: u64,
    header_len: usize,
    scratch: &'a mut [u8; 16],
) -> Result<Option<&'a [u8]>, CoreError> {
    let header_len_u64 = u64::try_from(header_len).unwrap_or(16);
    if let Some(end) = offset.checked_add(header_len_u64) {
        if end <= sample_len_u64 {
            if let (Ok(start_idx), Ok(end_idx)) = (usize::try_from(offset), usize::try_from(end)) {
                return Ok(sample.get(start_idx..end_idx));
            }
        }
    }
    file.seek(SeekFrom::Start(offset)).map_err(CoreError::Io)?;
    let mut filled: usize = 0;
    while filled < header_len {
        let Some(target) = scratch.get_mut(filled..header_len) else {
            break;
        };
        match file.read(target) {
            Ok(0) => return Ok(None),
            Ok(count) => filled = filled.saturating_add(count),
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => {}
            Err(error) => return Err(CoreError::Io(error)),
        }
    }
    Ok(scratch.get(..header_len))
}

/// Reads up to `limit` bytes from `file` without failing on short EOF reads.
fn read_up_to_bytes(file: &mut File, limit: usize) -> Result<Vec<u8>, IoError> {
    if limit == 0 {
        return Ok(Vec::new());
    }
    let mut output = Vec::with_capacity(limit.min(MAX_MEDIA_PROBE_HEADER_BYTES));
    file.by_ref()
        .take(u64::try_from(limit).unwrap_or(u64::MAX))
        .read_to_end(&mut output)?;
    Ok(output)
}

#[cfg(test)]
mod tests {
    use std::fs::{self, OpenOptions};
    use std::process;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    use stratomicon_library::MediaProbeKind;

    use super::*;

    static PROBE_TEST_SEQ: AtomicU64 = AtomicU64::new(0);

    fn temp_probe_file(extension: &str, bytes: &[u8]) -> (std::path::PathBuf, File, u64) {
        let seq = PROBE_TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let path = std::env::temp_dir().join(format!(
            "stratomicon-media-probe-{}-{nanos}-{seq}{extension}",
            process::id()
        ));
        fs::write(&path, bytes).expect("write probe fixture");
        let file = OpenOptions::new()
            .read(true)
            .open(&path)
            .expect("open fixture");
        let size = u64::try_from(bytes.len()).expect("fixture len");
        (path, file, size)
    }

    fn isobmff_box(box_type: [u8; 4], payload: &[u8]) -> Vec<u8> {
        let size = u32::try_from(8 + payload.len()).expect("box size");
        let mut out = Vec::with_capacity(8 + payload.len());
        out.extend_from_slice(&size.to_be_bytes());
        out.extend_from_slice(&box_type);
        out.extend_from_slice(payload);
        out
    }

    #[test]
    fn probe_opened_media_file_skips_large_mdat_and_reads_eof_moov_in_o1_memory() {
        let ftyp = isobmff_box(*b"ftyp", b"isom\x00\x00\x02\x00isommp42");
        // 128 KiB mdat (> 64 KiB initial header sample) so ScanIsoBmffMoov must seek past mdat.
        let mdat = isobmff_box(*b"mdat", &vec![0_u8; 128 * 1024]);

        // Minimal moov with mvhd (5000ms) + audio trak (ac-3, 6ch, 48kHz).
        let mut mvhd = vec![0_u8; 20];
        mvhd[12..16].copy_from_slice(&1000_u32.to_be_bytes());
        mvhd[16..20].copy_from_slice(&5000_u32.to_be_bytes());

        let mut ac3_entry = vec![0_u8; 28];
        ac3_entry[16..18].copy_from_slice(&6_u16.to_be_bytes());
        ac3_entry[18..20].copy_from_slice(&16_u16.to_be_bytes());
        ac3_entry[24..26].copy_from_slice(&48_000_u16.to_be_bytes());
        let mut audio_stsd = vec![0, 0, 0, 0, 0, 0, 0, 1];
        audio_stsd.extend_from_slice(&isobmff_box(*b"ac-3", &ac3_entry));
        let audio_stbl = isobmff_box(*b"stbl", &isobmff_box(*b"stsd", &audio_stsd));
        let audio_minf = isobmff_box(*b"minf", &audio_stbl);
        let mut audio_hdlr = vec![0_u8; 8];
        audio_hdlr.extend_from_slice(b"soun");
        let mut audio_mdia = Vec::new();
        audio_mdia.extend_from_slice(&isobmff_box(*b"hdlr", &audio_hdlr));
        audio_mdia.extend_from_slice(&audio_minf);
        let audio_trak = isobmff_box(*b"trak", &isobmff_box(*b"mdia", &audio_mdia));

        let mut moov_body = Vec::new();
        moov_body.extend_from_slice(&isobmff_box(*b"mvhd", &mvhd));
        moov_body.extend_from_slice(&audio_trak);
        let moov = isobmff_box(*b"moov", &moov_body);

        let mut full = Vec::new();
        full.extend_from_slice(&ftyp);
        full.extend_from_slice(&mdat);
        full.extend_from_slice(&moov);

        let (path, mut file, size) = temp_probe_file(".mp4", &full);
        let report = probe_opened_media_file(&mut file, size, "movie.mp4", "video/mp4")
            .expect("probe streaming EOF moov");
        let _ = fs::remove_file(&path);

        assert_eq!(report.container, "mp4");
        assert_eq!(report.container_brand.as_deref(), Some("isom"));
        assert_eq!(report.moov_placement.as_deref(), Some("eof"));
        assert_eq!(report.duration_ms, Some(5000));
        assert_eq!(report.audio_tracks.len(), 1);
        assert_eq!(report.audio_tracks[0].codec_name, "AC-3");
        assert_eq!(report.audio_tracks[0].channels, Some(6));
        assert_eq!(report.audio_tracks[0].sample_rate_hz, Some(48_000));
        assert!(
            report.issues.is_empty(),
            "unexpected issues: {:?}",
            report.issues
        );
    }

    #[test]
    fn probe_opened_media_file_flags_missing_and_oversized_moov_and_large_id3v2_mp3() {
        let ftyp = isobmff_box(*b"ftyp", b"isom\x00\x00\x02\x00isom");
        let mdat = isobmff_box(*b"mdat", &vec![0_u8; 70 * 1024]);
        let mut missing_moov_bytes = Vec::new();
        missing_moov_bytes.extend_from_slice(&ftyp);
        missing_moov_bytes.extend_from_slice(&mdat);
        let (path_missing, mut file_missing, size_missing) =
            temp_probe_file(".mp4", &missing_moov_bytes);
        let missing_report =
            probe_opened_media_file(&mut file_missing, size_missing, "broken.mp4", "video/mp4")
                .expect("probe missing moov");
        let _ = fs::remove_file(&path_missing);
        assert!(
            missing_report
                .issues
                .iter()
                .any(|code| code == "missing_moov"),
            "expected missing_moov issue: {:?}",
            missing_report.issues
        );

        // Large ID3v2 (> 64 KiB) followed by two valid MPEG-1 Layer III 128 kbps 44.1 kHz stereo frames.
        let id3_payload_len: usize = 80 * 1024;
        let mut mp3_bytes = Vec::with_capacity(10 + id3_payload_len + 836);
        mp3_bytes.extend_from_slice(b"ID3");
        mp3_bytes.extend_from_slice(&[3, 0, 0]);
        let s0 = u8::try_from((id3_payload_len >> 21) & 0x7F).expect("s0");
        let s1 = u8::try_from((id3_payload_len >> 14) & 0x7F).expect("s1");
        let s2 = u8::try_from((id3_payload_len >> 7) & 0x7F).expect("s2");
        let s3 = u8::try_from(id3_payload_len & 0x7F).expect("s3");
        mp3_bytes.extend_from_slice(&[s0, s1, s2, s3]);
        mp3_bytes.resize(10 + id3_payload_len, 0);
        // Frame 1 & Frame 2: 0xFF 0xFB 0x90 0x00 -> MPEG1 Layer3, 128 kbps, 44100 Hz, Stereo, frame_len=417.
        for _ in 0..2 {
            let start = mp3_bytes.len();
            mp3_bytes.extend_from_slice(&[0xFF, 0xFB, 0x90, 0x00]);
            mp3_bytes.resize(start + 417, 0);
        }
        let (path_mp3, mut file_mp3, size_mp3) = temp_probe_file(".mp3", &mp3_bytes);
        let mp3_report = probe_opened_media_file(&mut file_mp3, size_mp3, "song.mp3", "audio/mpeg")
            .expect("probe large-id3 mp3");
        let _ = fs::remove_file(&path_mp3);
        assert_eq!(mp3_report.container, "mp3");
        assert_eq!(mp3_report.media_kind, MediaProbeKind::Audio);
        assert_eq!(mp3_report.audio_tracks.len(), 1);
        assert_eq!(mp3_report.audio_tracks[0].codec_name, "MP3");
        assert_eq!(mp3_report.audio_tracks[0].sample_rate_hz, Some(44_100));
        assert_eq!(mp3_report.audio_tracks[0].channels, Some(2));
    }

    #[test]
    fn probe_opened_media_file_reads_large_asf_wmv_header_beyond_initial_64k_sample() {
        // Place a 70 KiB padding object inside the ASF Header Object before stream properties
        // so probing must issue a bounded ReadRange follow-up beyond the initial 64 KiB sample.
        let mut padding_obj = Vec::with_capacity(24 + 70 * 1024);
        padding_obj.extend_from_slice(&[
            0x74, 0xD4, 0x06, 0x18, 0xDF, 0xCA, 0x09, 0x45, 0xA4, 0xBA, 0x9A, 0xAB, 0xCB, 0x96,
            0xAA, 0xE8,
        ]);
        padding_obj.extend_from_slice(&(24_u64 + 70 * 1024).to_le_bytes());
        padding_obj.resize(24 + 70 * 1024, 0);

        let mut video_ts = vec![0_u8; 51];
        video_ts[0..4].copy_from_slice(&854_u32.to_le_bytes());
        video_ts[4..8].copy_from_slice(&480_u32.to_le_bytes());
        video_ts[8] = 0x02;
        video_ts[9..11].copy_from_slice(&40_u16.to_le_bytes());
        video_ts[11..15].copy_from_slice(&40_u32.to_le_bytes());
        video_ts[15..19].copy_from_slice(&854_u32.to_le_bytes());
        video_ts[19..23].copy_from_slice(&480_u32.to_le_bytes());
        video_ts[27..31].copy_from_slice(b"WMV2");
        let mut stream_payload = vec![0_u8; 54];
        stream_payload[0..16].copy_from_slice(&[
            0xC0, 0xEF, 0x19, 0xBC, 0x4D, 0x5B, 0xCF, 0x11, 0xA8, 0xFD, 0x00, 0x80, 0x5F, 0x5C,
            0x44, 0x2B,
        ]);
        let ts_len = u32::try_from(video_ts.len()).expect("video type-specific length");
        stream_payload[40..44].copy_from_slice(&ts_len.to_le_bytes());
        stream_payload[48..50].copy_from_slice(&1_u16.to_le_bytes());
        stream_payload.extend_from_slice(&video_ts);
        let mut video_stream = Vec::new();
        video_stream.extend_from_slice(&[
            0x91, 0x07, 0xDC, 0xB7, 0xB7, 0xA9, 0xCF, 0x11, 0x8E, 0xE6, 0x00, 0xC0, 0x0C, 0x20,
            0x53, 0x65,
        ]);
        let stream_obj_len = u64::try_from(24 + stream_payload.len()).expect("stream object len");
        video_stream.extend_from_slice(&stream_obj_len.to_le_bytes());
        video_stream.extend_from_slice(&stream_payload);

        let header_size = 30 + padding_obj.len() + video_stream.len();
        let header_size_u64 = u64::try_from(header_size).expect("header size");
        let mut wmv = Vec::with_capacity(header_size + 64);
        wmv.extend_from_slice(&[
            0x30, 0x26, 0xB2, 0x75, 0x8E, 0x66, 0xCF, 0x11, 0xA6, 0xD9, 0x00, 0xAA, 0x00, 0x62,
            0xCE, 0x6C,
        ]);
        wmv.extend_from_slice(&header_size_u64.to_le_bytes());
        wmv.extend_from_slice(&2_u32.to_le_bytes());
        wmv.push(0x01);
        wmv.push(0x02);
        wmv.extend_from_slice(&padding_obj);
        wmv.extend_from_slice(&video_stream);
        wmv.extend_from_slice(&[0_u8; 64]);

        let (path, mut file, size) = temp_probe_file(".wmv", &wmv);
        let report = probe_opened_media_file(&mut file, size, "legacy.wmv", "video/x-ms-wmv")
            .expect("probe large-header wmv");
        let _ = fs::remove_file(&path);

        assert_eq!(report.container, "asf");
        assert_eq!(report.media_kind, MediaProbeKind::Video);
        assert_eq!(report.detected_mime.as_deref(), Some("video/x-ms-wmv"));
        assert_eq!(report.video_tracks.len(), 1);
        assert_eq!(report.video_tracks[0].codec_id, "WMV2");
        assert_eq!(report.video_tracks[0].codec_name, "WMV2");
        assert_eq!(report.video_tracks[0].width, Some(854));
        assert_eq!(report.video_tracks[0].height, Some(480));
    }

    #[test]
    fn probe_opened_media_file_handles_large_avi_realmedia_and_mpeg_headers() {
        // 1. AVI with > 64 KiB JUNK chunk before LIST hdrl requires bounded ReadRange follow-up.
        let mut avih = vec![0_u8; 40];
        avih[0..4].copy_from_slice(&40_000_u32.to_le_bytes());
        avih[16..20].copy_from_slice(&50_u32.to_le_bytes());
        avih[32..36].copy_from_slice(&640_u32.to_le_bytes());
        avih[36..40].copy_from_slice(&480_u32.to_le_bytes());
        let mut stream_header = vec![0_u8; 28];
        stream_header[0..4].copy_from_slice(b"vids");
        stream_header[4..8].copy_from_slice(b"DIVX");
        let mut stream_list = Vec::from(&b"strlstrh"[..]);
        stream_list.extend_from_slice(&28_u32.to_le_bytes());
        stream_list.extend_from_slice(&stream_header);
        let mut hdrl = Vec::from(&b"hdrlavih"[..]);
        hdrl.extend_from_slice(&40_u32.to_le_bytes());
        hdrl.extend_from_slice(&avih);
        hdrl.extend_from_slice(b"LIST");
        hdrl.extend_from_slice(
            &u32::try_from(stream_list.len())
                .expect("stream_list len")
                .to_le_bytes(),
        );
        hdrl.extend_from_slice(&stream_list);

        let junk_len: usize = 72 * 1024;
        let mut avi = Vec::with_capacity(12 + 8 + junk_len + 8 + hdrl.len());
        avi.extend_from_slice(b"RIFF");
        avi.extend_from_slice(
            &u32::try_from(4 + 8 + junk_len + 8 + hdrl.len())
                .expect("riff len")
                .to_le_bytes(),
        );
        avi.extend_from_slice(b"AVI ");
        avi.extend_from_slice(b"JUNK");
        avi.extend_from_slice(&u32::try_from(junk_len).expect("junk len").to_le_bytes());
        avi.resize(avi.len() + junk_len, 0);
        avi.extend_from_slice(b"LIST");
        avi.extend_from_slice(&u32::try_from(hdrl.len()).expect("hdrl len").to_le_bytes());
        avi.extend_from_slice(&hdrl);
        let (avi_path, mut avi_file, avi_size) = temp_probe_file(".avi", &avi);
        let avi_report =
            probe_opened_media_file(&mut avi_file, avi_size, "legacy.avi", "video/x-msvideo")
                .expect("probe large-junk avi");
        let _ = fs::remove_file(&avi_path);
        assert_eq!(avi_report.container, "avi");
        assert_eq!(avi_report.video_tracks.len(), 1);
        assert_eq!(avi_report.video_tracks[0].codec_name, "MPEG-4");
        assert_eq!(avi_report.video_tracks[0].width, Some(640));

        // 2. RealMedia (.rm) with > 64 KiB CONT chunk before MDPR requires bounded ReadRange follow-up.
        let cont_payload_len: usize = 70 * 1024;
        let mut vido = vec![0_u8; 26];
        vido[0..4].copy_from_slice(&26_u32.to_be_bytes());
        vido[4..8].copy_from_slice(b"VIDO");
        vido[8..12].copy_from_slice(b"RV40");
        vido[12..14].copy_from_slice(&320_u16.to_be_bytes());
        vido[14..16].copy_from_slice(&240_u16.to_be_bytes());
        let mut mdpr = vec![0_u8; 30];
        mdpr.push(0);
        let mime_bytes = b"video/x-pn-realvideo";
        mdpr.push(u8::try_from(mime_bytes.len()).expect("mime len"));
        mdpr.extend_from_slice(mime_bytes);
        mdpr.extend_from_slice(&u32::try_from(vido.len()).expect("vido len").to_be_bytes());
        mdpr.extend_from_slice(&vido);
        let mdpr_chunk_len = 10 + mdpr.len();
        let data_offset = 18 + 50 + (10 + cont_payload_len) + mdpr_chunk_len;
        let mut prop = vec![0_u8; 40];
        prop[24..28].copy_from_slice(&12_000_u32.to_be_bytes());
        prop[36..40].copy_from_slice(
            &u32::try_from(data_offset)
                .expect("data offset")
                .to_be_bytes(),
        );

        let mut rm = Vec::with_capacity(data_offset + 32);
        rm.extend_from_slice(&[
            b'.', b'R', b'M', b'F', 0, 0, 0, 18, 0, 0, 0, 0, 0, 0, 0, 0, 0, 4,
        ]);
        rm.extend_from_slice(b"PROP");
        rm.extend_from_slice(&50_u32.to_be_bytes());
        rm.extend_from_slice(&0_u16.to_be_bytes());
        rm.extend_from_slice(&prop);
        rm.extend_from_slice(b"CONT");
        rm.extend_from_slice(
            &u32::try_from(10 + cont_payload_len)
                .expect("cont len")
                .to_be_bytes(),
        );
        rm.extend_from_slice(&0_u16.to_be_bytes());
        rm.resize(rm.len() + cont_payload_len, 0);
        rm.extend_from_slice(b"MDPR");
        rm.extend_from_slice(
            &u32::try_from(mdpr_chunk_len)
                .expect("mdpr len")
                .to_be_bytes(),
        );
        rm.extend_from_slice(&0_u16.to_be_bytes());
        rm.extend_from_slice(&mdpr);
        rm.extend_from_slice(b"DATA");
        rm.extend_from_slice(&18_u32.to_be_bytes());
        rm.extend_from_slice(&[0_u8; 10]);

        let (rm_path, mut rm_file, rm_size) = temp_probe_file(".rm", &rm);
        let rm_report = probe_opened_media_file(
            &mut rm_file,
            rm_size,
            "legacy.rm",
            "application/vnd.rn-realmedia",
        )
        .expect("probe large-header rm");
        let _ = fs::remove_file(&rm_path);
        assert_eq!(rm_report.container, "realmedia");
        assert_eq!(rm_report.duration_ms, Some(12_000));
        assert_eq!(rm_report.video_tracks.len(), 1);
        assert_eq!(rm_report.video_tracks[0].codec_name, "RealVideo 4");
        assert_eq!(rm_report.video_tracks[0].width, Some(320));
        assert_eq!(rm_report.video_tracks[0].height, Some(240));
    }
}
