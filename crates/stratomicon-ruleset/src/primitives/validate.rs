// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Three-stage `arg` slot validation and typed `default` value evaluation (`STRAT-RULESET-008`,
//! `STRAT-RULESET-009`, `STRAT-RULESET-014`).

use stratomicon_library::nom_base::model::ArgumentToken;
use stratomicon_library::semver;
use stratomicon_library::{
    is_valid_directive_name, is_valid_entity_id, is_valid_node_address, is_valid_nom_date,
    NomUtcTimestamp,
};

use crate::diagnostics::DiagnosticCode;
use crate::model::{ArgSlotRule, DefaultValue, FloatRange, IntRange, LengthRange, PrimitiveType};
use crate::primitives::parsers::{
    bare_word, is_valid_url, parse_bool, parse_float, parse_int, quoted_string,
};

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
            semver::is_valid_semver(value).then(|| DefaultValue::Semver(value.to_owned()))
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
            if semver::is_valid_semver(raw) {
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

    use crate::model::{ArgSlotKind, ArgSlotParts, ParsePrimitiveTypeError, MAX_SEMVER_BYTES};

    use super::*;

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

    #[test]
    fn semver_slot_and_default_validation_enforces_strat_ruleset_008_edges() {
        let semver_slot = slot(PrimitiveType::Semver);
        assert_eq!(
            validate_slot_argument(&ArgumentToken::QuotedString("1.0.0".into()), &semver_slot)
                .expect_err("quoted semver must fail token form")
                .0,
            DiagnosticCode::InvalidTokenForm
        );

        let exact_max = format!("1.0.0+{}", "a".repeat(MAX_SEMVER_BYTES - 6));
        let over_max = format!("{exact_max}a");
        for valid in [
            "0.0.0",
            "1.0.0-alpha.01a+build.001",
            "18446744073709551615.0.0",
            exact_max.as_str(),
        ] {
            let token = ArgumentToken::BareWord(valid.to_owned());
            assert!(
                validate_slot_argument(&token, &semver_slot).is_ok(),
                "expected valid semver slot value `{valid}`"
            );
            assert_eq!(
                parse_default_value(&token, PrimitiveType::Semver, None, None, None, &[]),
                Some(DefaultValue::Semver(valid.to_owned()))
            );
        }
        for invalid in [
            "v1.0.0",
            "01.0.0",
            "1.0.0-01",
            "1.0.0-alpha.01",
            "1.0.0+",
            "1.0.0-α",
            "18446744073709551616.0.0",
            over_max.as_str(),
        ] {
            let token = ArgumentToken::BareWord(invalid.to_owned());
            assert_eq!(
                validate_slot_argument(&token, &semver_slot)
                    .expect_err("invalid semver must fail value check")
                    .0,
                DiagnosticCode::InvalidFieldValue
            );
            assert_eq!(
                parse_default_value(&token, PrimitiveType::Semver, None, None, None, &[]),
                None
            );
        }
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

        let string_slot = bounded_string_slot(1, 2);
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
}
