// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Taggable media extension classification and Immich-compatible `.xmp` sidecar path resolution.

use crate::path::{
    extract_relative_file_name, extract_relative_parent_folder, join_relative_path,
    split_file_name_stem_extension,
};

/// Canonical lowercase dot-prefixed audio extensions supported by Stratomicon's XMP tagging flow.
pub const TAGGABLE_AUDIO_EXTENSIONS: &[&str] =
    &[".aac", ".flac", ".m4a", ".mp3", ".ogg", ".opus", ".wav"];

/// Canonical lowercase dot-prefixed image extensions supported by Stratomicon's tagging flow.
pub const TAGGABLE_IMAGE_EXTENSIONS: &[&str] = &[
    ".avif", ".bmp", ".gif", ".ico", ".jpeg", ".jpg", ".png", ".svg", ".webp",
];

/// Canonical lowercase dot-prefixed media (image, video, and audio) extensions supported by Stratomicon's XMP tagging flow.
pub const TAGGABLE_MEDIA_EXTENSIONS: &[&str] = &[
    ".3gp", ".aac", ".avi", ".avif", ".bmp", ".flac", ".gif", ".ico", ".jpeg", ".jpg", ".m4a",
    ".m4v", ".mkv", ".mov", ".mp3", ".mp4", ".mpeg", ".mpg", ".ogg", ".ogv", ".opus", ".png",
    ".rm", ".svg", ".wav", ".webm", ".webp", ".wmv",
];

/// Canonical lowercase dot-prefixed video extensions supported by Stratomicon's XMP tagging flow.
pub const TAGGABLE_VIDEO_EXTENSIONS: &[&str] = &[
    ".3gp", ".avi", ".m4v", ".mkv", ".mov", ".mp4", ".mpeg", ".mpg", ".ogv", ".rm", ".webm", ".wmv",
];

/// Returns the fallback Immich-style sidecar path replacing the media extension with `.xmp`
/// (`"assets/photo.jpg"` -> `Some("assets/photo.xmp")`, `"clips/demo.mp4"` -> `Some("clips/demo.xmp")`),
/// or `None` when the path is not taggable or has no stem.
#[must_use]
pub fn fallback_xmp_sidecar_path(media_relative_path: &str) -> Option<String> {
    if !is_taggable_media_path(media_relative_path) {
        return None;
    }
    let file_name = extract_relative_file_name(media_relative_path);
    let (stem, extension) = split_file_name_stem_extension(file_name);
    if stem.is_empty() || extension.is_empty() {
        return None;
    }
    let parent = extract_relative_parent_folder(media_relative_path);
    let sidecar_name = format!("{stem}.xmp");
    Some(join_relative_path(parent, &sidecar_name))
}

/// Returns true when `relative_path` has a supported audio extension (case-insensitive).
#[must_use]
pub fn is_taggable_audio_path(relative_path: &str) -> bool {
    has_ascii_extension_in(relative_path, TAGGABLE_AUDIO_EXTENSIONS)
}

/// Returns true when `relative_path` has a supported image extension (case-insensitive).
#[must_use]
pub fn is_taggable_image_path(relative_path: &str) -> bool {
    has_ascii_extension_in(relative_path, TAGGABLE_IMAGE_EXTENSIONS)
}

/// Returns true when `relative_path` has a supported taggable image, video, or audio extension (case-insensitive).
#[must_use]
pub fn is_taggable_media_path(relative_path: &str) -> bool {
    has_ascii_extension_in(relative_path, TAGGABLE_MEDIA_EXTENSIONS)
}

/// Returns true when `relative_path` has a supported video extension (case-insensitive).
#[must_use]
pub fn is_taggable_video_path(relative_path: &str) -> bool {
    has_ascii_extension_in(relative_path, TAGGABLE_VIDEO_EXTENSIONS)
}

/// Returns true when `relative_path` ends with `.xmp` (case-insensitive).
#[must_use]
pub fn is_xmp_sidecar_path(relative_path: &str) -> bool {
    let file_name = extract_relative_file_name(relative_path);
    let (stem, extension) = split_file_name_stem_extension(file_name);
    !stem.is_empty() && extension.eq_ignore_ascii_case(".xmp")
}

/// Returns the preferred Immich-style companion sidecar path (`"assets/photo.jpg"` ->
/// `"assets/photo.jpg.xmp"`).
#[must_use]
pub fn preferred_xmp_sidecar_path(image_relative_path: &str) -> String {
    let mut sidecar = String::with_capacity(image_relative_path.len().saturating_add(4));
    sidecar.push_str(image_relative_path);
    sidecar.push_str(".xmp");
    sidecar
}

