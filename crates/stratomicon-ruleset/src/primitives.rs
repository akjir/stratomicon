// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Single-pass `O(L)` regex-free primitive value validators, constraint evaluators, and namespace
//! helpers for `STRAT-RULESET 0.5.0` (`STRAT-RULESET-008`, `STRAT-RULESET-009`, `STRAT-RULESET-010`).

use stratomicon_library::identifier;
use stratomicon_library::nom_base::model::ArgumentToken;
use stratomicon_library::{
    is_valid_directive_name, is_valid_entity_id, is_valid_node_address, is_valid_nom_date,
    NomUtcTimestamp, NOM_MAX_DIRECTIVE_LEN,
};

use crate::diagnostics::DiagnosticCode;
use crate::model::{
    ArgSlotRule, DefaultValue, FloatRange, IntRange, LengthRange, PrimitiveType, MAX_SEMVER_BYTES,
    MAX_URL_BYTES,
};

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

/// Returns true when `raw` is a strict `SemVer` 2.0.0 string within `1..=128` ASCII bytes (`STRAT-RULESET-008`).
#[must_use]
pub(crate) fn is_valid_semver(raw: &str) -> bool {
    if raw.is_empty() || raw.len() > MAX_SEMVER_BYTES || !raw.is_ascii() {
        return false;
    }
    let (without_build, build_part) = match raw.split_once('+') {
        Some((prefix, build)) => (prefix, Some(build)),
        None => (raw, None),
    };
    if let Some(build) = build_part {
        if !is_valid_semver_metadata(build, false) {
            return false;
        }
    }
    let (core, pre_release_part) = match without_build.split_once('-') {
        Some((prefix, pre)) => (prefix, Some(pre)),
        None => (without_build, None),
    };
    if let Some(pre) = pre_release_part {
        if !is_valid_semver_metadata(pre, true) {
            return false;
        }
    }
    is_valid_semver_core(core)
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

/// Validates a `default` token against `slot` type and constraints and returns a typed [`DefaultValue`].
#[must_use]
pub(crate) fn parse_default_value(
    token: &ArgumentToken,
    primitive_type: PrimitiveType,
    int_range: Option<IntRange>,
    float_range: Option<FloatRange>,
    length_range: Option<LengthRange>,
    enum_values: &[String],
) -> Option<DefaultValue> {
    match primitive_type {
        PrimitiveType::Bool => bare_word(token)
            .and_then(parse_bool)
            .map(DefaultValue::Bool),
        PrimitiveType::Int => {
            let value = bare_word(token).and_then(parse_int)?;
            if let Some(bounds) = int_range {
                if value < bounds.min || value > bounds.max {
                    return None;
                }
            }
            Some(DefaultValue::Int(value))
        }
        PrimitiveType::Float => {
            let value = bare_word(token).and_then(parse_float)?;
            if let Some(bounds) = float_range {
                if value < bounds.min || value > bounds.max {
                    return None;
                }
            }
            Some(DefaultValue::Float(value))
        }
        PrimitiveType::String => {
            let value = quoted_string(token)?;
            if !within_string_scalar_length_range(value, length_range) {
                return None;
            }
            Some(DefaultValue::String(value.to_owned()))
        }
        PrimitiveType::Ident => {
            let value = bare_word(token)?;
            if !is_valid_directive_name(value) || !within_length_range(value.len(), length_range) {
                return None;
            }
            Some(DefaultValue::Ident(value.to_owned()))
        }
        PrimitiveType::Enum => {
            let value = bare_word(token)?;
            if enum_values.iter().any(|allowed| allowed == value) {
                Some(DefaultValue::Enum(value.to_owned()))
            } else {
                None
            }
        }
        PrimitiveType::UtcTimestamp => bare_word(token)
            .and_then(NomUtcTimestamp::parse_strict)
            .map(DefaultValue::UtcTimestamp),
        PrimitiveType::Date => {
            let value = bare_word(token)?;
            is_valid_nom_date(value).then(|| DefaultValue::Date(value.to_owned()))
        }
        PrimitiveType::Semver => {
            let value = bare_word(token)?;
            is_valid_semver(value).then(|| DefaultValue::Semver(value.to_owned()))
        }
        PrimitiveType::Url => {
            let value = quoted_string(token)?;
            if !is_valid_url(value) || !within_length_range(value.len(), length_range) {
                return None;
            }
            Some(DefaultValue::Url(value.to_owned()))
        }
        PrimitiveType::EntityId | PrimitiveType::NodeAddress | PrimitiveType::AnyScalar => None,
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

/// Evaluates one present Field argument token through the 3-stage gate (`STRAT-RULESET-014`).
///
/// # Errors
///
/// Returns `(DiagnosticCode, message)` for the first failing stage.
pub(crate) fn validate_slot_argument(
    token: &ArgumentToken,
    slot: &ArgSlotRule,
) -> Result<(), (DiagnosticCode, &'static str)> {
    match slot.primitive_type() {
        PrimitiveType::AnyScalar => Ok(()),
        PrimitiveType::Bool => {
            let raw = expect_bare_word(token)?;
            parse_bool(raw).map(|_| ()).ok_or((
                DiagnosticCode::InvalidFieldValue,
                "Expected boolean true or false.",
            ))
        }
        PrimitiveType::Int => validate_int_argument(token, slot.int_range()),
        PrimitiveType::Float => validate_float_argument(token, slot.float_range()),
        PrimitiveType::String => validate_string_argument(token, slot.length_range()),
        PrimitiveType::Ident => validate_ident_argument(token, slot.length_range()),
        PrimitiveType::Enum => {
            let raw = expect_bare_word(token)?;
            if slot.enum_values().iter().any(|allowed| allowed == raw) {
                Ok(())
            } else {
                Err((
                    DiagnosticCode::InvalidEnumValue,
                    "Value is not in the declared enum set.",
                ))
            }
        }
        PrimitiveType::UtcTimestamp => {
            let raw = expect_bare_word(token)?;
            NomUtcTimestamp::parse_strict(raw).map(|_| ()).ok_or((
                DiagnosticCode::InvalidFieldValue,
                "Expected strict YYYY-MM-DDTHH:MM:SSZ UTC timestamp.",
            ))
        }
        PrimitiveType::Date => {
            let raw = expect_bare_word(token)?;
            if is_valid_nom_date(raw) {
                Ok(())
            } else {
                Err((
                    DiagnosticCode::InvalidFieldValue,
                    "Expected valid proleptic Gregorian YYYY-MM-DD date.",
                ))
            }
        }
        PrimitiveType::Semver => {
            let raw = expect_bare_word(token)?;
            if is_valid_semver(raw) {
                Ok(())
            } else {
                Err((
                    DiagnosticCode::InvalidFieldValue,
                    "Expected valid SemVer 2.0.0 version string.",
                ))
            }
        }
        PrimitiveType::EntityId => {
            let raw = expect_bare_word(token)?;
            if is_valid_entity_id(raw) {
                Ok(())
            } else {
                Err((
                    DiagnosticCode::InvalidFieldValue,
                    "Expected 10-character Base62 entity ID.",
                ))
            }
        }
        PrimitiveType::NodeAddress => {
            let raw = expect_bare_word(token)?;
            if is_valid_node_address(raw) {
                Ok(())
            } else {
                Err((
                    DiagnosticCode::InvalidFieldValue,
                    "Expected valid canonical node address.",
                ))
            }
        }
        PrimitiveType::Url => validate_url_argument(token, slot.length_range()),
    }
}

/// Extracts a borrowed `BareWord` slice when `token` is unquoted.
fn bare_word(token: &ArgumentToken) -> Option<&str> {
    match token {
        ArgumentToken::BareWord(raw) => Some(raw.as_str()),
        ArgumentToken::QuotedString(_) => None,
    }
}

/// Enforces `BareWord` token form (Stage 1).
fn expect_bare_word(token: &ArgumentToken) -> Result<&str, (DiagnosticCode, &'static str)> {
    bare_word(token).ok_or((
        DiagnosticCode::InvalidTokenForm,
        "Expected unquoted bare word token.",
    ))
}

/// Enforces `QuotedString` token form (Stage 1).
fn expect_quoted_string(token: &ArgumentToken) -> Result<&str, (DiagnosticCode, &'static str)> {
    quoted_string(token).ok_or((
        DiagnosticCode::InvalidTokenForm,
        "Expected double-quoted string token.",
    ))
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

/// Validates `MAJOR.MINOR.PATCH` where each segment is `0` or `[1-9][0-9]*` fitting in `u64`.
fn is_valid_semver_core(core: &str) -> bool {
    let mut segments = core.split('.');
    let (Some(major), Some(minor), Some(patch), None) = (
        segments.next(),
        segments.next(),
        segments.next(),
        segments.next(),
    ) else {
        return false;
    };
    is_valid_semver_u64(major) && is_valid_semver_u64(minor) && is_valid_semver_u64(patch)
}

/// Validates dot-separated `SemVer` pre-release (`forbid_numeric_leading_zero = true`) or build metadata.
fn is_valid_semver_metadata(raw: &str, forbid_numeric_leading_zero: bool) -> bool {
    if raw.is_empty() {
        return false;
    }
    for segment in raw.split('.') {
        let bytes = segment.as_bytes();
        if bytes.is_empty() {
            return false;
        }
        if !bytes
            .iter()
            .all(|&byte| byte.is_ascii_alphanumeric() || byte == b'-')
        {
            return false;
        }
        if forbid_numeric_leading_zero
            && bytes.len() > 1
            && bytes.first() == Some(&b'0')
            && bytes.iter().all(u8::is_ascii_digit)
        {
            return false;
        }
    }
    true
}

/// Validates one non-negative `u64` decimal component without leading zeros.
fn is_valid_semver_u64(segment: &str) -> bool {
    let bytes = segment.as_bytes();
    if bytes.is_empty() {
        return false;
    }
    if bytes.len() > 1 && bytes.first() == Some(&b'0') {
        return false;
    }
    bytes.iter().all(u8::is_ascii_digit) && segment.parse::<u64>().is_ok()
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

/// Extracts a borrowed `QuotedString` slice when `token` is double-quoted.
fn quoted_string(token: &ArgumentToken) -> Option<&str> {
    match token {
        ArgumentToken::QuotedString(text) => Some(text.as_str()),
        ArgumentToken::BareWord(_) => None,
    }
}

/// Strips leading contiguous ASCII decimal digits from `bytes`.
fn strip_ascii_digits(bytes: &[u8]) -> &[u8] {
    let digit_count = bytes
        .iter()
        .take_while(|byte| byte.is_ascii_digit())
        .count();
    bytes.get(digit_count..).unwrap_or(&[])
}

/// Validates a `float` argument token and optional `range` bounds.
fn validate_float_argument(
    token: &ArgumentToken,
    range: Option<FloatRange>,
) -> Result<(), (DiagnosticCode, &'static str)> {
    let raw = expect_bare_word(token)?;
    let value = parse_float(raw).ok_or((
        DiagnosticCode::InvalidFieldValue,
        "Expected finite decimal floating-point literal.",
    ))?;
    if let Some(bounds) = range {
        if value < bounds.min || value > bounds.max {
            return Err((
                DiagnosticCode::ValueOutOfRange,
                "Floating-point value falls outside the declared range.",
            ));
        }
    }
    Ok(())
}

/// Validates an `ident` argument token and optional byte `length` bounds.
fn validate_ident_argument(
    token: &ArgumentToken,
    length: Option<LengthRange>,
) -> Result<(), (DiagnosticCode, &'static str)> {
    let raw = expect_bare_word(token)?;
    if !is_valid_directive_name(raw) {
        return Err((
            DiagnosticCode::InvalidFieldValue,
            "Expected valid NOM directive identifier.",
        ));
    }
    if !within_length_range(raw.len(), length) {
        return Err((
            DiagnosticCode::ValueLengthOutOfBounds,
            "Identifier length falls outside the declared bounds.",
        ));
    }
    Ok(())
}

/// Validates an `int` argument token and optional `range` bounds.
fn validate_int_argument(
    token: &ArgumentToken,
    range: Option<IntRange>,
) -> Result<(), (DiagnosticCode, &'static str)> {
    let raw = expect_bare_word(token)?;
    let value = parse_int(raw).ok_or((
        DiagnosticCode::InvalidFieldValue,
        "Expected signed 64-bit decimal integer without leading zeros.",
    ))?;
    if let Some(bounds) = range {
        if value < bounds.min || value > bounds.max {
            return Err((
                DiagnosticCode::ValueOutOfRange,
                "Integer value falls outside the declared range.",
            ));
        }
    }
    Ok(())
}

/// Validates a `string` argument token and optional Unicode scalar `length` bounds.
fn validate_string_argument(
    token: &ArgumentToken,
    length: Option<LengthRange>,
) -> Result<(), (DiagnosticCode, &'static str)> {
    let text = expect_quoted_string(token)?;
    if !within_string_scalar_length_range(text, length) {
        return Err((
            DiagnosticCode::ValueLengthOutOfBounds,
            "String scalar length falls outside the declared bounds.",
        ));
    }
    Ok(())
}

/// Validates a `url` argument token and optional UTF-8 byte `length` bounds.
fn validate_url_argument(
    token: &ArgumentToken,
    length: Option<LengthRange>,
) -> Result<(), (DiagnosticCode, &'static str)> {
    let text = expect_quoted_string(token)?;
    if !is_valid_url(text) {
        return Err((
            DiagnosticCode::InvalidFieldValue,
            "Expected safe http:// or https:// URL without userinfo or control bytes.",
        ));
    }
    if !within_length_range(text.len(), length) {
        return Err((
            DiagnosticCode::ValueLengthOutOfBounds,
            "URL byte length falls outside the declared bounds.",
        ));
    }
    Ok(())
}

/// Returns true when `measured` satisfies `length` bounds when present.
fn within_length_range(measured: usize, length: Option<LengthRange>) -> bool {
    match length {
        Some(bounds) => measured >= bounds.min && measured <= bounds.max,
        None => true,
    }
}

/// Returns true when `text`'s Unicode scalar count satisfies `length` bounds when present.
fn within_string_scalar_length_range(text: &str, length: Option<LengthRange>) -> bool {
    let Some(bounds) = length else {
        return true;
    };
    if text.len() < bounds.min {
        return false;
    }
    if bounds.min == 0 && text.len() <= bounds.max {
        return true;
    }
    if bounds
        .max
        .checked_mul(4)
        .is_some_and(|max_utf8_bytes| text.len() > max_utf8_bytes)
    {
        return false;
    }
    let scalar_count = text.chars().take(bounds.max.saturating_add(1)).count();
    scalar_count >= bounds.min && scalar_count <= bounds.max
}

#[cfg(test)]
mod tests {
    use std::error::Error;
    use std::str::FromStr;

    use stratomicon_library::{NOM_MAX_ADDRESS_DEPTH, NOM_MAX_BLOCK_ID_LEN};

    use super::*;
    use crate::model::{ArgSlotKind, ArgSlotParts, ParsePrimitiveTypeError};

    fn slot(primitive_type: PrimitiveType) -> ArgSlotRule {
        ArgSlotRule::from_parts(ArgSlotParts {
            default_value: None,
            description: None,
            enum_values: Vec::new(),
            float_range: None,
            int_range: None,
            kind: ArgSlotKind::Fixed(1),
            length_range: None,
            optional: false,
            primitive_type,
        })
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
            "01.0.0",
            "1.0.0.0",
            "1.0.0-",
            "1.0.0+",
            "1.0.0-alpha.01",
            "1.0.0-a..b",
            "1.0.0+a+b",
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

    #[test]
    fn three_stage_argument_gate_distinguishes_form_value_and_bounds() {
        let bool_slot = slot(PrimitiveType::Bool);
        assert_eq!(
            validate_slot_argument(&ArgumentToken::QuotedString("true".into()), &bool_slot)
                .expect_err("quoted bool")
                .0,
            DiagnosticCode::InvalidTokenForm
        );
        assert_eq!(
            validate_slot_argument(&ArgumentToken::BareWord("yes".into()), &bool_slot)
                .expect_err("bad bool")
                .0,
            DiagnosticCode::InvalidFieldValue
        );

        let string_slot = ArgSlotRule::from_parts(ArgSlotParts {
            default_value: None,
            description: None,
            enum_values: Vec::new(),
            float_range: None,
            int_range: None,
            kind: ArgSlotKind::Fixed(1),
            length_range: Some(LengthRange { max: 2, min: 1 }),
            optional: false,
            primitive_type: PrimitiveType::String,
        });
        assert!(
            validate_slot_argument(&ArgumentToken::QuotedString("éü".into()), &string_slot).is_ok()
        );
        assert_eq!(
            validate_slot_argument(&ArgumentToken::BareWord("ab".into()), &string_slot)
                .expect_err("bare string")
                .0,
            DiagnosticCode::InvalidTokenForm
        );
        assert_eq!(
            validate_slot_argument(&ArgumentToken::QuotedString("abc".into()), &string_slot)
                .expect_err("too long")
                .0,
            DiagnosticCode::ValueLengthOutOfBounds
        );

        let any_slot = slot(PrimitiveType::AnyScalar);
        assert!(validate_slot_argument(&ArgumentToken::BareWord("x".into()), &any_slot).is_ok());
        assert!(
            validate_slot_argument(&ArgumentToken::QuotedString(String::new()), &any_slot).is_ok()
        );
    }

    #[test]
    fn primitive_type_implements_display_and_from_str_for_all_variants() {
        let all_variants = [
            (PrimitiveType::AnyScalar, "any_scalar"),
            (PrimitiveType::Bool, "bool"),
            (PrimitiveType::Date, "date"),
            (PrimitiveType::EntityId, "entity_id"),
            (PrimitiveType::Enum, "enum"),
            (PrimitiveType::Float, "float"),
            (PrimitiveType::Ident, "ident"),
            (PrimitiveType::Int, "int"),
            (PrimitiveType::NodeAddress, "node_address"),
            (PrimitiveType::Semver, "semver"),
            (PrimitiveType::String, "string"),
            (PrimitiveType::Url, "url"),
            (PrimitiveType::UtcTimestamp, "utc_timestamp"),
        ];
        for (variant, expected_token) in all_variants {
            assert_eq!(variant.to_string(), expected_token);
            assert_eq!(PrimitiveType::from_str(expected_token), Ok(variant));
        }

        for invalid in ["", "STRING", "boolean", "i64", "node_addr"] {
            let error = PrimitiveType::from_str(invalid)
                .expect_err("unknown primitive token must fail FromStr");
            assert_eq!(error, ParsePrimitiveTypeError);
            assert!(!error.to_string().is_empty());
            assert!(error.source().is_none());
        }
    }

    fn bounded_string_slot(min: usize, max: usize) -> ArgSlotRule {
        ArgSlotRule::from_parts(ArgSlotParts {
            default_value: None,
            description: None,
            enum_values: Vec::new(),
            float_range: None,
            int_range: None,
            kind: ArgSlotKind::Fixed(1),
            length_range: Some(LengthRange { max, min }),
            optional: false,
            primitive_type: PrimitiveType::String,
        })
    }

    #[test]
    fn string_validation_handles_unbounded_and_multibyte_utf8_exact_boundaries() {
        let unbounded_slot = slot(PrimitiveType::String);
        let long_multibyte = "\u{00E9}".repeat(512);
        for valid in [
            "",
            "ascii",
            "\u{00E9}\u{00FC}\u{65E5}\u{672C}\u{8A9E}\u{10400}",
            long_multibyte.as_str(),
        ] {
            let token = ArgumentToken::QuotedString(valid.into());
            assert!(
                validate_slot_argument(&token, &unbounded_slot).is_ok(),
                "unbounded string slot must accept `{valid}`"
            );
            assert_eq!(
                parse_default_value(&token, PrimitiveType::String, None, None, None, &[]),
                Some(DefaultValue::String(valid.to_owned()))
            );
        }

        let bounded_slot = bounded_string_slot(2, 3);
        for valid in ["\u{10400}\u{00E9}", "\u{10400}\u{00E9}\u{65E5}"] {
            assert!(validate_slot_argument(
                &ArgumentToken::QuotedString(valid.into()),
                &bounded_slot
            )
            .is_ok());
        }
        let twenty_ascii = "a".repeat(20);
        for invalid in [
            "\u{10400}",
            "\u{10400}\u{00E9}\u{65E5}a",
            twenty_ascii.as_str(),
        ] {
            assert_eq!(
                validate_slot_argument(&ArgumentToken::QuotedString(invalid.into()), &bounded_slot)
                    .expect_err("out-of-bounds string must fail")
                    .0,
                DiagnosticCode::ValueLengthOutOfBounds
            );
        }

        let zero_min_slot = bounded_string_slot(0, 4);
        for valid in ["", "abcd", "\u{00E9}\u{00FC}\u{00F6}\u{65E5}"] {
            assert!(validate_slot_argument(
                &ArgumentToken::QuotedString(valid.into()),
                &zero_min_slot
            )
            .is_ok());
        }
        assert_eq!(
            validate_slot_argument(
                &ArgumentToken::QuotedString("\u{00E9}\u{00FC}\u{00F6}\u{65E5}\u{10400}".into()),
                &zero_min_slot
            )
            .expect_err("5 multi-byte scalars exceeds max=4")
            .0,
            DiagnosticCode::ValueLengthOutOfBounds
        );
    }

    #[test]
    fn node_address_validation_matches_library_zero_alloc_predicate() {
        let node_slot = slot(PrimitiveType::NodeAddress);
        assert_eq!(
            validate_slot_argument(
                &ArgumentToken::QuotedString("8jKaCdOkD2".into()),
                &node_slot
            )
            .expect_err("quoted node_address must fail token form")
            .0,
            DiagnosticCode::InvalidTokenForm
        );

        let max_depth = format!("8jKaCdOkD2:{}", ["b1"; NOM_MAX_ADDRESS_DEPTH].join(":"));
        let too_deep = format!("8jKaCdOkD2:{}", ["b1"; NOM_MAX_ADDRESS_DEPTH + 1].join(":"));
        let max_segment = format!("8jKaCdOkD2:{}", "z".repeat(NOM_MAX_BLOCK_ID_LEN));
        let overlong_segment = format!("8jKaCdOkD2:{}", "z".repeat(NOM_MAX_BLOCK_ID_LEN + 1));
        for candidate in [
            "",
            "8jKaCdOkD2",
            "8jKaCdOkD2:b1:s1:s2",
            max_depth.as_str(),
            too_deep.as_str(),
            max_segment.as_str(),
            overlong_segment.as_str(),
            "short",
            "8jKaCdOkD2:",
            "8jKaCdOkD2::b1",
            "8jKaCdOkD2:bad space",
        ] {
            let expected_valid = stratomicon_library::is_valid_node_address(candidate);
            let result =
                validate_slot_argument(&ArgumentToken::BareWord(candidate.into()), &node_slot);
            assert_eq!(
                result.is_ok(),
                expected_valid,
                "node_address parity mismatch for `{candidate}`"
            );
            if let Err((code, _)) = result {
                assert_eq!(code, DiagnosticCode::InvalidFieldValue);
            }
        }
    }
}
