// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure, `std`-only URI percent-decoding, safe `http://`/`https://` URL and local-path validation,
//! single-line label sanitization, UTF-8 boundary truncation, and boolean env flag helpers.

use std::error::Error;
use std::fmt::{Display, Formatter, Result as FmtResult};

use crate::path::is_forbidden_control_or_bidi;

/// Maximum permitted UTF-8 byte length for a validated `http://` or `https://` URL (`STRAT-RULESET-008`).
pub const MAX_HTTP_URL_BYTES: usize = 2_048;

/// Maximum permitted UTF-8 byte length for a validated inline local path target.
pub const MAX_INLINE_LOCAL_PATH_BYTES: usize = 2_048;

/// Error raised when percent-decoding a URI segment or relative path fails safety validation.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum PercentDecodeError {
    /// Decoded bytes did not form valid UTF-8.
    InvalidUtf8,
    /// Encountered a truncated or non-hexadecimal `%XX` escape sequence.
    MalformedEscape,
    /// Encountered a decoded `%00` or raw NUL byte.
    NullByte,
}

impl Display for PercentDecodeError {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        match self {
            Self::InvalidUtf8 => formatter.write_str("percent-decoded bytes are not valid UTF-8"),
            Self::MalformedEscape => formatter.write_str("malformed percent-encoding escape"),
            Self::NullByte => formatter.write_str("forbidden NUL byte in URI input"),
        }
    }
}

impl Error for PercentDecodeError {}

/// Returns true when an optional environment variable string is an explicit truthy flag
/// (`1`, `true`, `yes`, or `on`, ASCII case-insensitive after trimming).
#[must_use]
pub fn is_truthy_env_flag(raw_value: Option<&str>) -> bool {
    let Some(trimmed) = raw_value.map(str::trim) else {
        return false;
    };
    trimmed == "1"
        || trimmed.eq_ignore_ascii_case("true")
        || trimmed.eq_ignore_ascii_case("yes")
        || trimmed.eq_ignore_ascii_case("on")
}

/// Returns true when `raw` is a safe `http://` or `https://` URL (`1..=2_048` bytes, non-empty
/// authority without `@` userinfo, valid optional port, zero whitespace/backslash/control/`BiDi`).
#[must_use]
pub fn is_valid_http_url(raw: &str) -> bool {
    if raw.is_empty() || raw.len() > MAX_HTTP_URL_BYTES {
        return false;
    }
    let after_scheme = if let Some(rest) = raw.strip_prefix("http://") {
        rest
    } else if let Some(rest) = raw.strip_prefix("https://") {
        rest
    } else {
        return false;
    };
    if raw
        .bytes()
        .any(|byte| byte <= 0x20 || byte == 0x7F || byte == b'\\')
    {
        return false;
    }
    if !raw.is_ascii() && raw.chars().any(is_forbidden_control_or_bidi) {
        return false;
    }
    let authority = after_scheme
        .split(['/', '?', '#'])
        .next()
        .unwrap_or(after_scheme);
    is_valid_url_authority(authority)
}

/// Returns true when `raw` is a safe inline local-path link target (`file:///...`, Unix `/...`,
/// home `~/...`, or Windows `C:/...` / `C:\...`), rejecting traversal (`..`), UNC/network hosts,
/// and forbidden control/`BiDi` characters.
#[must_use]
pub fn is_valid_inline_local_path(raw: &str) -> bool {
    if raw.is_empty() || raw.len() > MAX_INLINE_LOCAL_PATH_BYTES || raw.trim() != raw {
        return false;
    }
    if has_forbidden_local_path_scalar(raw) {
        return false;
    }
    if raw.starts_with("file:///") {
        if raw.contains(' ') {
            return false;
        }
        return normalize_file_uri_to_local_path(raw).is_some();
    }
    if raw.starts_with("file://") {
        return false;
    }
    if !has_supported_local_path_prefix(raw) {
        return false;
    }
    !has_parent_traversal_segment(raw)
}

