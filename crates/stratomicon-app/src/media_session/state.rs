// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure sanitized OS media session state and bounded time/text conversions.

use std::time::{Duration, Instant};

use crate::dto::OsMediaSessionUpdateDto;

/// Maximum UTF-8 character count preserved for OS media session subtitles/artists.
pub(crate) const MAX_MEDIA_SUBTITLE_CHARS: usize = 160;

/// Maximum playback timestamp or duration accepted from the frontend (7 days in seconds).
pub(crate) const MAX_MEDIA_TIME_SECONDS: f64 = 604_800.0;

/// Maximum playback timestamp or duration in microseconds (7 days).
pub(crate) const MAX_MEDIA_TIME_MICROS: i64 = 604_800_000_000;

/// Maximum UTF-8 character count preserved for OS media session titles.
pub(crate) const MAX_MEDIA_TITLE_CHARS: usize = 160;

/// Maximum playback rate accepted for OS media session position interpolation.
pub(crate) const MAX_MEDIA_RATE: f64 = 4.0;

/// Minimum playback rate accepted for OS media session position interpolation.
pub(crate) const MIN_MEDIA_RATE: f64 = 0.1;

/// Fallback title used when an update omits or empties its title after sanitization.
const DEFAULT_MEDIA_TITLE: &str = "Stratomicon Media";

/// Sanitized, bounded OS media session state derived from a frontend [`OsMediaSessionUpdateDto`].
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct SanitizedMediaSessionState {
    pub(crate) can_next: bool,
    pub(crate) can_previous: bool,
    pub(crate) can_seek: bool,
    pub(crate) duration_micros: i64,
    pub(crate) kind: &'static str,
    pub(crate) playback_rate: f64,
    pub(crate) playing: bool,
    pub(crate) position_micros: i64,
    pub(crate) subtitle: String,
    pub(crate) title: String,
    pub(crate) updated_at: Instant,
}

impl SanitizedMediaSessionState {
    /// Returns the live interpolated playback position in microseconds at `now`.
    #[cfg(target_os = "linux")]
    #[must_use]
    pub(crate) fn interpolated_position_micros(&self, now: Instant) -> i64 {
        interpolated_position_micros_for_elapsed(
            self,
            now.saturating_duration_since(self.updated_at),
        )
    }

    /// Returns the canonical MPRIS2 `PlaybackStatus` string (`"Playing"` or `"Paused"`).
    #[must_use]
    pub(crate) const fn playback_status(&self) -> &'static str {
        if self.playing {
            "Playing"
        } else {
            "Paused"
        }
    }
}

/// Computes the bounded interpolated playback position in microseconds after `elapsed`.
#[must_use]
pub(crate) fn interpolated_position_micros_for_elapsed(
    state: &SanitizedMediaSessionState,
    elapsed: Duration,
) -> i64 {
    if !state.playing {
        return state.position_micros;
    }
    let scaled_secs = elapsed.as_secs_f64() * state.playback_rate;
    let delta = Duration::try_from_secs_f64(scaled_secs).unwrap_or(Duration::ZERO);
    let delta_micros = i64::try_from(delta.as_micros()).unwrap_or(MAX_MEDIA_TIME_MICROS);
    let raw = state.position_micros.saturating_add(delta_micros);
    if state.duration_micros > 0 {
        raw.min(state.duration_micros)
    } else {
        raw.min(MAX_MEDIA_TIME_MICROS)
    }
}

/// Converts signed microseconds from OS seek commands into bounded finite seconds.
#[must_use]
pub(crate) fn microseconds_to_seconds(micros: i64) -> f64 {
    let clamped = micros.clamp(-MAX_MEDIA_TIME_MICROS, MAX_MEDIA_TIME_MICROS);
    let negative = clamped < 0;
    let seconds = Duration::from_micros(clamped.unsigned_abs()).as_secs_f64();
    if negative {
        -seconds
    } else {
        seconds
    }
}

