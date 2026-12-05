// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure, `std`-only URI percent-decoding, UTF-8 boundary truncation, and boolean env flag helpers.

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
    let mut output = Vec::with_capacity(bytes.len());
    let mut index: usize = 0;

    while index < bytes.len() {
        let current = bytes[index];
        if current == 0 {
            return Err(PercentDecodeError::NullByte);
        }
        if current == b'%' {
            let Some(high) = bytes.get(index + 1).copied().and_then(hex_nibble) else {
                return Err(PercentDecodeError::MalformedEscape);
            };
            let Some(low) = bytes.get(index + 2).copied().and_then(hex_nibble) else {
                return Err(PercentDecodeError::MalformedEscape);
            };
            let decoded_byte = (high << 4) | low;
            if decoded_byte == 0 {
                return Err(PercentDecodeError::NullByte);
            }
            output.push(decoded_byte);
            index += 3;
        } else {
            output.push(current);
            index += 1;
        }
    }

    String::from_utf8(output).map_err(|_| PercentDecodeError::InvalidUtf8)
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
    &text[..boundary]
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
            percent_decode_utf8("%FF%FE"),
            Err(PercentDecodeError::InvalidUtf8)
        );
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
}
