// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Shared wire DTOs for bounded media and image container header probe reports.

use serde::Serialize;
use stratomicon_core::{
    MediaProbeAudioTrack, MediaProbeImageInfo, MediaProbeReport, MediaProbeVideoTrack,
};

/// Serializable technical metadata for one audio stream inside a probed media container.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaProbeAudioTrackDto {
    /// Audio sample bit depth when declared by the container or codec header.
    pub bit_depth: Option<u16>,
    /// Nominal or average audio stream bitrate in kilobits per second.
    pub bitrate_kbps: Option<u32>,
    /// Audio channel count (for example `1` mono, `2` stereo, `6` 5.1 surround).
    pub channels: Option<u16>,
    /// Raw container codec identifier (for example `mp4a.40.2`, `ac-3`, `A_OPUS`).
    pub codec_id: String,
    /// Human-readable codec name (for example `AAC-LC`, `AC-3`, `Opus`, `FLAC`).
    pub codec_name: String,
    /// Optional RFC 6381 codec parameter string for browser capability checks.
    pub codec_rfc6381: Option<String>,
    /// Audio sample rate in Hertz (for example `44100` or `48000`).
    pub sample_rate_hz: Option<u32>,
}

impl From<MediaProbeAudioTrack> for MediaProbeAudioTrackDto {
    fn from(track: MediaProbeAudioTrack) -> Self {
        Self {
            bit_depth: track.bit_depth,
            bitrate_kbps: track.bitrate_kbps,
            channels: track.channels,
            codec_id: track.codec_id,
            codec_name: track.codec_name,
            codec_rfc6381: track.codec_rfc6381,
            sample_rate_hz: track.sample_rate_hz,
        }
    }
}

/// Serializable header-only technical metadata for a probed raster or vector image container.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaProbeImageInfoDto {
    /// True when the image carries multiple animation frames (`GIF`, `APNG`, `WebP`, `AVIS`).
    pub animated: bool,
    /// Per-channel or pixel bit depth when declared by the header.
    pub bit_depth: Option<u8>,
    /// Color model label (for example `RGB`, `RGBA`, `Grayscale`, `Indexed`, `YCbCr`, `Vector`).
    pub color_space: Option<String>,
    /// Compression or coding method label (for example `Deflate`, `Baseline JPEG`, `VP8L Lossless`).
    pub compression: Option<String>,
    /// Canonical lowercase detected image format (`png`, `jpeg`, `webp`, `gif`, `bmp`, `avif`, `heif`, `ico`, `svg`).
    pub format: String,
    /// Frame or icon entry count hint when known from headers.
    pub frame_count_hint: Option<u32>,
    /// Whether an alpha channel or transparency mask is declared by the header.
    pub has_alpha: Option<bool>,
    /// Natural image height in pixels, when declared.
    pub height: Option<u32>,
    /// Natural image width in pixels, when declared.
    pub width: Option<u32>,
}

impl From<MediaProbeImageInfo> for MediaProbeImageInfoDto {
    fn from(info: MediaProbeImageInfo) -> Self {
        Self {
            animated: info.animated,
            bit_depth: info.bit_depth,
            color_space: info.color_space,
            compression: info.compression,
            format: info.format,
            frame_count_hint: info.frame_count_hint,
            has_alpha: info.has_alpha,
            height: info.height,
            width: info.width,
        }
    }
}

/// Serializable privacy-safe media and image container header probe report.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaProbeReportDto {
    /// Discovered audio tracks in container order.
    pub audio_tracks: Vec<MediaProbeAudioTrackDto>,
    /// Overall estimated or declared media bitrate in kilobits per second.
    pub bitrate_kbps: Option<u32>,
    /// Canonical lowercase detected container format (`mp4`, `webm`, `matroska`, `png`, etc.).
    pub container: String,
    /// Optional container brand or doctype (for example `isom`, `mp42`, `qt`, `webm`).
    pub container_brand: Option<String>,
    /// Extension-derived or caller-declared MIME type string.
    pub declared_mime: String,
    /// Detected MIME type inferred from actual container headers and tracks.
    pub detected_mime: Option<String>,
    /// Container playback duration in milliseconds, when declared or computable.
    pub duration_ms: Option<u64>,
    /// Normalized lowercase dot-prefixed file extension (or empty string when absent).
    pub extension: String,
    /// True when the detected container family contradicts the declared file extension.
    pub extension_mismatch: bool,
    /// Image-specific technical metadata when `media_kind == "image"`.
    pub image: Option<MediaProbeImageInfoDto>,
    /// Bounded static structural/integrity issue codes (`empty_file`, `missing_moov`, etc.).
    pub issues: Vec<String>,
    /// Effective media classification (`"video"`, `"audio"`, `"image"`, or `"unknown"`).
    pub media_kind: &'static str,
    /// `ISO BMFF` `moov` atom placement (`"faststart"` or `"eof"`), when applicable.
    pub moov_placement: Option<String>,
    /// Total on-disk file byte length.
    pub size_bytes: u64,
    /// Count of subtitle/text tracks declared in the container header.
    pub subtitle_track_count: usize,
    /// Discovered video tracks in container order.
    pub video_tracks: Vec<MediaProbeVideoTrackDto>,
}