/// Sanitizes an incoming [`OsMediaSessionUpdateDto`] into a bounded [`SanitizedMediaSessionState`].
#[must_use]
pub(crate) fn sanitize_media_session_update(
    dto: &OsMediaSessionUpdateDto,
    updated_at: Instant,
) -> SanitizedMediaSessionState {
    let title = sanitize_media_text(&dto.title, MAX_MEDIA_TITLE_CHARS);
    let subtitle = sanitize_media_text(&dto.subtitle, MAX_MEDIA_SUBTITLE_CHARS);
    let kind = if dto.kind.eq_ignore_ascii_case("video") {
        "video"
    } else {
        "audio"
    };
    let duration_micros = seconds_to_microseconds(dto.duration_seconds);
    let raw_position = seconds_to_microseconds(dto.current_time_seconds);
    let position_micros = if duration_micros > 0 {
        raw_position.min(duration_micros)
    } else {
        raw_position
    };
    let playback_rate = if dto.playback_rate.is_finite() && dto.playback_rate > 0.0 {
        dto.playback_rate.clamp(MIN_MEDIA_RATE, MAX_MEDIA_RATE)
    } else {
        1.0
    };
    SanitizedMediaSessionState {
        can_next: dto.can_next,
        can_previous: dto.can_previous,
        can_seek: dto.can_seek,
        duration_micros,
        kind,
        playback_rate,
        playing: dto.playing,
        position_micros,
        subtitle,
        title: if title.is_empty() {
            DEFAULT_MEDIA_TITLE.to_owned()
        } else {
            title
        },
        updated_at,
    }
}

/// Converts non-negative finite seconds into bounded microseconds (`0..=MAX_MEDIA_TIME_MICROS`).
#[must_use]
pub(crate) fn seconds_to_microseconds(seconds: f64) -> i64 {
    if !seconds.is_finite() || seconds <= 0.0 {
        return 0;
    }
    let clamped = seconds.clamp(0.0, MAX_MEDIA_TIME_SECONDS);
    Duration::try_from_secs_f64(clamped)
        .ok()
        .and_then(|duration| i64::try_from(duration.as_micros()).ok())
        .unwrap_or(MAX_MEDIA_TIME_MICROS)
        .min(MAX_MEDIA_TIME_MICROS)
}

/// Returns true when `ch` is a Unicode bidirectional override/isolate formatting control character.
const fn is_bidi_control(ch: char) -> bool {
    matches!(
        ch,
        '\u{061C}'
            | '\u{200E}'
            | '\u{200F}'
            | '\u{202A}'..='\u{202E}'
            | '\u{2066}'..='\u{2069}'
    )
}

/// Strips control/BiDi characters, collapses whitespace, and truncates safely on character bounds.
fn sanitize_media_text(raw: &str, max_chars: usize) -> String {
    let mut output = String::with_capacity(raw.len().min(max_chars));
    let mut char_count = 0usize;
    let mut pending_space = false;

    for ch in raw.chars() {
        if ch.is_control() || is_bidi_control(ch) {
            pending_space = !output.is_empty();
            continue;
        }
        if ch.is_whitespace() {
            pending_space = !output.is_empty();
            continue;
        }
        if pending_space {
            if char_count >= max_chars {
                break;
            }
            output.push(' ');
            char_count += 1;
            pending_space = false;
        }
        if char_count >= max_chars {
            break;
        }
        output.push(ch);
        char_count += 1;
    }
    output
}

#[cfg(test)]
mod tests {
    use std::time::{Duration, Instant};

    use crate::dto::OsMediaSessionUpdateDto;

    use super::{
        interpolated_position_micros_for_elapsed, microseconds_to_seconds,
        sanitize_media_session_update, seconds_to_microseconds, MAX_MEDIA_SUBTITLE_CHARS,
        MAX_MEDIA_TIME_MICROS, MAX_MEDIA_TITLE_CHARS,
    };

