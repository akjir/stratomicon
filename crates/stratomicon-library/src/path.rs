// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure, `std`-only relative path segment validation, extension splitting, and target path composition.

/// Maximum permitted UTF-8 byte length for a single vault folder name segment.
pub const MAX_FOLDER_NAME_BYTES: usize = 200;

/// Maximum ASCII byte length (including leading `.`) of any known extension in [`mime_type_for_path`].
const MAX_KNOWN_MIME_EXTENSION_BYTES: usize = 8;

/// Composes the destination relative path when moving `source_relative_path` into `destination_folder`.
///
/// Pass an empty `destination_folder` to target the root directory.
#[must_use]
pub fn compose_moved_relative_path(source_relative_path: &str, destination_folder: &str) -> String {
    let file_name = extract_relative_file_name(source_relative_path);
    join_relative_path(destination_folder, file_name)
}

/// Composes a renamed folder relative path preserving the validated parent folder.
///
/// Returns `None` when `source_relative_path` has an empty name or unsafe parent segments, or
/// `next_folder_name` fails folder-name safety.
#[must_use]
pub fn compose_renamed_folder_relative_path(
    source_relative_path: &str,
    next_folder_name: &str,
) -> Option<String> {
    let trimmed_name = next_folder_name.trim();
    if !is_valid_folder_name(trimmed_name) || !has_valid_parent_folder(source_relative_path) {
        return None;
    }

    let current_name = extract_relative_file_name(source_relative_path);
    if current_name.is_empty() {
        return None;
    }

    let parent_folder = extract_relative_parent_folder(source_relative_path);
    Some(join_relative_path(parent_folder, trimmed_name))
}

/// Composes a renamed relative path preserving the validated parent folder and hidden file extension.
///
/// Returns `None` when `source_relative_path` has an empty file name or unsafe parent segments, or
/// the composed file name fails segment safety.
#[must_use]
pub fn compose_renamed_relative_path(
    source_relative_path: &str,
    next_stem: &str,
) -> Option<String> {
    let trimmed_stem = next_stem.trim();
    if !is_valid_relative_path_segment(trimmed_stem)
        || !has_valid_parent_folder(source_relative_path)
    {
        return None;
    }

    let file_name = extract_relative_file_name(source_relative_path);
    if file_name.is_empty() {
        return None;
    }

    let (_, extension) = split_file_name_stem_extension(file_name);
    let mut next_file_name = String::with_capacity(trimmed_stem.len() + extension.len());
    next_file_name.push_str(trimmed_stem);
    next_file_name.push_str(extension);
    if !is_valid_relative_path_segment(&next_file_name) {
        return None;
    }

    let parent_folder = extract_relative_parent_folder(source_relative_path);
    if parent_folder.is_empty() {
        return Some(next_file_name);
    }
    Some(join_relative_path(parent_folder, &next_file_name))
}

/// Extracts the base file name segment from a normalized forward-slash relative path.
#[must_use]
pub fn extract_relative_file_name(relative_path: &str) -> &str {
    relative_path.rsplit('/').next().unwrap_or(relative_path)
}

/// Extracts the normalized relative parent folder path (empty string at root).
#[must_use]
pub fn extract_relative_parent_folder(relative_path: &str) -> &str {
    relative_path
        .rsplit_once('/')
        .map_or("", |(folder, _)| folder)
}

/// Returns true when `decoded` contains traversal, backslashes, colons, hidden segments,
/// empty segments, NUL bytes, or forbidden control/`BiDi` characters.
#[must_use]
pub fn has_unsafe_relative_path_pattern(decoded: &str) -> bool {
    if decoded.is_empty() {
        return true;
    }
    decoded.split('/').any(is_unsafe_relative_segment)
}

/// Returns true when `character` is a C0/DEL/C1 control character or a Unicode `BiDi` override/isolate.
#[must_use]
pub const fn is_forbidden_control_or_bidi(character: char) -> bool {
    matches!(
        character,
        '\u{0000}'..='\u{001F}'
            | '\u{007F}'..='\u{009F}'
            | '\u{061C}'
            | '\u{200E}'
            | '\u{200F}'
            | '\u{202A}'..='\u{202E}'
            | '\u{2066}'..='\u{2069}'
    )
}

