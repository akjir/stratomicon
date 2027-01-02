// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure `std`-only data models, bounds, and streaming follow-up directives for bounded media and
//! image container header inspection.

/// Maximum audio tracks retained in a single [`MediaProbeReport`].
pub const MAX_MEDIA_PROBE_AUDIO_TRACKS: usize = 16;

/// Maximum container boxes, chunks, or EBML elements scanned during one probe.
pub const MAX_MEDIA_PROBE_BOXES: usize = 4_096;

/// Maximum leading byte span read when probing EBML (`WebM` / `Matroska`) containers (`2 MiB`).
pub const MAX_MEDIA_PROBE_EBML_BYTES: usize = 2 * 1024 * 1024;

/// Maximum initial leading header sniff read for media probing (`64 KiB`).
pub const MAX_MEDIA_PROBE_HEADER_BYTES: usize = 64 * 1024;

/// Maximum `ID3v2` tag payload skipped when locating MPEG/ADTS audio frame sync (`2 MiB`).
pub const MAX_MEDIA_PROBE_ID3V2_SKIP_BYTES: usize = 2 * 1024 * 1024;

/// Maximum diagnostic issue codes recorded in a single [`MediaProbeReport`].
pub const MAX_MEDIA_PROBE_ISSUES: usize = 16;

/// Maximum ISO BMFF `moov` box payload read into memory during streaming probing (`4 MiB`).
pub const MAX_MEDIA_PROBE_MOOV_BYTES: usize = 4 * 1024 * 1024;

/// Maximum video tracks retained in a single [`MediaProbeReport`].
pub const MAX_MEDIA_PROBE_VIDEO_TRACKS: usize = 8;

/// Technical metadata extracted for one audio stream inside a media container.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct MediaProbeAudioTrack {
    /// Audio sample bit depth when declared by the container or codec header.
    pub bit_depth: Option<u16>,
    /// Nominal or average audio stream bitrate in kilobits per second, when known.
    pub bitrate_kbps: Option<u32>,
    /// Audio channel count (for example `1` mono, `2` stereo, `6` 5.1 surround).
    pub channels: Option<u16>,
    /// Raw container codec identifier (for example `mp4a.40.2`, `ac-3`, `A_OPUS`, `pcm_0x0001`).
    pub codec_id: String,
    /// Human-readable codec name (for example `AAC-LC`, `AC-3`, `Opus`, `FLAC`, `PCM`).
    pub codec_name: String,
    /// Optional RFC 6381 codec parameter string suitable for `HTMLMediaElement.canPlayType`.
    pub codec_rfc6381: Option<String>,
    /// Audio sample rate in Hertz (for example `44100` or `48000`).
    pub sample_rate_hz: Option<u32>,
}

/// Streaming read/seek instruction returned by [`crate::media_probe::inspect_media_header_follow_up`]
/// so I/O callers can inspect multi-gigabyte files in bounded `O(1)` memory.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum MediaProbeFollowUp {
    /// Initial leading header sample already suffices for probing.
    None,
    /// Read up to `max_bytes` starting at `offset` (for example after a large `ID3v2` tag or for EBML/RIFF).
    ReadRange {
        /// Maximum number of bytes to read from `offset`.
        max_bytes: usize,
        /// Byte offset from the start of the file.
        offset: u64,
    },
    /// Stream-seek top-level ISO BMFF boxes to locate `ftyp` and bounded `moov` without reading `mdat`.
    ScanIsoBmffMoov,
}

/// Header-only technical metadata extracted for a raster or vector image container.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct MediaProbeImageInfo {
    /// True when the image container carries multiple animation frames (`GIF`, `APNG`, `WebP`, `AVIS`).
    pub animated: bool,
    /// Per-channel or pixel bit depth when declared by the container header.
    pub bit_depth: Option<u8>,
    /// Color model label (for example `RGB`, `RGBA`, `Grayscale`, `Indexed`, `YCbCr`, `CMYK`, `Vector`).
    pub color_space: Option<String>,
    /// Compression or coding method label (for example `Deflate`, `Baseline JPEG`, `VP8L Lossless`).
    pub compression: Option<String>,
    /// Canonical lowercase detected image format (`png`, `jpeg`, `webp`, `gif`, `bmp`, `avif`, `heif`, `ico`, `svg`).
    pub format: String,
    /// Frame or icon entry count hint when available without decoding the full stream.
    pub frame_count_hint: Option<u32>,
    /// Whether an alpha channel or transparency mask is declared by the container header.
    pub has_alpha: Option<bool>,
    /// Natural image height in pixels, when known.
    pub height: Option<u32>,
    /// Natural image width in pixels, when known.
    pub width: Option<u32>,
}

