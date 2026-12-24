// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Shared field argument extractors, depth enforcement, and seen-field bitmasks for `plugin.nom`
//! block decoders.

use stratomicon_library::{
    is_valid_lowercase_identifier, ArgumentToken, BlockMember, BlockNode, FieldNode,
};

use crate::error::PluginError;
use crate::manifest::types::MAX_MANIFEST_DEPTH;
use crate::manifest::validate;

/// Seen-field bitmask slots shared across single-block manifest decoders (up to 12 fields per block).
pub(crate) const SEEN_BIT_0: u16 = 1 << 0;
/// Seen-field bitmask slot 1.
pub(crate) const SEEN_BIT_1: u16 = 1 << 1;
/// Seen-field bitmask slot 2.
pub(crate) const SEEN_BIT_2: u16 = 1 << 2;
/// Seen-field bitmask slot 3.
pub(crate) const SEEN_BIT_3: u16 = 1 << 3;
/// Seen-field bitmask slot 4.
pub(crate) const SEEN_BIT_4: u16 = 1 << 4;
/// Seen-field bitmask slot 5.
pub(crate) const SEEN_BIT_5: u16 = 1 << 5;
/// Seen-field bitmask slot 6.
pub(crate) const SEEN_BIT_6: u16 = 1 << 6;
/// Seen-field bitmask slot 7.
pub(crate) const SEEN_BIT_7: u16 = 1 << 7;
/// Seen-field bitmask slot 8.
pub(crate) const SEEN_BIT_8: u16 = 1 << 8;
/// Seen-field bitmask slot 9.
pub(crate) const SEEN_BIT_9: u16 = 1 << 9;
/// Seen-field bitmask slot 10.
pub(crate) const SEEN_BIT_10: u16 = 1 << 10;
/// Seen-field bitmask slot 11.
pub(crate) const SEEN_BIT_11: u16 = 1 << 11;

const _: () = assert!(SEEN_BIT_11 != 0);

/// Extracts all direct fields from a Top-Level Block, rejecting any Nested Sub-Block (`depth > 2`).
pub(crate) fn collect_block_fields(block: &BlockNode) -> Result<Vec<&FieldNode>, PluginError> {
    let mut fields = Vec::with_capacity(block.children.len());
    for member in &block.children {
        match member {
            BlockMember::Field(field) => fields.push(field),
            BlockMember::SubBlock(_) => {
                return Err(PluginError::ManifestMaxDepthExceeded {
                    max_depth: MAX_MANIFEST_DEPTH,
                });
            }
        }
    }
    Ok(fields)
}

/// Records `bit` in `seen_mask` or fails with [`PluginError::ManifestDuplicateField`].
pub(crate) fn mark_unique_field(
    seen_mask: &mut u16,
    bit: u16,
    field_name: &'static str,
    line: usize,
) -> Result<(), PluginError> {
    if (*seen_mask & bit) != 0 {
        return Err(PluginError::ManifestDuplicateField {
            field: field_name.to_owned(),
            line,
        });
    }
    *seen_mask |= bit;
    Ok(())
}

/// Parses a single `BareWord` boolean argument (`true` or `false`).
pub(crate) fn parse_bool_argument(field: &FieldNode) -> Result<bool, PluginError> {
    let raw = single_bare_argument(field)?;
    match raw {
        "true" => Ok(true),
        "false" => Ok(false),
        _ => Err(PluginError::ManifestInvalidValue {
            line: field.location().line,
        }),
    }
}

/// Parses a single `BareWord` custom HTML element tag name argument.
pub(crate) fn parse_custom_element_tag_argument(field: &FieldNode) -> Result<String, PluginError> {
    let line = field.location().line;
    let raw = single_bare_argument(field)?;
    if !validate::is_valid_custom_element_tag(raw) {
        return Err(PluginError::ManifestInvalidValue { line });
    }
    Ok(raw.to_owned())
}

/// Parses a single `BareWord` lowercase identifier argument.
pub(crate) fn parse_lowercase_identifier_argument(
    field: &FieldNode,
) -> Result<String, PluginError> {
    let line = field.location().line;
    let raw = single_bare_argument(field)?;
    if !is_valid_lowercase_identifier(raw) {
        return Err(PluginError::ManifestInvalidValue { line });
    }
    Ok(raw.to_owned())
}

/// Parses a single `BareWord` non-negative `u32` integer argument (rejecting leading zeros).
pub(crate) fn parse_u32_argument(field: &FieldNode) -> Result<u32, PluginError> {
    let line = field.location().line;
    let raw = single_bare_argument(field)?;
    if raw.len() > 1 && raw.starts_with('0') {
        return Err(PluginError::ManifestInvalidValue { line });
    }
    if !raw.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(PluginError::ManifestInvalidValue { line });
    }
    raw.parse::<u32>()
        .map_err(|_| PluginError::ManifestInvalidValue { line })
}

/// Extracts a single `BareWord` argument from `field`.
pub(crate) fn single_bare_argument(field: &FieldNode) -> Result<&str, PluginError> {
    let line = field.location().line;
    if field.arguments.len() != 1 {
        return Err(PluginError::ManifestInvalidValue { line });
    }
    match &field.arguments[0] {
        ArgumentToken::BareWord(raw) => Ok(raw.as_str()),
        ArgumentToken::QuotedString(_) => Err(PluginError::ManifestInvalidValue { line }),
    }
}

/// Extracts a single `QuotedString` argument from `field`.
pub(crate) fn single_quoted_argument(field: &FieldNode) -> Result<&str, PluginError> {
    let line = field.location().line;
    if field.arguments.len() != 1 {
        return Err(PluginError::ManifestInvalidValue { line });
    }
    match &field.arguments[0] {
        ArgumentToken::QuotedString(raw) => Ok(raw.as_str()),
        ArgumentToken::BareWord(_) => Err(PluginError::ManifestInvalidValue { line }),
    }
}
