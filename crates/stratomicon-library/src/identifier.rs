// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Canonical Stratomicon lowercase ASCII identifier validation and filename slug helpers.

/// Maximum permitted byte length for a Stratomicon identifier.
pub const MAX_IDENTIFIER_BYTES: usize = 64;

/// Validates a custom HTML element tag name (lowercase ASCII with at least one hyphen, `3..=64` bytes).
#[must_use]
pub fn is_valid_custom_element_tag(candidate: &str) -> bool {
    let bytes = candidate.as_bytes();
    if bytes.len() < 3 || bytes.len() > MAX_IDENTIFIER_BYTES {
        return false;
    }
    if !bytes[0].is_ascii_lowercase() || !bytes.contains(&b'-') {
        return false;
    }
    if bytes[bytes.len() - 1] == b'-' {
        return false;
    }
    bytes
        .iter()
        .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || *byte == b'-')
}

/// Validates a canonical lowercase ASCII identifier (`[a-z0-9][a-z0-9_-]*`, `1..=64` bytes).
#[must_use]
pub fn is_valid_identifier(candidate: &str) -> bool {
    let bytes = candidate.as_bytes();
    if bytes.is_empty() || bytes.len() > MAX_IDENTIFIER_BYTES {
        return false;
    }
    if !(bytes[0].is_ascii_lowercase() || bytes[0].is_ascii_digit()) {
        return false;
    }
    bytes.iter().all(|byte| {
        byte.is_ascii_lowercase() || byte.is_ascii_digit() || *byte == b'-' || *byte == b'_'
    })
}

/// Sanitizes an arbitrary string into a safe lowercase filename slug token (`[a-z0-9_-]+`).
#[must_use]
pub fn sanitize_slug_token(raw: &str, fallback: &str, max_bytes: usize) -> String {
    if max_bytes == 0 {
        return String::new();
    }

    let mut slug = String::with_capacity(raw.len().min(max_bytes));
    let mut previous_was_hyphen = false;

    for byte in raw.bytes() {
        if slug.len() >= max_bytes {
            break;
        }
        if byte.is_ascii_alphanumeric() || byte == b'_' {
            slug.push(char::from(byte.to_ascii_lowercase()));
            previous_was_hyphen = false;
        } else if !slug.is_empty() && !previous_was_hyphen {
            slug.push('-');
            previous_was_hyphen = true;
        }
    }

    let trimmed = slug.trim_matches('-');
    if trimmed.is_empty() {
        fallback.chars().take(max_bytes).collect()
    } else {
        trimmed.to_owned()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn custom_element_tag_validation_enforces_hyphen_charset_and_bounds() {
        assert!(is_valid_custom_element_tag("a-b"));
        assert!(is_valid_custom_element_tag("stratomicon-pdf-viewer"));
        assert!(is_valid_custom_element_tag(&format!(
            "a-{}",
            "b".repeat(MAX_IDENTIFIER_BYTES - 2)
        )));

        for invalid in [
            "",
            "ab",
            "div",
            "a-",
            "-a",
            "0-tag",
            "My-Tag",
            "my_tag-1",
            &format!("a-{}", "b".repeat(MAX_IDENTIFIER_BYTES - 1)),
        ] {
            assert!(
                !is_valid_custom_element_tag(invalid),
                "expected invalid custom element tag `{invalid}`"
            );
        }
    }

    #[test]
    fn identifier_validation_enforces_charset_and_exact_bounds() {
        assert!(is_valid_identifier("a"));
        assert!(is_valid_identifier("0_valid-id"));
        assert!(is_valid_identifier(&"a".repeat(MAX_IDENTIFIER_BYTES - 1)));
        assert!(is_valid_identifier(&"a".repeat(MAX_IDENTIFIER_BYTES)));

        let invalid = [
            "",
            "-leading",
            "_leading",
            "Upper",
            "has space",
            "has.dot",
            "has/slash",
            &"a".repeat(MAX_IDENTIFIER_BYTES + 1),
        ];
        for candidate in invalid {
            assert!(
                !is_valid_identifier(candidate),
                "expected invalid identifier `{candidate}`"
            );
        }
    }

    #[test]
    fn sanitize_slug_token_strips_unsafe_characters_and_applies_bounds() {
        assert_eq!(
            sanitize_slug_token("My Vault / 2026!", "vault", 32),
            "my-vault-2026"
        );
        assert_eq!(sanitize_slug_token("   ...   ", "default", 32), "default");
        assert_eq!(sanitize_slug_token("Linux_X64", "unknown", 32), "linux_x64");
        assert_eq!(sanitize_slug_token("abcdefghij", "fallback", 5), "abcde");
        assert_eq!(sanitize_slug_token("../../../etc", "vault", 32), "etc");
    }
}
