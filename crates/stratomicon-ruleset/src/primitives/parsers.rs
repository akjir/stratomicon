// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Single-pass `O(L)` lexical token extractors, primitive scalar parsers, URL checks, and
//! directive/namespace predicates (`STRAT-RULESET-004`, `STRAT-RULESET-008`, `STRAT-RULESET-010`).

use stratomicon_library::identifier;
use stratomicon_library::nom_base::model::ArgumentToken;
use stratomicon_library::NOM_MAX_DIRECTIVE_LEN;

use crate::model::MAX_URL_BYTES;

/// Extracts a borrowed `BareWord` slice when `token` is unquoted.
#[must_use]
pub(crate) fn bare_word(token: &ArgumentToken) -> Option<&str> {
    match token {
        ArgumentToken::BareWord(raw) => Some(raw.as_str()),
        ArgumentToken::QuotedString(_) => None,
    }
}

/// Returns true when `directive` is a reserved `NOM Base` or ruleset keyword (`STRAT-RULESET-004`).
#[must_use]
pub(crate) fn is_reserved_directive(directive: &str) -> bool {
    matches!(directive, "NOM" | "deleted" | "ruleset")
}

/// Returns true when `raw` matches `[a-z][a-z0-9_-]{0,63}` (`STRAT-RULESET-005`).
#[must_use]
pub(crate) fn is_valid_lowercase_directive(raw: &str) -> bool {
    identifier::is_valid_lowercase_identifier(raw)
}

/// Returns true when `raw` matches `<namespace>` (`[a-z][a-z0-9-]{0,31}`, `_` forbidden).
#[must_use]
pub(crate) fn is_valid_namespace(raw: &str) -> bool {
    identifier::is_valid_namespace(raw)
}