    #[test]
    fn sanitize_strips_control_and_bidi_chars_and_clamps_bounds() {
        let long_title = format!("Track\u{0007}\u{202E}  Name {}", "x".repeat(300));
        let long_subtitle = format!("\u{001B}[31m{}\u{2066}", "ä".repeat(200));
        let dto = OsMediaSessionUpdateDto {
            can_next: true,
            can_previous: false,
            can_seek: true,
            current_time_seconds: 999_999_999.0,
            duration_seconds: 120.5,
            kind: "VIDEO".to_owned(),
            playback_rate: 9.5,
            playing: true,
            subtitle: long_subtitle,
            title: long_title,
        };
        let sanitized = sanitize_media_session_update(&dto, Instant::now());
        assert_eq!(sanitized.kind, "video");
        assert_eq!(sanitized.playback_status(), "Playing");
        assert_eq!(sanitized.title.chars().count(), MAX_MEDIA_TITLE_CHARS);
        assert!(sanitized.title.starts_with("Track Name "));
        assert!(!sanitized.title.chars().any(char::is_control));
        assert_eq!(sanitized.subtitle.chars().count(), MAX_MEDIA_SUBTITLE_CHARS);
        assert_eq!(sanitized.duration_micros, 120_500_000);
        assert_eq!(
            sanitized.position_micros, 120_500_000,
            "position must clamp to duration when duration is known"
        );
        assert!((sanitized.playback_rate - 4.0).abs() < f64::EPSILON);
    }

    #[test]
    fn sanitize_handles_empty_title_nan_and_negative_values() {
        let dto = OsMediaSessionUpdateDto {
            can_next: false,
            can_previous: false,
            can_seek: false,
            current_time_seconds: f64::NAN,
            duration_seconds: -10.0,
            kind: "unknown".to_owned(),
            playback_rate: f64::INFINITY,
            playing: false,
            subtitle: "   ".to_owned(),
            title: "\u{0000}\u{0007}   ".to_owned(),
        };
        let sanitized = sanitize_media_session_update(&dto, Instant::now());
        assert_eq!(sanitized.title, "Stratomicon Media");
        assert_eq!(sanitized.subtitle, "");
        assert_eq!(sanitized.kind, "audio");
        assert_eq!(sanitized.playback_status(), "Paused");
        assert_eq!(sanitized.position_micros, 0);
        assert_eq!(sanitized.duration_micros, 0);
        assert!((sanitized.playback_rate - 1.0).abs() < f64::EPSILON);
    }

    #[test]
    fn interpolation_advances_only_while_playing_and_clamps_to_duration() {
        let now = Instant::now();
        let dto = OsMediaSessionUpdateDto {
            can_next: false,
            can_previous: false,
            can_seek: true,
            current_time_seconds: 10.0,
            duration_seconds: 15.0,
            kind: "audio".to_owned(),
            playback_rate: 2.0,
            playing: true,
            subtitle: String::new(),
            title: "Podcast".to_owned(),
        };
        let mut state = sanitize_media_session_update(&dto, now);
        assert_eq!(
            interpolated_position_micros_for_elapsed(&state, Duration::from_secs(2)),
            14_000_000
        );
        assert_eq!(
            interpolated_position_micros_for_elapsed(&state, Duration::from_secs(10)),
            15_000_000
        );

        state.playing = false;
        assert_eq!(
            interpolated_position_micros_for_elapsed(&state, Duration::from_secs(10)),
            10_000_000
        );
    }

    #[test]
    fn microsecond_conversions_clamp_safely() {
        assert_eq!(seconds_to_microseconds(-5.0), 0);
        assert_eq!(seconds_to_microseconds(f64::INFINITY), 0);
        assert_eq!(seconds_to_microseconds(9_999_999.0), MAX_MEDIA_TIME_MICROS);
        assert!((microseconds_to_seconds(-5_500_000) + 5.5).abs() < 1e-6);
        assert!((microseconds_to_seconds(12_250_000) - 12.25).abs() < 1e-6);
    }
}