/// Validates a single trimmed vault folder name against length bounds, traversal, hidden prefixes,
/// trailing dots, Windows reserved device names, control/`BiDi` characters, and forbidden separators.
#[must_use]
pub fn is_valid_folder_name(name: &str) -> bool {
    if name.is_empty()
        || name.len() > MAX_FOLDER_NAME_BYTES
        || name.trim() != name
        || name.ends_with('.')
        || !is_valid_relative_path_segment(name)
    {
        return false;
    }

    !is_windows_reserved_name(name)
}

/// Validates a single relative path segment against traversal, hidden dot prefixes, trailing dots,
/// untrimmed whitespace, Windows reserved DOS device names, control/`BiDi` characters, and
/// cross-platform forbidden filename characters.
#[must_use]
pub fn is_valid_relative_path_segment(segment: &str) -> bool {
    if segment.is_empty()
        || segment.trim() != segment
        || segment.starts_with('.')
        || segment.ends_with('.')
        || is_windows_reserved_name(segment)
    {
        return false;
    }

    !segment.chars().any(is_forbidden_segment_character)
}

/// Joins a normalized relative `folder_path` (or empty string for root) and `file_name` using `/`.
#[must_use]
pub fn join_relative_path(folder_path: &str, file_name: &str) -> String {
    let trimmed_folder = folder_path.trim_matches('/');
    if trimmed_folder.is_empty() {
        return file_name.to_owned();
    }

    let mut joined = String::with_capacity(trimmed_folder.len() + 1 + file_name.len());
    joined.push_str(trimmed_folder);
    joined.push('/');
    joined.push_str(file_name);
    joined
}

/// Returns true when `raw_mime` identifies a video container MIME type (`video/*` or
/// `RealMedia` container MIME `application/vnd.rn-realmedia` / `application/vnd.rn-realmedia-vbr`).
#[must_use]
pub fn is_video_container_mime(raw_mime: &str) -> bool {
    let essence = raw_mime.split(';').next().map_or("", str::trim);
    let prefix = essence.as_bytes().get(..6);
    if prefix.is_some_and(|head| head.eq_ignore_ascii_case(b"video/")) {
        return true;
    }
    essence.eq_ignore_ascii_case("application/vnd.rn-realmedia")
        || essence.eq_ignore_ascii_case("application/vnd.rn-realmedia-vbr")
}