/// Decodes a `file:///...` URI into a validated local OS path string, rejecting non-empty hosts,
/// UNC or mixed-separator prefixes, drive-relative Windows targets, raw spaces, malformed escapes,
/// traversal (`..`), and control/`BiDi` scalars.
#[must_use]
pub fn normalize_file_uri_to_local_path(raw: &str) -> Option<String> {
    if raw.len() > MAX_INLINE_LOCAL_PATH_BYTES
        || raw.trim() != raw
        || raw.contains(' ')
        || !raw.starts_with("file:///")
    {
        return None;
    }
    let encoded_path = raw.strip_prefix("file://")?;
    if encoded_path.is_empty() || has_forbidden_local_path_scalar(encoded_path) {
        return None;
    }
    let decoded = percent_decode_utf8(encoded_path).ok()?;
    if decoded.is_empty()
        || decoded.len() > MAX_INLINE_LOCAL_PATH_BYTES
        || decoded.trim() != decoded
        || has_forbidden_local_path_scalar(&decoded)
        || is_bare_windows_drive_uri_path(&decoded)
    {
        return None;
    }
    let normalized = strip_leading_slash_from_windows_drive(&decoded);
    if starts_with_double_path_separator(normalized) {
        return None;
    }
    if has_parent_traversal_segment(normalized) {
        return None;
    }
    Some(normalized.to_owned())
}

/// Percent-decodes raw URI bytes into UTF-8 while rejecting malformed escapes and NUL bytes.
///
/// # Errors
///
/// Returns [`PercentDecodeError`] on malformed `%XX` escapes, NUL bytes, or invalid UTF-8.
pub fn percent_decode_utf8(raw: &str) -> Result<String, PercentDecodeError> {
    let bytes = raw.as_bytes();
    if !bytes.contains(&b'%') {
        if bytes.contains(&0) {
            return Err(PercentDecodeError::NullByte);
        }
        return Ok(raw.to_owned());
    }

    let mut output = Vec::with_capacity(bytes.len());
    let mut index: usize = 0;

    while let Some(&current) = bytes.get(index) {
        if current == 0 {
            return Err(PercentDecodeError::NullByte);
        }
        if current == b'%' {
            let decoded_byte = decode_percent_escape(bytes, index)?;
            output.push(decoded_byte);
            index += 3;
        } else {
            output.push(current);
            index += 1;
        }
    }

    String::from_utf8(output).map_err(|_| PercentDecodeError::InvalidUtf8)
}

/// Maps ASCII line breaks/tabs to spaces, strips forbidden control/`BiDi` characters, trims
/// outer whitespace, and clamps the result to at most `max_bytes` UTF-8 bytes on a char boundary.
#[must_use]
pub fn sanitize_single_line_label(raw: &str, max_bytes: usize) -> String {
    if max_bytes == 0 || raw.is_empty() {
        return String::new();
    }
    let mut sanitized = String::with_capacity(raw.len().min(max_bytes));
    for character in raw.chars() {
        let mapped = if matches!(character, '\n' | '\r' | '\t') {
            ' '
        } else if is_forbidden_control_or_bidi(character) {
            continue;
        } else {
            character
        };
        if sanitized.is_empty() && mapped.is_whitespace() {
            continue;
        }
        if sanitized.len().saturating_add(mapped.len_utf8()) > max_bytes {
            break;
        }
        sanitized.push(mapped);
    }
    let trimmed_len = sanitized.trim_end().len();
    sanitized.truncate(trimmed_len);
    sanitized
}

/// Truncates `text` to at most `max_bytes` along a valid UTF-8 character boundary.
#[must_use]
pub fn truncate_utf8(text: &str, max_bytes: usize) -> &str {
    if text.len() <= max_bytes {
        return text;
    }
    let mut boundary = max_bytes;
    while boundary > 0 && !text.is_char_boundary(boundary) {
        boundary -= 1;
    }
    text.get(..boundary).unwrap_or_default()
}

/// Decodes one `%XX` escape sequence starting at `percent_index`, rejecting malformed hex or NUL.
fn decode_percent_escape(bytes: &[u8], percent_index: usize) -> Result<u8, PercentDecodeError> {
    let Some(high) = bytes.get(percent_index + 1).copied().and_then(hex_nibble) else {
        return Err(PercentDecodeError::MalformedEscape);
    };
    let Some(low) = bytes.get(percent_index + 2).copied().and_then(hex_nibble) else {
        return Err(PercentDecodeError::MalformedEscape);
    };
    let decoded_byte = (high << 4) | low;
    if decoded_byte == 0 {
        return Err(PercentDecodeError::NullByte);
    }
    Ok(decoded_byte)
}

/// Returns true when `text` contains any `..` path segment across `/` or `\` separators.
fn has_parent_traversal_segment(text: &str) -> bool {
    text.split(['/', '\\']).any(|segment| segment == "..")
}

