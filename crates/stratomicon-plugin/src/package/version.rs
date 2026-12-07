// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Strict Semantic Versioning 2.0.0 parsing and precedence ordering for runtime plugins.

use std::cmp::Ordering;

use crate::error::PluginError;

/// Maximum permitted byte length of a `version` string in `plugin.nom`.
pub const MAX_VERSION_BYTES: usize = 128;

/// Maximum permitted dot-separated identifiers in pre-release or build metadata.
const MAX_VERSION_METADATA_IDENTIFIERS: usize = 16;

/// Validated Semantic Versioning 2.0.0 precedence value (`MAJOR.MINOR.PATCH[-prerelease]`).
///
/// Build metadata (`+...`) is validated syntactically during [`PluginVersion::parse`] and
/// intentionally ignored in equality and ordering comparisons per `SemVer` 2.0.0 Section 10.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PluginVersion {
    major: u64,
    minor: u64,
    patch: u64,
    pre_release: Vec<PreReleaseIdentifier>,
}

impl PluginVersion {
    /// Returns the numeric major version component.
    #[must_use]
    pub const fn major(&self) -> u64 {
        self.major
    }

    /// Returns the numeric minor version component.
    #[must_use]
    pub const fn minor(&self) -> u64 {
        self.minor
    }

    /// Parses and validates a Semantic Versioning 2.0.0 string without allocating before bounds checks.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError::InvalidVersion`] when length, numeric syntax, pre-release rules,
    /// or build metadata identifiers violate `SemVer` 2.0.0.
    pub fn parse(raw: &str) -> Result<Self, PluginError> {
        if raw.is_empty() || raw.len() > MAX_VERSION_BYTES {
            return Err(PluginError::InvalidVersion);
        }

        let (without_build, build_part) = match raw.split_once('+') {
            Some((prefix, build)) => (prefix, Some(build)),
            None => (raw, None),
        };
        if let Some(build) = build_part {
            validate_build_metadata(build)?;
        }

        let (core_part, pre_release_part) = match without_build.split_once('-') {
            Some((core, pre_release)) => (core, Some(pre_release)),
            None => (without_build, None),
        };

        let (major, minor, patch) = parse_core_triplet(core_part)?;
        let pre_release = match pre_release_part {
            Some(raw_pre_release) => parse_pre_release(raw_pre_release)?,
            None => Vec::new(),
        };

        Ok(Self {
            major,
            minor,
            patch,
            pre_release,
        })
    }

    /// Returns the numeric patch version component.
    #[must_use]
    pub const fn patch(&self) -> u64 {
        self.patch
    }
}

impl Ord for PluginVersion {
    fn cmp(&self, other: &Self) -> Ordering {
        let core_order =
            (self.major, self.minor, self.patch).cmp(&(other.major, other.minor, other.patch));
        if core_order != Ordering::Equal {
            return core_order;
        }
        compare_pre_release_lists(&self.pre_release, &other.pre_release)
    }
}