/// Maps a relative file path's ASCII extension to a safe static `Content-Type` header value.
#[must_use]
pub fn mime_type_for_path(relative_path: &str) -> &'static str {
    let file_name = extract_relative_file_name(relative_path);
    let (_, extension) = split_file_name_stem_extension(file_name);
    let extension_bytes = extension.as_bytes();
    if extension_bytes.is_empty()
        || extension_bytes.len() > MAX_KNOWN_MIME_EXTENSION_BYTES
        || !extension_bytes.is_ascii()
    {
        return "application/octet-stream";
    }

    let mut lowered = [0_u8; MAX_KNOWN_MIME_EXTENSION_BYTES];
    for (slot, &byte) in lowered.iter_mut().zip(extension_bytes.iter()) {
        *slot = byte.to_ascii_lowercase();
    }

    match lowered.get(..extension_bytes.len()).unwrap_or_default() {
        b".css" => "text/css; charset=utf-8",
        b".htm" | b".html" => "text/html; charset=utf-8",
        b".js" | b".mjs" => "text/javascript; charset=utf-8",
        b".json" => "application/json; charset=utf-8",
        b".md" | b".nom" | b".txt" => "text/plain; charset=utf-8",
        b".srt" => "application/x-subrip; charset=utf-8",
        b".vtt" => "text/vtt; charset=utf-8",
        b".xhtml" => "application/xhtml+xml",
        b".xml" => "application/xml",
        b".xmp" => "application/rdf+xml",
        b".avif" => "image/avif",
        b".bmp" => "image/bmp",
        b".dng" => "image/x-adobe-dng",
        b".exr" => "image/x-exr",
        b".gif" => "image/gif",
        b".heic" => "image/heic",
        b".heif" => "image/heif",
        b".ico" => "image/x-icon",
        b".jpeg" | b".jpg" => "image/jpeg",
        b".jxl" => "image/jxl",
        b".kra" => "application/x-krita",
        b".png" => "image/png",
        b".psd" => "image/vnd.adobe.photoshop",
        b".qoi" => "image/qoi",
        b".svg" => "image/svg+xml",
        b".tga" => "image/x-tga",
        b".tif" | b".tiff" => "image/tiff",
        b".webp" => "image/webp",
        b".xcf" => "image/x-xcf",
        b".3gp" => "video/3gpp",
        b".avi" => "video/x-msvideo",
        b".flv" => "video/x-flv",
        b".m4v" => "video/x-m4v",
        b".mkv" => "video/x-matroska",
        b".mov" => "video/quicktime",
        b".mp4" => "video/mp4",
        b".mpeg" | b".mpg" => "video/mpeg",
        b".ogv" => "video/ogg",
        b".rm" => "application/vnd.rn-realmedia",
        b".webm" => "video/webm",
        b".wmv" => "video/x-ms-wmv",
        b".aac" => "audio/aac",
        b".flac" => "audio/flac",
        b".m4a" => "audio/mp4",
        b".mp3" => "audio/mpeg",
        b".ogg" => "audio/ogg",
        b".opus" => "audio/opus",
        b".wav" => "audio/wav",
        b".wma" => "audio/x-ms-wma",
        b".djvu" => "image/vnd.djvu",
        b".docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        b".eps" => "image/x-eps",
        b".epub" => "application/epub+zip",
        b".odp" => "application/vnd.oasis.opendocument.presentation",
        b".ods" => "application/vnd.oasis.opendocument.spreadsheet",
        b".odt" => "application/vnd.oasis.opendocument.text",
        b".pdf" => "application/pdf",
        b".pptx" => "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        b".ps" => "application/postscript",
        b".rtf" => "application/rtf",
        b".xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        b".3mf" => "model/3mf",
        b".blend" => "application/x-blender",
        b".glb" => "model/gltf-binary",
        b".gltf" => "model/gltf+json",
        b".obj" => "model/obj",
        b".stl" => "model/stl",
        b".otf" => "font/otf",
        b".ttf" => "font/ttf",
        b".woff" => "font/woff",
        b".woff2" => "font/woff2",
        _ => "application/octet-stream",
    }
}

/// Rewrites `relative_path` from `old_folder` to `new_folder`, strictly enforcing `/` boundaries.
///
/// Returns `None` when `old_folder` is empty or `relative_path` is not equal to or nested under `old_folder`.
#[must_use]
pub fn rewrite_relative_path_prefix(
    relative_path: &str,
    old_folder: &str,
    new_folder: &str,
) -> Option<String> {
    if old_folder.is_empty() || new_folder.is_empty() {
        return None;
    }
    if relative_path == old_folder {
        return Some(new_folder.to_owned());
    }
    let suffix = relative_path
        .strip_prefix(old_folder)
        .and_then(|rest| rest.strip_prefix('/'))?;
    let mut rewritten = String::with_capacity(new_folder.len() + 1 + suffix.len());
    rewritten.push_str(new_folder);
    rewritten.push('/');
    rewritten.push_str(suffix);
    Some(rewritten)
}

/// Splits a base file name into `(stem, extension_with_dot)` without mutating case.
///
/// Leading dotfiles (`.env`), extensionless files (`README`), and trailing dots (`draft.`)
/// keep the entire file name as `stem` and return an empty extension slice `""`.
#[must_use]
pub fn split_file_name_stem_extension(file_name: &str) -> (&str, &str) {
    let Some(dot_index) = file_name.rfind('.') else {
        return (file_name, "");
    };
    if dot_index == 0 || dot_index + 1 >= file_name.len() {
        return (file_name, "");
    }
    (
        file_name.get(..dot_index).unwrap_or(file_name),
        file_name.get(dot_index..).unwrap_or_default(),
    )
}

