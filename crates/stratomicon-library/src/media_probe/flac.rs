// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure header inspection for native `FLAC` (`fLaC`) streams and reusable `STREAMINFO` decoding
//! shared by `Ogg FLAC` and `ISO BMFF` (`dfLa`) containers.

use crate::media_probe::types::{
    compute_bitrate_kbps, MediaProbeAudioTrack, MediaProbeKind, MediaProbeReport,
};

/// Canonical 4-byte native FLAC file signature (`"fLaC"`).
pub(crate) const FLAC_MAGIC: [u8; 4] = *b"fLaC";

/// Decoded FLAC `STREAMINFO` block parameters.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct FlacStreamInfo {
    pub(crate) bit_depth: u16,
    pub(crate) channels: u16,
    pub(crate) duration_ms: Option<u64>,
    pub(crate) sample_rate_hz: u32,
}

/// Decodes a 34-byte FLAC `STREAMINFO` payload into sample rate, channels, bit depth, and duration.
#[must_use]
pub(crate) fn parse_flac_streaminfo(payload: &[u8]) -> Option<FlacStreamInfo> {
    if payload.len() < 18 {
        return None;
    }
    // Bytes 10..18 pack: 20-bit sample_rate, 3-bit (channels - 1), 5-bit (bps - 1), 36-bit total_samples.
    let sample_rate_hz = (u32::from(payload[10]) << 12)
        | (u32::from(payload[11]) << 4)
        | (u32::from(payload[12]) >> 4);
    if sample_rate_hz == 0 {
        return None;
    }
    let channels = u16::from((payload[12] >> 1) & 0x07) + 1;
    let bit_depth = u16::from(((payload[12] & 0x01) << 4) | (payload[13] >> 4)) + 1;
    let total_samples = (u64::from(payload[13] & 0x0F) << 32)
        | (u64::from(payload[14]) << 24)
        | (u64::from(payload[15]) << 16)
        | (u64::from(payload[16]) << 8)
        | u64::from(payload[17]);

    let duration_ms = if total_samples > 0 {
        let rate_u128 = u128::from(sample_rate_hz);
        u128::from(total_samples)
            .checked_mul(1_000)
            .and_then(|scaled| scaled.checked_add(rate_u128 / 2))
            .map(|rounded| rounded / rate_u128)
            .and_then(|ms| u64::try_from(ms).ok())
            .filter(|&ms| ms > 0)
    } else {
        None
    };

    Some(FlacStreamInfo {
        bit_depth,
        channels,
        duration_ms,
        sample_rate_hz,
    })
}

/// Inspects a leading native `FLAC` (`fLaC`) buffer and populates `report`.
pub(crate) fn probe_flac_bytes(bytes: &[u8], report: &mut MediaProbeReport) {
    report.set_container("flac");
    report.detected_mime = Some("audio/flac".to_owned());
    report.media_kind = MediaProbeKind::Audio;

    if bytes.len() < 8 {
        report.push_issue("truncated_header");
        return;
    }
    let block_header = bytes[4];
    let block_type = block_header & 0x7F;
    let block_length =
        (usize::from(bytes[5]) << 16) | (usize::from(bytes[6]) << 8) | usize::from(bytes[7]);
    if block_type != 0 || block_length < 34 {
        report.push_issue("corrupt_container_structure");
        return;
    }
    let Some(streaminfo_slice) = bytes.get(8..8 + 34) else {
        report.push_issue("truncated_header");
        return;
    };
    let Some(info) = parse_flac_streaminfo(streaminfo_slice) else {
        report.push_issue("corrupt_container_structure");
        return;
    };
    report.duration_ms = info.duration_ms;
    report.bitrate_kbps = info
        .duration_ms
        .and_then(|duration_ms| compute_bitrate_kbps(report.size_bytes, duration_ms));
    report.push_audio_track(MediaProbeAudioTrack {
        bit_depth: Some(info.bit_depth),
        bitrate_kbps: report.bitrate_kbps,
        channels: Some(info.channels),
        codec_id: "flac".to_owned(),
        codec_name: "FLAC".to_owned(),
        codec_rfc6381: Some("flac".to_owned()),
        sample_rate_hz: Some(info.sample_rate_hz),
    });
}
