// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Canonical Stratomicon lowercase ASCII identifier validation and filename slug helpers.

use crate::uri;

/// Maximum permitted byte length for a Stratomicon config section suffix (`STRAT-CONFIG-005`:
/// `32` `<plugin_id>` + `2` `"::"` + `30` `<section>` = `64` `MAX_IDENTIFIER_BYTES`).
pub const MAX_CONFIG_SECTION_SUFFIX_BYTES: usize = 30;

/// Maximum permitted byte length for a Stratomicon identifier.
pub const MAX_IDENTIFIER_BYTES: usize = 64;

/// Maximum permitted byte length for a canonical plugin ID or ruleset namespace (`STRAT-PLUGIN-004`).
pub const MAX_PLUGIN_ID_BYTES: usize = 32;

/// Validates a `STRAT-CONFIG 0.10.0` plugin section suffix (`[a-z][a-z0-9-]{0,29}`, zero `_`).
#[must_use]
pub fn is_valid_config_section_suffix(candidate: &str) -> bool {
    is_valid_lowercase_hyphen_identifier(candidate, MAX_CONFIG_SECTION_SUFFIX_BYTES)
}

/// Validates a custom HTML element tag name per WHATWG HTML Section 4.13.2 (lowercase ASCII with at
/// least one hyphen, `3..=64` bytes, excluding the eight reserved HTML/SVG/MathML hyphenated names).
#[must_use]
pub fn is_valid_custom_element_tag(candidate: &str) -> bool {
    let bytes = candidate.as_bytes();
    if bytes.len() < 3 || bytes.len() > MAX_IDENTIFIER_BYTES {
        return false;
    }
    let Some(&first) = bytes.first() else {
        return false;
    };
    let Some(&last) = bytes.last() else {
        return false;
    };
    if !first.is_ascii_lowercase() || last == b'-' || !bytes.contains(&b'-') {
        return false;
    }
    if !bytes
        .iter()
        .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || *byte == b'-')
    {
        return false;
    }
    !matches!(
        candidate,
        "annotation-xml"
            | "color-profile"
            | "font-face"
            | "font-face-format"
            | "font-face-name"
            | "font-face-src"
            | "font-face-uri"
            | "missing-glyph"
    )
}

/// Validates a canonical lowercase ASCII identifier (`[a-z0-9][a-z0-9_-]*`, `1..=64` bytes).
#[must_use]
pub fn is_valid_identifier(candidate: &str) -> bool {
    let bytes = candidate.as_bytes();
    let Some((&first, rest)) = bytes.split_first() else {
        return false;
    };
    if bytes.len() > MAX_IDENTIFIER_BYTES || !(first.is_ascii_lowercase() || first.is_ascii_digit())
    {
        return false;
    }
    rest.iter().all(|byte| {
        byte.is_ascii_lowercase() || byte.is_ascii_digit() || *byte == b'-' || *byte == b'_'
    })
}

/// Validates a lowercase Layer 2 `.nom` directive (`<seg>` or `<seg>::<seg>`, `1..=64` ASCII bytes,
/// where `<seg>` matches `[a-z][a-z0-9_-]*`).
#[must_use]
pub fn is_valid_lowercase_directive(candidate: &str) -> bool {
    if candidate.is_empty() || candidate.len() > MAX_IDENTIFIER_BYTES {
        return false;
    }
    match candidate.split_once("::") {
        Some((namespace_part, local_part)) => {
            is_valid_lowercase_identifier(namespace_part)
                && is_valid_lowercase_identifier(local_part)
        }
        None => is_valid_lowercase_identifier(candidate),
    }
}

/// Validates a lowercase letter-prefixed single-segment identifier (`[a-z][a-z0-9_-]{0,63}`).
#[must_use]
pub fn is_valid_lowercase_identifier(candidate: &str) -> bool {
    let bytes = candidate.as_bytes();
    let Some((&first, rest)) = bytes.split_first() else {
        return false;
    };
    if bytes.len() > MAX_IDENTIFIER_BYTES || !first.is_ascii_lowercase() {
        return false;
    }
    rest.iter().all(|byte| {
        byte.is_ascii_lowercase() || byte.is_ascii_digit() || *byte == b'-' || *byte == b'_'
    })
}

/// Validates a canonical `STRAT-RULESET` namespace (`[a-z][a-z0-9-]{0,31}`, zero `_`).
#[must_use]
pub fn is_valid_namespace(candidate: &str) -> bool {
    is_valid_lowercase_hyphen_identifier(candidate, MAX_PLUGIN_ID_BYTES)
}

/// Validates a canonical `STRAT-PLUGIN` plugin identifier (`[a-z][a-z0-9-]{0,31}`, zero `_`, `!= "core"`).
#[must_use]
pub fn is_valid_plugin_id(candidate: &str) -> bool {
    is_valid_namespace(candidate) && candidate != "core"
}

/// Validates an external or optional-Core namespaced directive (`<namespace>::[a-z][a-z0-9_-]*`,
/// `<= 64` ASCII bytes, where `namespace` is a valid non-`"core"` plugin identifier).
#[must_use]
pub fn is_validly_prefixed_directive(directive: &str, namespace: &str) -> bool {
    if directive.len() > MAX_IDENTIFIER_BYTES || !is_valid_plugin_id(namespace) {
        return false;
    }
    let Some(local_suffix) = directive
        .strip_prefix(namespace)
        .and_then(|after_namespace| after_namespace.strip_prefix("::"))
    else {
        return false;
    };
    is_valid_lowercase_identifier(local_suffix)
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

    if slug.ends_with('-') {
        slug.pop();
    }
    if slug.is_empty() {
        return uri::truncate_utf8(fallback, max_bytes).to_owned();
    }
    slug
}