/// Returns true when `source_relative_path` is not root-anchored and every parent folder segment
/// satisfies [`is_valid_relative_path_segment`].
fn has_valid_parent_folder(source_relative_path: &str) -> bool {
    if source_relative_path.starts_with('/') {
        return false;
    }
    let parent = extract_relative_parent_folder(source_relative_path);
    parent.is_empty() || parent.split('/').all(is_valid_relative_path_segment)
}

/// Returns true when `character` is forbidden in a portable relative filename segment.
const fn is_forbidden_segment_character(character: char) -> bool {
    is_forbidden_control_or_bidi(character)
        || matches!(
            character,
            '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|'
        )
}

/// Returns true when a single `/` path segment is empty, dot-prefixed, or holds unsafe characters.
fn is_unsafe_relative_segment(segment: &str) -> bool {
    segment.is_empty()
        || segment.starts_with('.')
        || segment.chars().any(|character| {
            matches!(character, '\\' | ':') || is_forbidden_control_or_bidi(character)
        })
}

/// Returns true when `segment` matches a Windows reserved DOS device name (with or without extension
/// or space-before-dot suffix such as `CON .png`), including Latin-1 superscript `COM¹`-`COM³` and
/// `LPT¹`-`LPT³`.
fn is_windows_reserved_name(segment: &str) -> bool {
    let base = segment.split('.').next().unwrap_or(segment).trim_end();
    if base.eq_ignore_ascii_case("CON")
        || base.eq_ignore_ascii_case("PRN")
        || base.eq_ignore_ascii_case("AUX")
        || base.eq_ignore_ascii_case("NUL")
    {
        return true;
    }
    if let Some(prefix) = base.get(..3) {
        if prefix.eq_ignore_ascii_case("COM") || prefix.eq_ignore_ascii_case("LPT") {
            let suffix = base.get(3..).unwrap_or_default();
            return matches!(
                suffix,
                "1" | "2"
                    | "3"
                    | "4"
                    | "5"
                    | "6"
                    | "7"
                    | "8"
                    | "9"
                    | "\u{00B9}"
                    | "\u{00B2}"
                    | "\u{00B3}"
            );
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn segment_validator_accepts_portable_unicode_and_rejects_unsafe_inputs() {
        for valid in [
            "Welcome to Stratomicon.nom",
            "Meeting (Q4)",
            "Übersicht & Notes [2026].pdf",
            "archive.tar.gz",
            "item-1_draft",
        ] {
            assert!(
                is_valid_relative_path_segment(valid),
                "expected valid segment `{valid}`"
            );
        }

        for invalid in [
            "",
            "   ",
            ".",
            "..",
            ".hidden",
            ".stratomicon",
            "a/b",
            "a\\b",
            "bad:colon",
            "bad*star",
            "bad?question",
            "bad\"quote",
            "bad<lt",
            "bad>gt",
            "bad|pipe",
            "bad\0null",
            "bad\nline",
            "bad\x7fdel",
            "bad\u{0085}c1",
            "bad\u{202E}bidi",
            "bypass.nom.",
            "trailing.",
            " photo.png",
            "photo.png ",
            "CON",
            "CON.png",
            "CON .png",
            "NUL.txt",
            "PRN",
            "AUX.webp",
            "COM1.png",
            "LPT9.avif",
        ] {
            assert!(
                !is_valid_relative_path_segment(invalid),
                "expected invalid segment `{invalid:?}`"
            );
        }
    }

    #[test]
    fn split_extract_and_join_handle_root_nested_multi_dot_and_extensionless_names() {
        assert_eq!(extract_relative_file_name("welcome.nom"), "welcome.nom");
        assert_eq!(
            extract_relative_file_name("projects/q4/manual.pdf"),
            "manual.pdf"
        );
        assert_eq!(extract_relative_parent_folder("welcome.nom"), "");
        assert_eq!(
            extract_relative_parent_folder("projects/q4/manual.pdf"),
            "projects/q4"
        );

        assert_eq!(
            split_file_name_stem_extension("Welcome.nom"),
            ("Welcome", ".nom")
        );
        assert_eq!(
            split_file_name_stem_extension("manual.PDF"),
            ("manual", ".PDF")
        );
        assert_eq!(
            split_file_name_stem_extension("archive.tar.gz"),
            ("archive.tar", ".gz")
        );
        assert_eq!(split_file_name_stem_extension("README"), ("README", ""));
        assert_eq!(split_file_name_stem_extension(".env"), (".env", ""));
        assert_eq!(split_file_name_stem_extension("draft."), ("draft.", ""));

        assert_eq!(join_relative_path("", "note.nom"), "note.nom");
        assert_eq!(join_relative_path("///", "note.nom"), "note.nom");
        assert_eq!(
            join_relative_path("projects/q4/", "note.nom"),
            "projects/q4/note.nom"
        );
    }

    #[test]
    fn compose_moved_and_renamed_paths_preserve_extension_and_reject_unsafe_stems() {
        assert_eq!(
            compose_moved_relative_path("Welcome.nom", "projects/q4"),
            "projects/q4/Welcome.nom"
        );
        assert_eq!(
            compose_moved_relative_path("projects/q4/manual.pdf", ""),
            "manual.pdf"
        );

        assert_eq!(
            compose_renamed_relative_path("projects/Welcome.nom", "  Getting Started  "),
            Some("projects/Getting Started.nom".to_owned())
        );
        assert_eq!(
            compose_renamed_relative_path("docs/manual.pdf", "Design Spec"),
            Some("docs/Design Spec.pdf".to_owned())
        );
        assert_eq!(
            compose_renamed_relative_path("README", "Overview"),
            Some("Overview".to_owned())
        );
        assert_eq!(
            compose_renamed_relative_path("docs/archive.tar.gz", "backup.tar"),
            Some("docs/backup.tar.gz".to_owned())
        );
        assert_eq!(compose_renamed_relative_path("docs/bad.p*f", "Clean"), None);

        for invalid_stem in ["", "   ", ".hidden", "../escape", "sub/name", "bad*name"] {
            assert_eq!(
                compose_renamed_relative_path("docs/manual.pdf", invalid_stem),
                None,
                "invalid stem `{invalid_stem:?}` must be rejected"
            );
        }
        assert_eq!(compose_renamed_relative_path("", "Valid"), None);
    }

    #[test]
    fn folder_name_validator_and_composer_enforce_bounds_and_windows_reserved_names() {
        for valid in [
            "projects",
            "Meeting Notes (Q4)",
            "Übersicht 2026",
            "v1.2-release",
            "COM0",
            "LPT0",
            "console",
            "nullify",
        ] {
            assert!(
                is_valid_folder_name(valid),
                "expected valid folder name `{valid}`"
            );
        }

        let exact_limit = "a".repeat(MAX_FOLDER_NAME_BYTES);
        let over_limit = "a".repeat(MAX_FOLDER_NAME_BYTES + 1);
        assert!(is_valid_folder_name(&exact_limit), "N-byte name must pass");
        assert!(
            !is_valid_folder_name(&over_limit),
            "N+1-byte name must fail"
        );

        for invalid in [
            "",
            "   ",
            " leading",
            "trailing ",
            ".",
            "..",
            ".hidden",
            ".stratomicon",
            "trailing.",
            "double..",
            "sub/folder",
            "sub\\folder",
            "bad:colon",
            "bad*star",
            "bad?question",
            "bad\"quote",
            "bad<lt",
            "bad>gt",
            "bad|pipe",
            "bad\0null",
            "bad\nline",
            "bad\x7fdel",
            "bad\u{0085}c1",
            "bad\u{202E}bidi",
            "CON",
            "con",
            "Prn",
            "AUX",
            "NUL",
            "nul.txt",
            "COM1",
            "com9",
            "LPT1",
            "lpt9.backup",
        ] {
            assert!(
                !is_valid_folder_name(invalid),
                "expected invalid folder name `{invalid:?}`"
            );
        }

        assert_eq!(
            compose_renamed_folder_relative_path("projects", "  Work  "),
            Some("Work".to_owned())
        );
        assert_eq!(
            compose_renamed_folder_relative_path("projects/q4", "Sprint 1"),
            Some("projects/Sprint 1".to_owned())
        );
        assert_eq!(
            compose_renamed_folder_relative_path("a/b/c", "v2.0"),
            Some("a/b/v2.0".to_owned())
        );
        for bad in ["", "   ", ".hidden", "trail.", "a/b", "CON", ".."] {
            assert_eq!(
                compose_renamed_folder_relative_path("projects/q4", bad),
                None,
                "invalid folder rename `{bad:?}` must return None"
            );
        }
        assert_eq!(compose_renamed_folder_relative_path("", "valid"), None);
    }

    #[test]
    fn rewrite_relative_path_prefix_respects_slash_boundaries() {
        assert_eq!(
            rewrite_relative_path_prefix("projects", "projects", "work"),
            Some("work".to_owned())
        );
        assert_eq!(
            rewrite_relative_path_prefix("projects/q4/note.nom", "projects", "work"),
            Some("work/q4/note.nom".to_owned())
        );
        assert_eq!(
            rewrite_relative_path_prefix("projects/q4/note.nom", "projects/q4", "projects/q5"),
            Some("projects/q5/note.nom".to_owned())
        );
        assert_eq!(
            rewrite_relative_path_prefix("projects-extra/note.nom", "projects", "work"),
            None,
            "prefix rewrite must not bleed into sibling sharing a string prefix"
        );
        assert_eq!(
            rewrite_relative_path_prefix("other/note.nom", "projects", "work"),
            None
        );
        assert_eq!(
            rewrite_relative_path_prefix("projects/note.nom", "", "work"),
            None
        );
    }

    #[test]
    fn unsafe_relative_path_and_mime_type_helpers_cover_security_and_media_cases() {
        assert!(!has_unsafe_relative_path_pattern("ui/app-base.js"));
        assert!(!has_unsafe_relative_path_pattern("docs/my manual.pdf"));
        for bad in [
            "",
            "/leading.js",
            "trailing/",
            "ui//double.js",
            ".hidden",
            "ui/.hidden",
            "../escape.js",
            "ui/../escape.js",
            "ui\\win.js",
            "C:drive.js",
            "ui/bad\0.js",
            "ui/bad\x7f.js",
            "ui/bad\u{0085}.js",
            "ui/bad\u{202E}.js",
        ] {
            assert!(
                has_unsafe_relative_path_pattern(bad),
                "expected unsafe relative path `{bad:?}`"
            );
        }

        assert_eq!(mime_type_for_path("index.html"), "text/html; charset=utf-8");
        assert_eq!(
            mime_type_for_path("ui/pdf-viewer.js"),
            "text/javascript; charset=utf-8"
        );
        assert_eq!(
            mime_type_for_path("ui/module.MJS"),
            "text/javascript; charset=utf-8"
        );
        assert_eq!(mime_type_for_path("styles.css"), "text/css; charset=utf-8");
        assert_eq!(
            mime_type_for_path("manifest.json"),
            "application/json; charset=utf-8"
        );
        assert_eq!(mime_type_for_path("docs/paper.PDF"), "application/pdf");
        assert_eq!(mime_type_for_path("icon.svg"), "image/svg+xml");
        assert_eq!(mime_type_for_path("photo.png"), "image/png");
        assert_eq!(mime_type_for_path("photo.jpg"), "image/jpeg");
        assert_eq!(mime_type_for_path("photo.JPEG"), "image/jpeg");
        assert_eq!(mime_type_for_path("photo.webp"), "image/webp");
        assert_eq!(mime_type_for_path("photo.WEBP"), "image/webp");
        assert_eq!(mime_type_for_path("anim.gif"), "image/gif");
        assert_eq!(mime_type_for_path("bitmap.bmp"), "image/bmp");
        assert_eq!(mime_type_for_path("hero.avif"), "image/avif");
        assert_eq!(mime_type_for_path("hero.AVIF"), "image/avif");
        assert_eq!(mime_type_for_path("favicon.ico"), "image/x-icon");
        assert_eq!(
            mime_type_for_path("notes/readme.nom"),
            "text/plain; charset=utf-8"
        );
        assert_eq!(
            mime_type_for_path("subtitles/captions.srt"),
            "application/x-subrip; charset=utf-8"
        );
        assert_eq!(
            mime_type_for_path("subtitles/CAPTIONS.SRT"),
            "application/x-subrip; charset=utf-8"
        );
        assert_eq!(
            mime_type_for_path("subtitles/captions.vtt"),
            "text/vtt; charset=utf-8"
        );
        assert_eq!(
            mime_type_for_path("subtitles/CAPTIONS.VTT"),
            "text/vtt; charset=utf-8"
        );
        assert_eq!(
            mime_type_for_path("archive.bin"),
            "application/octet-stream"
        );
    }

    #[test]
    fn mime_type_for_path_maps_video_audio_extended_image_document_model_and_font_formats() {
        let expected_cases = [
            // Video
            ("media/clip.mp4", "video/mp4"),
            ("media/CLIP.MP4", "video/mp4"),
            ("media/movie.mkv", "video/x-matroska"),
            ("media/stream.webm", "video/webm"),
            ("media/camera.mov", "video/quicktime"),
            ("media/legacy.avi", "video/x-msvideo"),
            ("media/apple.m4v", "video/x-m4v"),
            ("media/flash.flv", "video/x-flv"),
            ("media/windows.wmv", "video/x-ms-wmv"),
            ("media/disc.mpg", "video/mpeg"),
            ("media/disc.MPEG", "video/mpeg"),
            ("media/open.ogv", "video/ogg"),
            ("media/mobile.3gp", "video/3gpp"),
            ("media/real.rm", "application/vnd.rn-realmedia"),
            ("media/REAL.RM", "application/vnd.rn-realmedia"),
            // Audio
            ("audio/song.mp3", "audio/mpeg"),
            ("audio/lossless.flac", "audio/flac"),
            ("audio/vorbis.ogg", "audio/ogg"),
            ("audio/voice.opus", "audio/opus"),
            ("audio/sample.wav", "audio/wav"),
            ("audio/podcast.m4a", "audio/mp4"),
            ("audio/track.aac", "audio/aac"),
            ("audio/legacy.wma", "audio/x-ms-wma"),
            // Extended images
            ("photos/iphone.heic", "image/heic"),
            ("photos/IPHONE.HEIF", "image/heif"),
            ("scans/page.tif", "image/tiff"),
            ("scans/page.TIFF", "image/tiff"),
            ("photos/nextgen.jxl", "image/jxl"),
            ("design/mockup.psd", "image/vnd.adobe.photoshop"),
            ("design/layers.xcf", "image/x-xcf"),
            ("art/painting.kra", "application/x-krita"),
            ("raw/capture.dng", "image/x-adobe-dng"),
            ("render/hdr.exr", "image/x-exr"),
            ("textures/sprite.tga", "image/x-tga"),
            ("textures/fast.qoi", "image/qoi"),
            // Documents
            ("books/novel.epub", "application/epub+zip"),
            (
                "office/report.docx",
                "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            ),
            (
                "office/budget.xlsx",
                "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            ),
            (
                "office/slides.pptx",
                "application/vnd.openxmlformats-officedocument.presentationml.presentation",
            ),
            (
                "office/letter.odt",
                "application/vnd.oasis.opendocument.text",
            ),
            (
                "office/table.ods",
                "application/vnd.oasis.opendocument.spreadsheet",
            ),
            (
                "office/deck.odp",
                "application/vnd.oasis.opendocument.presentation",
            ),
            ("office/notes.rtf", "application/rtf"),
            ("scans/book.djvu", "image/vnd.djvu"),
            ("print/diagram.ps", "application/postscript"),
            ("print/vector.eps", "image/x-eps"),
            // 3D models
            ("models/part.stl", "model/stl"),
            ("models/mesh.obj", "model/obj"),
            ("models/scene.glb", "model/gltf-binary"),
            ("models/scene.gltf", "model/gltf+json"),
            ("models/print.3mf", "model/3mf"),
            ("models/project.blend", "application/x-blender"),
            // Fonts
            ("fonts/regular.ttf", "font/ttf"),
            ("fonts/serif.otf", "font/otf"),
            ("fonts/web.woff", "font/woff"),
            ("fonts/web.WOFF2", "font/woff2"),
            // Fallbacks and edge inputs
            ("README", "application/octet-stream"),
            (".hidden", "application/octet-stream"),
            ("file.unknownextlong", "application/octet-stream"),
            ("unicode/photo.pñg", "application/octet-stream"),
        ];

        for (path, expected_mime) in expected_cases {
            assert_eq!(
                mime_type_for_path(path),
                expected_mime,
                "unexpected MIME mapping for `{path}`"
            );
        }
        assert!(is_video_container_mime("video/mp4"));
        assert!(is_video_container_mime("VIDEO/MPEG; codecs=mp2v"));
        assert!(is_video_container_mime("application/vnd.rn-realmedia"));
        assert!(is_video_container_mime("APPLICATION/VND.RN-REALMEDIA-VBR"));
        assert!(!is_video_container_mime("audio/mpeg"));
        assert!(!is_video_container_mime("image/png"));
        assert!(!is_video_container_mime("application/octet-stream"));
    }

    #[test]
    fn segment_and_folder_validators_reject_windows_superscript_device_names() {
        for reserved in [
            "COM\u{00B9}",
            "COM\u{00B2}.nom",
            "com\u{00B3} .png",
            "LPT\u{00B9}",
            "lpt\u{00B2}.pdf",
            "LPT\u{00B3}.txt",
        ] {
            assert!(
                !is_valid_relative_path_segment(reserved),
                "expected reserved Windows DOS device segment `{reserved}` to be rejected"
            );
            assert!(
                !is_valid_folder_name(reserved),
                "expected reserved Windows DOS device folder `{reserved}` to be rejected"
            );
        }
    }

    #[test]
    fn rename_composers_reject_unsafe_parents_and_trailing_space_extensions() {
        assert_eq!(
            compose_renamed_relative_path("docs/report.pdf ", "Clean"),
            None,
            "trailing whitespace in preserved extension must be rejected"
        );
        for unsafe_source in [
            "../escape/manual.pdf",
            "docs/../escape/manual.pdf",
            ".stratomicon/config.nom",
            "docs//sub/manual.pdf",
            "docs/a\0b/manual.pdf",
            "docs\\sub/manual.pdf",
            "CON/manual.pdf",
            "COM\u{00B9}/manual.pdf",
            "/etc/manual.pdf",
            "/manual.pdf",
        ] {
            assert_eq!(
                compose_renamed_relative_path(unsafe_source, "Clean"),
                None,
                "expected None for unsafe file rename source `{unsafe_source:?}`"
            );
        }
        for unsafe_folder in [
            "../escape/old",
            "docs/../escape/old",
            ".stratomicon/old",
            "docs//sub/old",
            "docs/a\0b/old",
            "docs\\sub/old",
            "CON/old",
            "LPT\u{00B2}/old",
            "/etc/old",
            "/old",
        ] {
            assert_eq!(
                compose_renamed_folder_relative_path(unsafe_folder, "Work"),
                None,
                "expected None for unsafe folder rename source `{unsafe_folder:?}`"
            );
        }
    }
}