/// Returns true when `text` contains control characters, line breaks, tabs, or `BiDi` overrides.
fn has_forbidden_local_path_scalar(text: &str) -> bool {
    text.chars().any(|character| {
        matches!(character, '\r' | '\n' | '\t') || is_forbidden_control_or_bidi(character)
    })
}

/// Returns true when `raw` begins with a supported local-path root (`/`, `~`, `~/`, `~\`, or `X:/` / `X:\`)
/// without allowing UNC/mixed-separator prefixes or home-relative suffixes resetting to a root or drive.
fn has_supported_local_path_prefix(raw: &str) -> bool {
    if raw.starts_with('/') {
        return !starts_with_double_path_separator(raw);
    }
    if raw == "~" {
        return true;
    }
    if let Some(rest) = raw.strip_prefix("~/").or_else(|| raw.strip_prefix("~\\")) {
        let rest_bytes = rest.as_bytes();
        let starts_with_drive =
            rest_bytes.len() >= 2 && rest_bytes[0].is_ascii_alphabetic() && rest_bytes[1] == b':';
        return !rest.starts_with('/') && !rest.starts_with('\\') && !starts_with_drive;
    }
    let bytes = raw.as_bytes();
    bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && matches!(bytes[2], b'/' | b'\\')
}

/// Returns true when a decoded `file:///` path represents a bare or drive-relative Windows path
/// (`/C:`, `/C:Windows/System32`, `/c:rel.txt`) lacking a `/` or `\` separator after `<drive>:`.
fn is_bare_windows_drive_uri_path(path: &str) -> bool {
    let bytes = path.as_bytes();
    bytes.len() >= 3
        && bytes[0] == b'/'
        && bytes[1].is_ascii_alphabetic()
        && bytes[2] == b':'
        && !matches!(bytes.get(3), Some(b'/' | b'\\'))
}

/// Returns true when `path` begins with two consecutive `/` or `\` separators in any combination
/// (blocking UNC and mixed-separator network paths such as `//host`, `\\host`, `/\host`, or `\/host`).
fn starts_with_double_path_separator(path: &str) -> bool {
    matches!(path.as_bytes(), [b'/' | b'\\', b'/' | b'\\', ..])
}