/// Broad media classification derived from detected container tracks and format headers.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum MediaProbeKind {
    /// Audio-only container or stream.
    Audio,
    /// Still or animated raster/vector image container.
    Image,
    /// Unrecognized, empty, or non-media payload.
    #[default]
    Unknown,
    /// Video container (with or without audio/subtitle tracks).
    Video,
}

impl MediaProbeKind {
    /// Returns the canonical lowercase wire identifier (`"audio"`, `"image"`, `"video"`, or `"unknown"`).
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Audio => "audio",
            Self::Image => "image",
            Self::Unknown => "unknown",
            Self::Video => "video",
        }
    }
}

/// Complete privacy-safe container, codec, and structural diagnostic report for one media file.
///
/// Strictly contains technical header metadata and static issue codes; never retains file paths,
/// filenames, URLs, or user-authored container metadata tags (`ID3`, `Title`, comments).
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct MediaProbeReport {
    /// Discovered audio tracks in container order (bounded by [`MAX_MEDIA_PROBE_AUDIO_TRACKS`]).
    pub audio_tracks: Vec<MediaProbeAudioTrack>,
    /// Overall estimated or declared media bitrate in kilobits per second.
    pub bitrate_kbps: Option<u32>,
    /// Canonical lowercase detected container format (`mp4`, `webm`, `matroska`, `ogg`, `flac`, `wav`, `mp3`, `png`, etc.).
    pub container: String,
    /// Optional container brand or doctype (for example `isom`, `mp42`, `qt`, `webm`, `matroska`).
    pub container_brand: Option<String>,
    /// Extension-derived or caller-declared MIME type string.
    pub declared_mime: String,
    /// Detected MIME type inferred from actual container magic bytes and track types.
    pub detected_mime: Option<String>,
    /// Container playback duration in milliseconds, when declared or deterministically computable.
    pub duration_ms: Option<u64>,
    /// Normalized lowercase dot-prefixed file extension (or empty string when absent).
    pub extension: String,
    /// True when the detected container family contradicts the declared file extension.
    pub extension_mismatch: bool,
    /// Image-specific technical metadata when `media_kind == MediaProbeKind::Image`.
    pub image: Option<MediaProbeImageInfo>,
    /// Bounded list of static structural/integrity issue codes (`empty_file`, `missing_moov`, etc.).
    pub issues: Vec<String>,
    /// Effective media classification (`video`, `audio`, `image`, or `unknown`).
    pub media_kind: MediaProbeKind,
    /// ISO BMFF `moov` atom position relative to `mdat` (`faststart` or `eof`), when applicable.
    pub moov_placement: Option<String>,
    /// Total on-disk file byte length.
    pub size_bytes: u64,
    /// Count of subtitle/text tracks declared in the container header.
    pub subtitle_track_count: usize,
    /// Discovered video tracks in container order (bounded by [`MAX_MEDIA_PROBE_VIDEO_TRACKS`]).
    pub video_tracks: Vec<MediaProbeVideoTrack>,
}

impl MediaProbeReport {
    /// Creates an initialized report skeleton for `(size_bytes, extension, declared_mime)`.
    #[must_use]
    pub fn new(size_bytes: u64, extension: &str, declared_mime: &str) -> Self {
        Self {
            audio_tracks: Vec::new(),
            bitrate_kbps: None,
            container: "unknown".to_owned(),
            container_brand: None,
            declared_mime: declared_mime.trim().to_owned(),
            detected_mime: None,
            duration_ms: None,
            extension: normalize_probe_extension(extension),
            extension_mismatch: false,
            image: None,
            issues: Vec::new(),
            media_kind: MediaProbeKind::Unknown,
            moov_placement: None,
            size_bytes,
            subtitle_track_count: 0,
            video_tracks: Vec::new(),
        }
    }

    /// Returns true when the probe detected an extension mismatch or a security/integrity issue
    /// (`box_limit_exceeded`, `corrupt_container_structure`, `drm_encrypted_stream`, or
    /// `forbidden_xml_construct`).
    #[must_use]
    pub fn has_security_or_integrity_issue(&self) -> bool {
        self.extension_mismatch
            || self
                .issues
                .iter()
                .any(|code| is_security_or_integrity_probe_issue(code))
    }