impl From<MediaProbeReport> for MediaProbeReportDto {
    fn from(report: MediaProbeReport) -> Self {
        Self {
            audio_tracks: report
                .audio_tracks
                .into_iter()
                .map(MediaProbeAudioTrackDto::from)
                .collect(),
            bitrate_kbps: report.bitrate_kbps,
            container: report.container,
            container_brand: report.container_brand,
            declared_mime: report.declared_mime,
            detected_mime: report.detected_mime,
            duration_ms: report.duration_ms,
            extension: report.extension,
            extension_mismatch: report.extension_mismatch,
            image: report.image.map(MediaProbeImageInfoDto::from),
            issues: report.issues,
            media_kind: report.media_kind.as_str(),
            moov_placement: report.moov_placement,
            size_bytes: report.size_bytes,
            subtitle_track_count: report.subtitle_track_count,
            video_tracks: report
                .video_tracks
                .into_iter()
                .map(MediaProbeVideoTrackDto::from)
                .collect(),
        }
    }
}

/// Serializable technical metadata for one video stream inside a probed media container.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaProbeVideoTrackDto {
    /// Raw container codec identifier (for example `avc1.640028`, `hvc1`, `V_VP9`).
    pub codec_id: String,
    /// Human-readable codec name (for example `H.264`, `HEVC`, `VP9`, `AV1`).
    pub codec_name: String,
    /// Optional RFC 6381 codec parameter string for browser capability checks.
    pub codec_rfc6381: Option<String>,
    /// Frame rate scaled by `100` (for example `2997` for `29.97 fps`).
    pub fps_x100: Option<u32>,
    /// Natural video frame height in pixels, when declared.
    pub height: Option<u32>,
    /// Natural video frame width in pixels, when declared.
    pub width: Option<u32>,
}

impl From<MediaProbeVideoTrack> for MediaProbeVideoTrackDto {
    fn from(track: MediaProbeVideoTrack) -> Self {
        Self {
            codec_id: track.codec_id,
            codec_name: track.codec_name,
            codec_rfc6381: track.codec_rfc6381,
            fps_x100: track.fps_x100,
            height: track.height,
            width: track.width,
        }
    }
}

#[cfg(test)]
mod tests {
    use stratomicon_core::MediaProbeKind;

    use super::*;

    #[test]
    fn media_probe_report_dto_serializes_camel_case_wire_contract() {
        let mut report = MediaProbeReport::new(4096, ".mp4", "video/mp4");
        report.container = "mp4".to_owned();
        report.container_brand = Some("isom".to_owned());
        report.detected_mime = Some("video/mp4".to_owned());
        report.duration_ms = Some(12_000);
        report.bitrate_kbps = Some(256);
        report.media_kind = MediaProbeKind::Video;
        report.moov_placement = Some("faststart".to_owned());
        report.subtitle_track_count = 1;
        report.push_video_track(MediaProbeVideoTrack {
            codec_id: "avc1".to_owned(),
            codec_name: "H.264".to_owned(),
            codec_rfc6381: Some("avc1.640028".to_owned()),
            fps_x100: Some(3000),
            height: Some(1080),
            width: Some(1920),
        });
        report.push_audio_track(MediaProbeAudioTrack {
            bit_depth: None,
            bitrate_kbps: Some(128),
            channels: Some(2),
            codec_id: "mp4a.40.2".to_owned(),
            codec_name: "AAC-LC".to_owned(),
            codec_rfc6381: Some("mp4a.40.2".to_owned()),
            sample_rate_hz: Some(48_000),
        });
        let dto = MediaProbeReportDto::from(report);
        let value = serde_json::to_value(&dto).expect("serialize MediaProbeReportDto");
        assert_eq!(value["mediaKind"], "video");
        assert_eq!(value["containerBrand"], "isom");
        assert_eq!(value["moovPlacement"], "faststart");
        assert_eq!(value["subtitleTrackCount"], 1);
        assert_eq!(value["videoTracks"][0]["codecRfc6381"], "avc1.640028");
        assert_eq!(value["videoTracks"][0]["fpsX100"], 3000);
        assert_eq!(value["audioTracks"][0]["sampleRateHz"], 48_000);
    }
}