/// Resolves the vault-relative taggable media file (image or video) paired with `xmp_relative_path`
/// using `path_exists`.
///
/// Checks preferred `<media>.<ext>.xmp` first, then unambiguous fallback `<stem>.xmp` across all
/// taggable image and video extensions (returning `None` when multiple media files share the stem).
#[must_use]
pub fn resolve_paired_image_for_xmp<F>(xmp_relative_path: &str, path_exists: F) -> Option<String>
where
    F: FnMut(&str) -> bool,
{
    resolve_paired_media_for_xmp(xmp_relative_path, path_exists)
}

/// Resolves the vault-relative taggable media file (image or video) paired with `xmp_relative_path`
/// using `path_exists`.
///
/// Checks preferred `<media>.<ext>.xmp` first, then unambiguous fallback `<stem>.xmp` (returning
/// `None` when multiple taggable media files share the same stem to prevent ambiguity).
#[must_use]
pub fn resolve_paired_media_for_xmp<F>(
    xmp_relative_path: &str,
    mut path_exists: F,
) -> Option<String>
where
    F: FnMut(&str) -> bool,
{
    if !is_xmp_sidecar_path(xmp_relative_path) {
        return None;
    }
    let without_xmp_len = xmp_relative_path.len().saturating_sub(4);
    let without_xmp = xmp_relative_path.get(..without_xmp_len)?;
    if is_taggable_media_path(without_xmp) && path_exists(without_xmp) {
        return Some(without_xmp.to_owned());
    }

    let mut matched: Option<String> = None;
    let mut candidate = String::with_capacity(without_xmp.len().saturating_add(6));
    candidate.push_str(without_xmp);
    for ext in TAGGABLE_MEDIA_EXTENSIONS {
        candidate.truncate(without_xmp.len());
        candidate.push_str(ext);
        if path_exists(&candidate) {
            if matched.is_some() {
                return None;
            }
            matched = Some(candidate.clone());
            continue;
        }
        candidate.truncate(without_xmp.len());
        for byte in ext.bytes() {
            candidate.push(char::from(byte.to_ascii_uppercase()));
        }
        if path_exists(&candidate) {
            if matched.is_some() {
                return None;
            }
            matched = Some(candidate.clone());
        }
    }
    matched
}

