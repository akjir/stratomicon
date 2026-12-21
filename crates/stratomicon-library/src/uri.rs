// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure, `std`-only URI percent-decoding, single-line label sanitization, UTF-8 boundary
//! truncation, and boolean env flag helpers.

use std::error::Error;
use std::fmt::{Display, Formatter, Result as FmtResult};

use crate::path::is_forbidden_control_or_bidi;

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

/// Converts a single ASCII hexadecimal digit byte to its `0..=15` nibble value.
const fn hex_nibble(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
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
            assert!(!variant.to_string().is_empty());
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
}