impl PartialOrd for PluginVersion {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

/// One dot-separated pre-release identifier following `SemVer` 2.0.0 Section 11.4.
#[derive(Clone, Debug, Eq, PartialEq)]
enum PreReleaseIdentifier {
    /// Identifier containing at least one ASCII letter or hyphen.
    Alphanumeric(String),
    /// Purely numeric identifier without leading zeros.
    Numeric(u64),
}

impl Ord for PreReleaseIdentifier {
    fn cmp(&self, other: &Self) -> Ordering {
        match (self, other) {
            (Self::Numeric(left), Self::Numeric(right)) => left.cmp(right),
            (Self::Numeric(_), Self::Alphanumeric(_)) => Ordering::Less,
            (Self::Alphanumeric(_), Self::Numeric(_)) => Ordering::Greater,
            (Self::Alphanumeric(left), Self::Alphanumeric(right)) => left.cmp(right),
        }
    }
}

impl PartialOrd for PreReleaseIdentifier {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

/// Compares two `SemVer` 2.0.0 pre-release lists (empty release outranks any pre-release).
fn compare_pre_release_lists(
    left: &[PreReleaseIdentifier],
    right: &[PreReleaseIdentifier],
) -> Ordering {
    match (left.is_empty(), right.is_empty()) {
        (true, true) => Ordering::Equal,
        (true, false) => Ordering::Greater,
        (false, true) => Ordering::Less,
        (false, false) => left.cmp(right),
    }
}

/// Returns true when every byte in `value` is an ASCII letter, digit, or hyphen.
fn is_valid_semver_identifier_characters(value: &str) -> bool {
    !value.is_empty()
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
}

/// Parses `MAJOR.MINOR.PATCH` enforcing non-negative integers without leading zeros.
fn parse_core_triplet(core: &str) -> Result<(u64, u64, u64), PluginError> {
    let mut parts = core.split('.');
    let major_segment = parts.next().ok_or(PluginError::InvalidVersion)?;
    let minor_segment = parts.next().ok_or(PluginError::InvalidVersion)?;
    let patch_segment = parts.next().ok_or(PluginError::InvalidVersion)?;
    if parts.next().is_some() {
        return Err(PluginError::InvalidVersion);
    }

    Ok((
        parse_strict_u64(major_segment)?,
        parse_strict_u64(minor_segment)?,
        parse_strict_u64(patch_segment)?,
    ))
}

/// Parses dot-separated `SemVer` pre-release identifiers into typed precedence tokens.
fn parse_pre_release(raw: &str) -> Result<Vec<PreReleaseIdentifier>, PluginError> {
    if raw.is_empty() {
        return Err(PluginError::InvalidVersion);
    }
    let mut identifiers = Vec::new();
    for segment in raw.split('.') {
        if identifiers.len() >= MAX_VERSION_METADATA_IDENTIFIERS {
            return Err(PluginError::InvalidVersion);
        }
        identifiers.push(parse_pre_release_identifier(segment)?);
    }
    Ok(identifiers)
}

/// Parses one pre-release identifier, enforcing no leading zeros on purely numeric values.
fn parse_pre_release_identifier(segment: &str) -> Result<PreReleaseIdentifier, PluginError> {
    if !is_valid_semver_identifier_characters(segment) {
        return Err(PluginError::InvalidVersion);
    }
    if segment.bytes().all(|byte| byte.is_ascii_digit()) {
        return Ok(PreReleaseIdentifier::Numeric(parse_strict_u64(segment)?));
    }
    Ok(PreReleaseIdentifier::Alphanumeric(segment.to_owned()))
}

/// Parses an ASCII unsigned integer rejecting empty strings and leading zeros (`01`).
fn parse_strict_u64(segment: &str) -> Result<u64, PluginError> {
    if segment.is_empty() || !segment.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(PluginError::InvalidVersion);
    }
    if segment.len() > 1 && segment.starts_with('0') {
        return Err(PluginError::InvalidVersion);
    }
    segment
        .parse::<u64>()
        .map_err(|_| PluginError::InvalidVersion)
}

/// Validates dot-separated `SemVer` build metadata identifiers without allocating.
fn validate_build_metadata(build: &str) -> Result<(), PluginError> {
    if build.is_empty() {
        return Err(PluginError::InvalidVersion);
    }
    let mut count: usize = 0;
    for segment in build.split('.') {
        count += 1;
        if count > MAX_VERSION_METADATA_IDENTIFIERS
            || !is_valid_semver_identifier_characters(segment)
        {
            return Err(PluginError::InvalidVersion);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numeric_pre_release_sorts_below_alphanumeric_and_accessors_report_core_numbers() {
        let parsed = PluginVersion::parse("3.14.159-1.alpha+meta.001").expect("valid version");
        assert_eq!(parsed.major(), 3);
        assert_eq!(parsed.minor(), 14);
        assert_eq!(parsed.patch(), 159);

        let numeric_pre = PluginVersion::parse("1.0.0-1").expect("numeric pre-release");
        let alpha_pre = PluginVersion::parse("1.0.0-alpha").expect("alpha pre-release");
        assert!(numeric_pre < alpha_pre);
    }
}