/// Returns true when `raw` is a safe `http://` or `https://` URL per `STRAT-RULESET-008`.
#[must_use]
pub(crate) fn is_valid_url(raw: &str) -> bool {
    if raw.is_empty() || raw.len() > MAX_URL_BYTES {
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
    let authority = after_scheme
        .split(['/', '?', '#'])
        .next()
        .unwrap_or(after_scheme);
    is_valid_url_authority(authority)
}

/// Returns true when `directive` is validly prefixed `<namespace>_[a-z][a-z0-9_-]*` (`<= 64` bytes).
#[must_use]
pub(crate) fn is_validly_prefixed_directive(directive: &str, namespace: &str) -> bool {
    if directive.len() > NOM_MAX_DIRECTIVE_LEN || !is_valid_namespace(namespace) {
        return false;
    }
    let Some(after_namespace) = directive.strip_prefix(namespace) else {
        return false;
    };
    let Some(local_suffix) = after_namespace.strip_prefix('_') else {
        return false;
    };
    is_valid_lowercase_directive(local_suffix)
}

/// Parses exact lowercase `true` or `false` (`STRAT-RULESET-008`).
#[must_use]
pub(crate) fn parse_bool(raw: &str) -> Option<bool> {
    match raw {
        "true" => Some(true),
        "false" => Some(false),
        _ => None,
    }
}

/// Parses a strict finite IEEE-754 `f64` decimal literal (`STRAT-RULESET-008`).
#[must_use]
pub(crate) fn parse_float(raw: &str) -> Option<f64> {
    if !is_valid_float_lexical(raw) {
        return None;
    }
    let value = raw.parse::<f64>().ok()?;
    value.is_finite().then_some(value)
}

/// Parses a strict signed 64-bit decimal integer (`0` or `[-]?[1-9][0-9]*`, `STRAT-RULESET-008`).
#[must_use]
pub(crate) fn parse_int(raw: &str) -> Option<i64> {
    if raw == "0" {
        return Some(0);
    }
    let digits = raw.strip_prefix('-').unwrap_or(raw);
    let (first, rest) = digits.as_bytes().split_first()?;
    if !(b'1'..=b'9').contains(first) || !rest.iter().all(u8::is_ascii_digit) {
        return None;
    }
    raw.parse::<i64>().ok()
}

/// Extracts a borrowed `QuotedString` slice when `token` is double-quoted.
#[must_use]
pub(crate) fn quoted_string(token: &ArgumentToken) -> Option<&str> {
    match token {
        ArgumentToken::QuotedString(text) => Some(text.as_str()),
        ArgumentToken::BareWord(_) => None,
    }
}

/// Validates strict decimal `float` lexical syntax without regexes (`STRAT-RULESET-008`).
fn is_valid_float_lexical(raw: &str) -> bool {
    let bytes = raw.as_bytes();
    let rest = bytes.strip_prefix(b"-").unwrap_or(bytes);
    let Some((&first, after_first)) = rest.split_first() else {
        return false;
    };

    let after_int = if first == b'0' {
        if after_first.first().is_some_and(u8::is_ascii_digit) {
            return false;
        }
        after_first
    } else if (b'1'..=b'9').contains(&first) {
        strip_ascii_digits(after_first)
    } else {
        return false;
    };

    let after_frac = if let Some(frac_digits) = after_int.strip_prefix(b".") {
        let remaining = strip_ascii_digits(frac_digits);
        if remaining.len() == frac_digits.len() {
            return false;
        }
        remaining
    } else {
        after_int
    };

    let after_exp = match after_frac.split_first() {
        Some((b'e' | b'E', exp_tail)) => {
            let exp_digits = match exp_tail.split_first() {
                Some((b'+' | b'-', digits)) => digits,
                _ => exp_tail,
            };
            let remaining = strip_ascii_digits(exp_digits);
            if remaining.len() == exp_digits.len() {
                return false;
            }
            remaining
        }
        _ => after_frac,
    };

    after_exp.is_empty()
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

/// Strips leading contiguous ASCII decimal digits from `bytes`.
fn strip_ascii_digits(bytes: &[u8]) -> &[u8] {
    let digit_count = bytes
        .iter()
        .take_while(|byte| byte.is_ascii_digit())
        .count();
    bytes.get(digit_count..).unwrap_or(&[])
}

#[cfg(test)]
mod tests {
    use stratomicon_library::semver::is_valid_semver;

    use crate::model::MAX_SEMVER_BYTES;

    use super::*;

    #[test]
    fn bare_word_and_quoted_string_extract_strict_token_forms() {
        let bare = ArgumentToken::BareWord("alpha".to_owned());
        let quoted = ArgumentToken::QuotedString("alpha".to_owned());
        assert_eq!(bare_word(&bare), Some("alpha"));
        assert_eq!(bare_word(&quoted), None);
        assert_eq!(quoted_string(&quoted), Some("alpha"));
        assert_eq!(quoted_string(&bare), None);
    }

    #[test]
    fn int_and_float_parsers_enforce_exact_lexical_and_range_rules() {
        assert_eq!(parse_int("0"), Some(0));
        assert_eq!(parse_int("42"), Some(42));
        assert_eq!(parse_int("-9223372036854775808"), Some(i64::MIN));
        assert_eq!(parse_int("9223372036854775807"), Some(i64::MAX));
        for bad in [
            "",
            "+1",
            "-0",
            "00",
            "01",
            "-01",
            "1_000",
            "0x10",
            "9223372036854775808",
            "-9223372036854775809",
        ] {
            assert_eq!(parse_int(bad), None, "expected invalid int `{bad}`");
        }

        assert_eq!(parse_float("0"), Some(0.0));
        assert_eq!(parse_float("-0.5"), Some(-0.5));
        assert_eq!(parse_float("1.25e+3"), Some(1250.0));
        assert_eq!(parse_float("1E-2"), Some(0.01));
        for bad in [
            "", "NaN", "inf", "-inf", "+1.0", ".5", "1.", "01.5", "-01.0", "1e", "1e+", "1e400",
            "1_0.5",
        ] {
            assert_eq!(parse_float(bad), None, "expected invalid float `{bad}`");
        }
    }

    #[test]
    fn semver_and_url_validators_enforce_security_and_syntax_edges() {
        for valid in [
            "0.0.0",
            "1.0.0-alpha.1+build.001",
            "1.0.0-0.3.7",
            "1.0.0-alpha.01a",
            "1.0.0+001",
            "18446744073709551615.0.0",
        ] {
            assert!(is_valid_semver(valid), "expected valid semver `{valid}`");
        }
        let max_semver = format!("1.0.0+{}", "a".repeat(122));
        assert_eq!(max_semver.len(), MAX_SEMVER_BYTES);
        assert!(is_valid_semver(&max_semver));
        assert!(!is_valid_semver(&format!("{max_semver}a")));
        for bad in [
            "",
            "1.0",
            "v1.0.0",
            "01.0.0",
            "1.0.0.0",
            "1.0.0-",
            "1.0.0+",
            "1.0.0-01",
            "1.0.0-alpha.01",
            "1.0.0-a..b",
            "1.0.0+a+b",
            "1.0.0-α",
            "18446744073709551616.0.0",
        ] {
            assert!(!is_valid_semver(bad), "expected invalid semver `{bad}`");
        }

        for valid in [
            "http://example.com",
            "https://example.com/spec?a=1#top",
            "http://[::1]:8080/api",
            "http://[::1]",
            "https://example.com:65535/a@b",
        ] {
            assert!(is_valid_url(valid), "expected valid url `{valid}`");
        }
        let max_url = format!("https://example.com/{}", "a".repeat(MAX_URL_BYTES - 20));
        assert_eq!(max_url.len(), MAX_URL_BYTES);
        assert!(is_valid_url(&max_url));
        assert!(!is_valid_url(&format!("{max_url}a")));
        for bad in [
            "",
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
        ] {
            assert!(!is_valid_url(bad), "expected invalid url `{bad}`");
        }
    }

    #[test]
    fn namespace_and_prefix_helpers_prevent_overlap() {
        assert!(is_valid_namespace("core"));
        assert!(is_valid_namespace("acme-ext2"));
        assert!(!is_valid_namespace(""));
        assert!(!is_valid_namespace("acme_ext"));
        assert!(!is_valid_namespace("Acme"));
        assert!(!is_valid_namespace("1acme"));
        assert!(!is_valid_namespace(&"a".repeat(33)));

        assert!(is_validly_prefixed_directive("acme_card", "acme"));
        assert!(is_validly_prefixed_directive(
            "acme-ext_item_ref",
            "acme-ext"
        ));
        assert!(!is_validly_prefixed_directive("acme_", "acme"));
        assert!(!is_validly_prefixed_directive("acme_0", "acme"));
        assert!(!is_validly_prefixed_directive("acme-ext_card", "acme"));
    }
}