    /// Appends one audio track while respecting [`MAX_MEDIA_PROBE_AUDIO_TRACKS`].
    pub fn push_audio_track(&mut self, track: MediaProbeAudioTrack) {
        if self.audio_tracks.len() < MAX_MEDIA_PROBE_AUDIO_TRACKS {
            self.audio_tracks.push(track);
        }
    }

    /// Appends a deduplicated static diagnostic issue code while respecting [`MAX_MEDIA_PROBE_ISSUES`].
    pub fn push_issue(&mut self, code: &str) {
        if code.is_empty()
            || self.issues.len() >= MAX_MEDIA_PROBE_ISSUES
            || self.issues.iter().any(|existing| existing == code)
        {
            return;
        }
        self.issues.push(code.to_owned());
    }

    /// Appends one video track while respecting [`MAX_MEDIA_PROBE_VIDEO_TRACKS`].
    pub fn push_video_track(&mut self, track: MediaProbeVideoTrack) {
        if self.video_tracks.len() < MAX_MEDIA_PROBE_VIDEO_TRACKS {
            self.video_tracks.push(track);
        }
    }

    /// Updates the detected container identifier in place reusing existing buffer capacity.
    pub(crate) fn set_container(&mut self, container_name: &str) {
        container_name.clone_into(&mut self.container);
    }
}

/// Technical metadata extracted for one video stream inside a media container.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct MediaProbeVideoTrack {
    /// Raw container codec identifier (for example `avc1.640028`, `hvc1`, `V_VP9`, `theora`).
    pub codec_id: String,
    /// Human-readable codec name (for example `H.264`, `HEVC`, `VP9`, `AV1`, `Theora`).
    pub codec_name: String,
    /// Optional RFC 6381 codec parameter string suitable for `HTMLMediaElement.canPlayType`.
    pub codec_rfc6381: Option<String>,
    /// Frame rate scaled by `100` (for example `2997` for `29.97 fps`, `6000` for `60.00 fps`).
    pub fps_x100: Option<u32>,
    /// Natural video frame height in pixels, when declared.
    pub height: Option<u32>,
    /// Natural video frame width in pixels, when declared.
    pub width: Option<u32>,
}

/// Returns true when a static [`MediaProbeReport`] issue code represents a security or
/// structural-integrity anomaly that warrants a `Warn` diagnostic log entry.
#[must_use]
pub fn is_security_or_integrity_probe_issue(code: &str) -> bool {
    matches!(
        code,
        "box_limit_exceeded"
            | "corrupt_container_structure"
            | "drm_encrypted_stream"
            | "forbidden_xml_construct"
    )
}

/// Computes overall average bitrate in kilobits per second (`size_bytes * 8 / duration_ms`)
/// using checked integer math without overflow or lossy float casts.
#[must_use]
pub fn compute_bitrate_kbps(size_bytes: u64, duration_ms: u64) -> Option<u32> {
    if size_bytes == 0 || duration_ms == 0 {
        return None;
    }
    let bits = u128::from(size_bytes).checked_mul(8)?;
    let duration = u128::from(duration_ms);
    let kbps = bits.checked_add(duration / 2)? / duration;
    let rounded = u32::try_from(kbps).ok()?;
    (rounded > 0).then_some(rounded)
}

/// Normalizes an optional dot-prefixed file extension to bounded lowercase ASCII.
#[must_use]
pub(crate) fn normalize_probe_extension(raw_extension: &str) -> String {
    let trimmed = raw_extension.trim();
    if trimmed.is_empty() || trimmed.len() > 16 || !trimmed.is_ascii() {
        return String::new();
    }
    if trimmed.starts_with('.') {
        trimmed.to_ascii_lowercase()
    } else {
        let mut normalized = String::with_capacity(trimmed.len() + 1);
        normalized.push('.');
        normalized.push_str(&trimmed.to_ascii_lowercase());
        normalized
    }
}

/// Sanitizes an untrusted container ASCII token (`FourCC`, brand, or `CodecID`) into printable
/// single-line ASCII (`0x20..=0x7E`) capped at `max_bytes`.
#[must_use]
pub(crate) fn sanitize_ascii_token(raw_bytes: &[u8], max_bytes: usize) -> String {
    let mut output = String::with_capacity(raw_bytes.len().min(max_bytes));
    for &byte in raw_bytes {
        if output.len() >= max_bytes {
            break;
        }
        if (0x20..=0x7E).contains(&byte) {
            output.push(char::from(byte));
        }
    }
    output.trim().to_owned()
}