/// Validates a lowercase letter-prefixed ASCII identifier with hyphens only (`[a-z][a-z0-9-]*`).
fn is_valid_lowercase_hyphen_identifier(candidate: &str, max_bytes: usize) -> bool {
    let bytes = candidate.as_bytes();
    let Some((&first, rest)) = bytes.split_first() else {
        return false;
    };
    if bytes.len() > max_bytes || !first.is_ascii_lowercase() {
        return false;
    }
    rest.iter()
        .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || *byte == b'-')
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
        assert_eq!(sanitize_slug_token("trailing---", "vault", 32), "trailing");
        assert_eq!(sanitize_slug_token("anything", "fallback", 0), "");

        let umlaut_three = sanitize_slug_token("   ", "Übersicht", 3);
        assert!(
            umlaut_three.len() <= 3,
            "UTF-8 fallback must not exceed max_bytes: `{umlaut_three}`"
        );
        assert_eq!(umlaut_three, "Üb");

        let umlaut_one = sanitize_slug_token("   ", "Übersicht", 1);
        assert!(umlaut_one.len() <= 1);
        assert_eq!(umlaut_one, "");

        let cjk_five = sanitize_slug_token("!!!", "日本語", 5);
        assert!(
            cjk_five.len() <= 5,
            "multi-byte CJK fallback must respect UTF-8 byte cap: `{cjk_five}`"
        );
        assert_eq!(cjk_five, "日");
    }

    #[test]
    fn plugin_id_namespace_and_section_suffix_enforce_exact_strat_bounds() {
        assert!(is_valid_namespace("core"));
        assert!(is_valid_namespace("app-base"));
        assert!(is_valid_namespace(&"a".repeat(MAX_PLUGIN_ID_BYTES)));
        assert!(!is_valid_namespace(&"a".repeat(MAX_PLUGIN_ID_BYTES + 1)));
        assert!(!is_valid_namespace("has_underscore"));
        assert!(!is_valid_namespace("0-digit-lead"));
        assert!(!is_valid_namespace("Upper"));
        assert!(!is_valid_namespace(""));

        assert!(is_valid_plugin_id("app-base"));
        assert!(is_valid_plugin_id("pdf"));
        assert!(is_valid_plugin_id("mock-external"));
        assert!(is_valid_plugin_id(&"p".repeat(MAX_PLUGIN_ID_BYTES)));
        assert!(!is_valid_plugin_id("core"));
        assert!(!is_valid_plugin_id("my_plugin"));
        assert!(!is_valid_plugin_id("0plugin"));
        assert!(!is_valid_plugin_id(&"p".repeat(MAX_PLUGIN_ID_BYTES + 1)));

        assert!(is_valid_config_section_suffix("config"));
        assert!(is_valid_config_section_suffix("ui-2"));
        assert!(is_valid_config_section_suffix(
            &"s".repeat(MAX_CONFIG_SECTION_SUFFIX_BYTES)
        ));
        assert!(!is_valid_config_section_suffix(
            &"s".repeat(MAX_CONFIG_SECTION_SUFFIX_BYTES + 1)
        ));
        assert!(!is_valid_config_section_suffix("bad_suffix"));
        assert!(!is_valid_config_section_suffix("0suffix"));

        assert!(is_valid_lowercase_identifier("inspect_pdf"));
        assert!(is_valid_lowercase_identifier("blocks-outline"));
        assert!(!is_valid_lowercase_identifier("0invalid"));
        assert!(!is_valid_lowercase_identifier("_invalid"));
        assert!(!is_valid_lowercase_identifier("app-images::image"));

        assert!(is_valid_lowercase_directive("document"));
        assert!(is_valid_lowercase_directive("app-images::image"));
        assert!(is_valid_lowercase_directive("acme-ext::item_ref"));
        assert!(!is_valid_lowercase_directive("app-images:image"));
        assert!(!is_valid_lowercase_directive("app-images::"));
        assert!(!is_valid_lowercase_directive("::image"));
        assert!(!is_valid_lowercase_directive("app-images::0bad"));
        assert!(!is_valid_lowercase_directive("app-images::a::b"));
        assert!(!is_valid_lowercase_directive("App::image"));

        assert!(is_validly_prefixed_directive(
            "app-images::image",
            "app-images"
        ));
        assert!(is_validly_prefixed_directive(
            "acme-ext::item_ref",
            "acme-ext"
        ));
        assert!(!is_validly_prefixed_directive(
            "app-images_image",
            "app-images"
        ));
        assert!(!is_validly_prefixed_directive("app-images::", "app-images"));
        assert!(!is_validly_prefixed_directive(
            "app-images::0bad",
            "app-images"
        ));
        assert!(!is_validly_prefixed_directive("core::doc", "core"));
        assert!(!is_validly_prefixed_directive("acme-ext::card", "acme"));
    }

    #[test]
    fn custom_element_tag_rejects_whatwg_reserved_hyphenated_names() {
        for reserved in [
            "annotation-xml",
            "color-profile",
            "font-face",
            "font-face-format",
            "font-face-name",
            "font-face-src",
            "font-face-uri",
            "missing-glyph",
        ] {
            assert!(
                !is_valid_custom_element_tag(reserved),
                "reserved HTML/SVG/MathML name `{reserved}` must be rejected"
            );
        }
    }
}