/// Returns true when `relative_path` ends with an ASCII case-insensitive extension from `allowed`.
fn has_ascii_extension_in(relative_path: &str, allowed: &[&str]) -> bool {
    let file_name = extract_relative_file_name(relative_path);
    let (_, extension) = split_file_name_stem_extension(file_name);
    if extension.is_empty() || !extension.is_ascii() {
        return false;
    }
    allowed
        .iter()
        .any(|known| known.eq_ignore_ascii_case(extension))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sidecar_path_resolution_handles_preferred_fallback_and_ambiguous_stems() {
        assert_eq!(
            preferred_xmp_sidecar_path("assets/photo.jpg"),
            "assets/photo.jpg.xmp"
        );
        assert_eq!(
            fallback_xmp_sidecar_path("assets/photo.jpg"),
            Some("assets/photo.xmp".to_owned())
        );
        assert!(is_taggable_image_path("assets/photo.JPG"));
        assert!(!is_taggable_image_path("notes/doc.nom"));
        assert!(is_xmp_sidecar_path("assets/photo.jpg.xmp"));

        // Preferred pairing matches exact <image>.<ext>.xmp.
        assert_eq!(
            resolve_paired_image_for_xmp("assets/photo.jpg.xmp", |p| p == "assets/photo.jpg"),
            Some("assets/photo.jpg".to_owned())
        );

        // Fallback pairing resolves unique stem match.
        assert_eq!(
            resolve_paired_image_for_xmp("assets/photo.xmp", |p| p == "assets/photo.png"),
            Some("assets/photo.png".to_owned())
        );

        // Ambiguous fallback stem (both .jpg and .png exist) returns None safely.
        assert_eq!(
            resolve_paired_image_for_xmp("assets/photo.xmp", |p| {
                p == "assets/photo.jpg" || p == "assets/photo.png"
            }),
            None
        );
    }

    #[test]
    fn video_sidecar_pairing_resolves_preferred_fallback_and_cross_media_ambiguity() {
        assert!(is_taggable_video_path("clips/demo.MP4"));
        assert!(is_taggable_video_path("clips/demo.webm"));
        assert!(is_taggable_video_path("clips/demo.mov"));
        assert!(is_taggable_video_path("clips/demo.m4v"));
        assert!(is_taggable_video_path("clips/demo.ogv"));
        assert!(is_taggable_video_path("clips/demo.mkv"));
        assert!(is_taggable_video_path("clips/demo.wmv"));
        assert!(is_taggable_video_path("clips/demo.WMV"));
        assert!(is_taggable_video_path("clips/demo.avi"));
        assert!(is_taggable_video_path("clips/demo.mpg"));
        assert!(is_taggable_video_path("clips/demo.MPEG"));
        assert!(is_taggable_video_path("clips/demo.3gp"));
        assert!(is_taggable_video_path("clips/demo.rm"));
        assert!(!is_taggable_video_path("assets/photo.png"));
        assert!(is_taggable_media_path("clips/demo.mp4"));
        assert!(is_taggable_media_path("clips/demo.wmv"));
        assert!(is_taggable_media_path("clips/demo.avi"));
        assert!(is_taggable_media_path("clips/demo.mpg"));
        assert!(is_taggable_media_path("clips/demo.mpeg"));
        assert!(is_taggable_media_path("clips/demo.3gp"));
        assert!(is_taggable_media_path("clips/demo.rm"));
        assert!(is_taggable_media_path("assets/photo.png"));

        assert_eq!(
            fallback_xmp_sidecar_path("clips/demo.wmv"),
            Some("clips/demo.xmp".to_owned())
        );
        assert_eq!(
            resolve_paired_media_for_xmp("clips/demo.wmv.xmp", |p| p == "clips/demo.wmv"),
            Some("clips/demo.wmv".to_owned())
        );
        assert_eq!(
            resolve_paired_media_for_xmp("clips/demo.xmp", |p| p == "clips/demo.wmv"),
            Some("clips/demo.wmv".to_owned())
        );

        assert_eq!(
            fallback_xmp_sidecar_path("clips/demo.mp4"),
            Some("clips/demo.xmp".to_owned())
        );
        assert_eq!(
            resolve_paired_media_for_xmp("clips/demo.mp4.xmp", |p| p == "clips/demo.mp4"),
            Some("clips/demo.mp4".to_owned())
        );
        assert_eq!(
            resolve_paired_media_for_xmp("clips/demo.xmp", |p| p == "clips/demo.webm"),
            Some("clips/demo.webm".to_owned())
        );
        // Cross-media stem collision (photo.jpg + photo.mp4) makes fallback photo.xmp ambiguous.
        assert_eq!(
            resolve_paired_media_for_xmp("clips/demo.xmp", |p| {
                p == "clips/demo.jpg" || p == "clips/demo.mp4"
            }),
            None
        );
        // Preferred sidecar photo.mp4.xmp still resolves unambiguously even when photo.jpg exists.
        assert_eq!(
            resolve_paired_media_for_xmp("clips/demo.mp4.xmp", |p| {
                p == "clips/demo.jpg" || p == "clips/demo.mp4"
            }),
            Some("clips/demo.mp4".to_owned())
        );

        // Uppercase camera/video extensions resolve unambiguously while suppressing conflicts.
        assert_eq!(
            resolve_paired_media_for_xmp("camera/IMG_0001.xmp", |p| p == "camera/IMG_0001.JPG"),
            Some("camera/IMG_0001.JPG".to_owned())
        );
        assert_eq!(
            resolve_paired_media_for_xmp("clips/CLIP_0001.xmp", |p| p == "clips/CLIP_0001.MP4"),
            Some("clips/CLIP_0001.MP4".to_owned())
        );
        assert_eq!(
            resolve_paired_media_for_xmp("camera/IMG_0001.xmp", |p| {
                p == "camera/IMG_0001.JPG" || p == "camera/IMG_0001.MP4"
            }),
            None
        );
    }

    #[test]
    fn audio_sidecar_pairing_resolves_preferred_fallback_and_cross_media_ambiguity() {
        for sample in [
            "audio/song.MP3",
            "audio/sample.wav",
            "audio/vorbis.ogg",
            "audio/voice.opus",
            "audio/lossless.flac",
            "audio/podcast.m4a",
            "audio/track.aac",
        ] {
            assert!(
                is_taggable_audio_path(sample),
                "expected taggable audio path `{sample}`"
            );
            assert!(
                is_taggable_media_path(sample),
                "expected taggable media path `{sample}`"
            );
        }
        assert!(!is_taggable_audio_path("clips/demo.mp4"));
        assert!(!is_taggable_audio_path("assets/photo.png"));

        assert_eq!(
            fallback_xmp_sidecar_path("audio/song.mp3"),
            Some("audio/song.xmp".to_owned())
        );
        assert_eq!(
            resolve_paired_media_for_xmp("audio/song.mp3.xmp", |p| p == "audio/song.mp3"),
            Some("audio/song.mp3".to_owned())
        );
        assert_eq!(
            resolve_paired_media_for_xmp("audio/song.xmp", |p| p == "audio/song.flac"),
            Some("audio/song.flac".to_owned())
        );
        assert_eq!(
            resolve_paired_media_for_xmp("audio/song.xmp", |p| {
                p == "audio/song.mp3" || p == "audio/song.mp4"
            }),
            None
        );
        assert_eq!(
            resolve_paired_media_for_xmp("audio/song.mp3.xmp", |p| {
                p == "audio/song.mp3" || p == "audio/song.mp4"
            }),
            Some("audio/song.mp3".to_owned())
        );
    }
}