/// Converts a single ASCII hexadecimal digit byte to its `0..=15` nibble value.
const fn hex_nibble(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

/// Validates URL authority (`host[:port]` with zero `@` userinfo) per `STRAT-RULESET-008`.
fn is_valid_url_authority(authority: &str) -> bool {
    if authority.is_empty() || authority.contains('@') {
        return false;
    }
    if let Some(after_open) = authority.strip_prefix('[') {
        let Some((interior, trailing)) = after_open.split_once(']') else {
            return false;
        };
        if interior.is_empty() || interior.contains('[') || interior.contains(']') {
            return false;
        }
        if trailing.is_empty() {
            return true;
        }
        let Some(port) = trailing.strip_prefix(':') else {
            return false;
        };
        return is_valid_url_port(port);
    }
    if authority.contains('[') || authority.contains(']') {
        return false;
    }
    match authority.split_once(':') {
        Some((host, port)) => !host.is_empty() && is_valid_url_port(port),
        None => true,
    }
}

/// Validates an optional URL port (`1..=5` ASCII digits without leading zero representing `1..=65535`).
fn is_valid_url_port(port: &str) -> bool {
    let Some((&first, rest)) = port.as_bytes().split_first() else {
        return false;
    };
    if port.len() > 5 || !(b'1'..=b'9').contains(&first) || !rest.iter().all(u8::is_ascii_digit) {
        return false;
    }
    port.parse::<u16>().is_ok_and(|value| value >= 1)
}

/// Strips the leading `/` from a decoded Windows drive `file:///C:/...` path (leaving Unix paths intact).
fn strip_leading_slash_from_windows_drive(path: &str) -> &str {
    let bytes = path.as_bytes();
    if bytes.len() >= 4
        && bytes[0] == b'/'
        && bytes[1].is_ascii_alphabetic()
        && bytes[2] == b':'
        && matches!(bytes[3], b'/' | b'\\')
    {
        &path[1..]
    } else {
        path
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn percent_decode_handles_utf8_and_rejects_malformed_null_and_invalid_utf8() {
        assert_eq!(
            percent_decode_utf8("docs/plain-Übersicht.pdf"),
            Ok("docs/plain-Übersicht.pdf".to_owned())
        );
        assert_eq!(
            percent_decode_utf8("docs/my%20manual%20%C3%9C.pdf"),
            Ok("docs/my manual Ü.pdf".to_owned())
        );
        assert_eq!(
            percent_decode_utf8("bad%2"),
            Err(PercentDecodeError::MalformedEscape)
        );
        assert_eq!(
            percent_decode_utf8("bad%ZZ"),
            Err(PercentDecodeError::MalformedEscape)
        );
        assert_eq!(
            percent_decode_utf8("bad%00.js"),
            Err(PercentDecodeError::NullByte)
        );
        assert_eq!(
            percent_decode_utf8("bad\0.js"),
            Err(PercentDecodeError::NullByte)
        );
        assert_eq!(
            percent_decode_utf8("bad%20\0.js"),
            Err(PercentDecodeError::NullByte)
        );
        assert_eq!(
            percent_decode_utf8("%FF%FE"),
            Err(PercentDecodeError::InvalidUtf8)
        );

        for variant in [
            PercentDecodeError::InvalidUtf8,
            PercentDecodeError::MalformedEscape,
            PercentDecodeError::NullByte,
        ] {
            assert_ne!(variant.to_string(), "");
            let error_ref: &dyn Error = &variant;
            assert!(error_ref.source().is_none());
        }
    }

    #[test]
    fn truthy_env_flag_matches_only_explicit_truthy_tokens() {
        for truthy in ["1", "true", "TRUE", " yes ", "On"] {
            assert!(
                is_truthy_env_flag(Some(truthy)),
                "expected truthy `{truthy}`"
            );
        }
        assert!(!is_truthy_env_flag(None));
        for falsy in ["", "   ", "0", "false", "no", "off", "2"] {
            assert!(!is_truthy_env_flag(Some(falsy)), "expected falsy `{falsy}`");
        }
    }

    #[test]
    fn truncate_utf8_respects_multibyte_char_boundaries() {
        assert_eq!(truncate_utf8("hello", 10), "hello");
        assert_eq!(truncate_utf8("hello", 3), "hel");
        assert_eq!(truncate_utf8("Übersicht", 0), "");
        assert_eq!(truncate_utf8("Übersicht", 1), "");
        assert_eq!(truncate_utf8("Übersicht", 2), "Ü");
        assert_eq!(truncate_utf8("Übersicht", 3), "Üb");
    }

    #[test]
    fn sanitize_single_line_label_strips_controls_bidi_trims_and_clamps_utf8() {
        let dirty = "bad\x1b[31m\nerror\r\t\u{202E}\u{009B}\0detail";
        assert_eq!(
            sanitize_single_line_label(dirty, 512),
            "bad[31m error  detail"
        );

        let only_forbidden = "\0\x1b\u{202E}\u{009B}\r\n\t  ";
        assert_eq!(sanitize_single_line_label(only_forbidden, 128), "");
        assert_eq!(sanitize_single_line_label("hello", 0), "");

        assert_eq!(
            sanitize_single_line_label("  \0\x1b  hello  \r\n", 5),
            "hello"
        );

        let multibyte = "é".repeat(10);
        let clamped_odd = sanitize_single_line_label(&multibyte, 5);
        assert_eq!(clamped_odd, "éé");
        assert!(clamped_odd.len() <= 5);

        let clamped_even = sanitize_single_line_label(&multibyte, 6);
        assert_eq!(clamped_even, "ééé");
        assert_eq!(clamped_even.len(), 6);
    }

    #[test]
    fn http_url_validator_enforces_schemes_authority_ports_controls_and_bounds() {
        for valid in [
            "http://example.com",
            "https://example.com/spec?a=1#top",
            "http://[::1]:8080/api",
            "http://[::1]",
            "https://example.com:65535/a@b",
            "https://en.wikipedia.org/wiki/Rust_(programming_language)",
        ] {
            assert!(is_valid_http_url(valid), "expected valid url `{valid}`");
        }
        let max_url = format!(
            "https://example.com/{}",
            "a".repeat(MAX_HTTP_URL_BYTES - 20)
        );
        assert_eq!(max_url.len(), MAX_HTTP_URL_BYTES);
        assert!(is_valid_http_url(&max_url));
        assert!(!is_valid_http_url(&format!("{max_url}a")));

        for invalid in [
            "",
            "javascript:alert(1)",
            "data:text/html,hi",
            "file:///etc/passwd",
            "ftp://example.com",
            "HTTPS://example.com",
            "http://",
            "http://user@example.com",
            "http://user:pass@example.com/path",
            "http://example.com:/",
            "http://example.com:0/",
            "http://example.com:080/",
            "http://example.com:65536/",
            "http://[]/",
            "http://[::1]extra/",
            "http://[::1]:/",
            "http://a:b:c/",
            "http://example.com/a b",
            "http://example.com/a\\b",
            "http://example.com/\x01",
            "http://example.com/\x7F",
            "https://example.com/\u{202E}evil",
        ] {
            assert!(
                !is_valid_http_url(invalid),
                "expected invalid url `{invalid}`"
            );
        }
    }

    #[test]
    fn inline_local_path_validator_and_file_uri_decoder_enforce_safety_rules() {
        for valid in [
            "/home/stefan/docs",
            "/home/stefan/My Project/notes",
            "/",
            "~",
            "~/Documents/Stratomicon",
            "C:/Users/Stefan/Docs",
            "C:\\Users\\Stefan\\Docs",
            "file:///home/stefan/My%20Docs",
            "file:///C:/Users/Stefan/Docs",
        ] {
            assert!(
                is_valid_inline_local_path(valid),
                "expected valid inline local path `{valid}`"
            );
        }

        assert_eq!(
            normalize_file_uri_to_local_path("file:///home/stefan/My%20Docs"),
            Some("/home/stefan/My Docs".to_owned())
        );
        assert_eq!(
            normalize_file_uri_to_local_path("file:///C:/Users/Stefan/My%20Docs"),
            Some("C:/Users/Stefan/My Docs".to_owned())
        );
        assert_eq!(
            normalize_file_uri_to_local_path("file://evil.example/share/doc"),
            None
        );
        assert_eq!(
            normalize_file_uri_to_local_path("file:////server/share"),
            None
        );
        assert_eq!(
            normalize_file_uri_to_local_path("file:///%5C%5Cserver%5Cshare"),
            None
        );
        assert_eq!(
            normalize_file_uri_to_local_path("file:///\\server\\share"),
            None
        );
        assert_eq!(normalize_file_uri_to_local_path("file:///C:"), None);
        assert_eq!(
            normalize_file_uri_to_local_path("file:///home/has space"),
            None
        );
        assert_eq!(
            normalize_file_uri_to_local_path("file:///home/trailing%20"),
            None
        );
        assert_eq!(
            normalize_file_uri_to_local_path("file:///home/%2e%2e/etc"),
            None
        );

        for invalid in [
            "",
            "relative/path",
            " /leading/space",
            "/trailing/space ",
            "//server/share",
            "\\\\server\\share",
            "/\\server\\share",
            "/\\\\server\\share",
            "\\/server/share",
            "~//etc/passwd",
            "~\\\\\\server\\share",
            "~/C:/Windows",
            "~\\C:\\Windows",
            "C:",
            "file:///C:",
            "file:///C:Windows/System32",
            "file:///c:rel.txt",
            "file:///D%3Arel.txt",
            "file://host/share",
            "file:////server/share",
            "file:///%5C%5Cserver%5Cshare",
            "file:///\\server\\share",
            "file:///home/has space",
            "/home/../etc/passwd",
            "~/docs/../secret",
            "C:/Users/../Windows",
            "/home/\0null",
            "/home/\u{202E}bidi",
            "https://example.com",
            "javascript:alert(1)",
            &format!("/{}", "a".repeat(MAX_INLINE_LOCAL_PATH_BYTES)),
        ] {
            assert!(
                !is_valid_inline_local_path(invalid),
                "expected invalid inline local path `{invalid}`"
            );
        }
    }

    #[test]
    fn normalize_file_uri_rejects_drive_relative_windows_paths_and_accepts_rooted_drives() {
        for rejected in [
            "file:///C:",
            "file:///c:",
            "file:///C:Windows/System32",
            "file:///c:rel.txt",
            "file:///Z:nested/file.nom",
            "file:///D%3Arel.txt",
            "file:///C:foo\\bar",
        ] {
            assert_eq!(
                normalize_file_uri_to_local_path(rejected),
                None,
                "expected drive-relative URI rejection for `{rejected}`"
            );
            assert!(
                !is_valid_inline_local_path(rejected),
                "expected inline local path rejection for `{rejected}`"
            );
        }

        assert_eq!(
            normalize_file_uri_to_local_path("file:///C:/"),
            Some("C:/".to_owned())
        );
        assert_eq!(
            normalize_file_uri_to_local_path("file:///C:%5CUsers%5CStefan"),
            Some("C:\\Users\\Stefan".to_owned())
        );
    }
}
