// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Strict Semantic Versioning 2.0.0 validation, parsing, formatting, and precedence ordering.

use std::cmp::Ordering;
use std::error::Error;
use std::fmt::{Display, Formatter, Result as FmtResult};
use std::hash::{Hash, Hasher};
use std::str::FromStr;

/// Maximum permitted ASCII byte length of a strict `SemVer` 2.0.0 string (`STRAT-RULESET-008`).
pub const MAX_SEMVER_BYTES: usize = 128;

/// One validated dot-separated `SemVer` 2.0.0 pre-release identifier (Section 11.4).
#[derive(Clone, Debug, Eq, Hash, PartialEq)]
pub enum PreReleaseIdentifier {
    /// Identifier containing at least one ASCII letter or hyphen (`[0-9A-Za-z-]+`).
    Alphanumeric(String),
    /// Purely numeric identifier without leading zeros (`0` or `[1-9][0-9]*`).
    Numeric(String),
}

impl PreReleaseIdentifier {
    /// Returns the raw validated identifier text.
    #[must_use]
    pub fn as_str(&self) -> &str {
        match self {
            Self::Alphanumeric(value) | Self::Numeric(value) => value.as_str(),
        }
    }
}

impl Display for PreReleaseIdentifier {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        formatter.write_str(self.as_str())
    }
}

impl Ord for PreReleaseIdentifier {
    fn cmp(&self, other: &Self) -> Ordering {
        match (self, other) {
            (Self::Numeric(left), Self::Numeric(right)) => {
                // Canonical no-leading-zero decimal strings order identically by length then ASCII.
                left.len().cmp(&right.len()).then_with(|| left.cmp(right))
            }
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

/// Validated Semantic Versioning 2.0.0 value (`MAJOR.MINOR.PATCH[-prerelease][+build]`).
///
/// Equality, hashing, and precedence ordering ignore build metadata per `SemVer` 2.0.0 Section 10.
#[derive(Clone, Debug)]
pub struct SemVer {
    build_metadata: Option<String>,
    major: u64,
    minor: u64,
    patch: u64,
    pre_release: Vec<PreReleaseIdentifier>,
}

impl SemVer {
    /// Returns the optional validated build metadata string after `+`.
    #[must_use]
    pub fn build_metadata(&self) -> Option<&str> {
        self.build_metadata.as_deref()
    }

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

    /// Parses and validates a strict `SemVer` 2.0.0 string within `1..=128` ASCII bytes.
    ///
    /// # Errors
    ///
    /// Returns [`SemVerError`] when bounds, core numeric components, pre-release identifiers,
    /// or build metadata violate `SemVer` 2.0.0.
    pub fn parse(raw: &str) -> Result<Self, SemVerError> {
        let (core_part, pre_release_part, build_part) = split_semver_parts(raw)?;
        let (major, minor, patch) = parse_core_triplet(core_part)?;
        if let Some(raw_build) = build_part {
            validate_build_metadata(raw_build)?;
        }
        let pre_release = match pre_release_part {
            Some(raw_pre_release) => parse_pre_release(raw_pre_release)?,
            None => Vec::new(),
        };
        let build_metadata = build_part.map(str::to_owned);

        Ok(Self {
            build_metadata,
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

    /// Returns the ordered pre-release identifiers (empty for stable releases).
    #[must_use]
    pub fn pre_release(&self) -> &[PreReleaseIdentifier] {
        &self.pre_release
    }
}

impl Display for SemVer {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        write!(formatter, "{}.{}.{}", self.major, self.minor, self.patch)?;
        if !self.pre_release.is_empty() {
            formatter.write_str("-")?;
            for (index, identifier) in self.pre_release.iter().enumerate() {
                if index > 0 {
                    formatter.write_str(".")?;
                }
                formatter.write_str(identifier.as_str())?;
            }
        }
        if let Some(build) = &self.build_metadata {
            formatter.write_str("+")?;
            formatter.write_str(build)?;
        }
        Ok(())
    }
}

impl Eq for SemVer {}

impl FromStr for SemVer {
    type Err = SemVerError;

    fn from_str(raw: &str) -> Result<Self, Self::Err> {
        Self::parse(raw)
    }
}

impl Hash for SemVer {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.major.hash(state);
        self.minor.hash(state);
        self.patch.hash(state);
        self.pre_release.hash(state);
    }
}

impl Ord for SemVer {
    fn cmp(&self, other: &Self) -> Ordering {
        let core_order =
            (self.major, self.minor, self.patch).cmp(&(other.major, other.minor, other.patch));
        if core_order != Ordering::Equal {
            return core_order;
        }
        compare_pre_release_lists(&self.pre_release, &other.pre_release)
    }
}

impl PartialEq for SemVer {
    fn eq(&self, other: &Self) -> bool {
        self.major == other.major
            && self.minor == other.minor
            && self.patch == other.patch
            && self.pre_release == other.pre_release
    }
}

impl PartialOrd for SemVer {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

/// Typed error returned when parsing a strict `SemVer` 2.0.0 string fails.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum SemVerError {
    /// Build metadata after `+` is empty or contains an invalid identifier.
    InvalidBuildMetadata,
    /// Core `MAJOR.MINOR.PATCH` triplet is malformed, overflows `u64`, or has leading zeros.
    InvalidCoreVersion,
    /// Pre-release section after `-` is empty or contains an invalid identifier or leading zero.
    InvalidPreRelease,
    /// Input is empty, non-ASCII, or exceeds [`MAX_SEMVER_BYTES`].
    InvalidSyntax,
}

impl Display for SemVerError {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        let message = match self {
            Self::InvalidBuildMetadata => "invalid SemVer 2.0.0 build metadata",
            Self::InvalidCoreVersion => "invalid SemVer 2.0.0 MAJOR.MINOR.PATCH triplet",
            Self::InvalidPreRelease => "invalid SemVer 2.0.0 pre-release identifier",
            Self::InvalidSyntax => "invalid SemVer 2.0.0 syntax or length",
        };
        formatter.write_str(message)
    }
}

impl Error for SemVerError {}

/// Classification of one validated `SemVer` 2.0.0 pre-release segment.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum PreReleaseKind {
    Alphanumeric,
    Numeric,
}

/// Returns true when `raw` is a strict `SemVer` 2.0.0 string within `1..=128` ASCII bytes
/// (`STRAT-RULESET-008`), validating in a single allocation-free pass.
#[must_use]
pub fn is_valid_semver(raw: &str) -> bool {
    let Ok((core_part, pre_release_part, build_part)) = split_semver_parts(raw) else {
        return false;
    };
    if let Some(build) = build_part {
        if validate_build_metadata(build).is_err() {
            return false;
        }
    }
    if let Some(pre_release) = pre_release_part {
        if validate_pre_release(pre_release).is_err() {
            return false;
        }
    }
    parse_core_triplet(core_part).is_ok()
}

/// Validates one pre-release segment and classifies it as numeric or alphanumeric.
fn classify_pre_release_segment(segment: &str) -> Result<PreReleaseKind, SemVerError> {
    if !is_valid_semver_identifier(segment) {
        return Err(SemVerError::InvalidPreRelease);
    }
    if segment.bytes().all(|byte| byte.is_ascii_digit()) {
        if segment.len() > 1 && segment.starts_with('0') {
            return Err(SemVerError::InvalidPreRelease);
        }
        return Ok(PreReleaseKind::Numeric);
    }
    Ok(PreReleaseKind::Alphanumeric)
}

/// Compares two `SemVer` 2.0.0 pre-release lists (stable release outranks any pre-release).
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

/// Returns true when every byte in `segment` is an ASCII letter, digit, or hyphen (`[0-9A-Za-z-]+`).
fn is_valid_semver_identifier(segment: &str) -> bool {
    !segment.is_empty()
        && segment
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
}

/// Parses `MAJOR.MINOR.PATCH` enforcing non-negative `u64` components without leading zeros.
fn parse_core_triplet(core: &str) -> Result<(u64, u64, u64), SemVerError> {
    let mut segments = core.split('.');
    let (Some(major), Some(minor), Some(patch), None) = (
        segments.next(),
        segments.next(),
        segments.next(),
        segments.next(),
    ) else {
        return Err(SemVerError::InvalidCoreVersion);
    };
    Ok((
        parse_strict_u64(major)?,
        parse_strict_u64(minor)?,
        parse_strict_u64(patch)?,
    ))
}

/// Parses dot-separated `SemVer` 2.0.0 pre-release identifiers into typed precedence tokens.
fn parse_pre_release(raw: &str) -> Result<Vec<PreReleaseIdentifier>, SemVerError> {
    if raw.is_empty() {
        return Err(SemVerError::InvalidPreRelease);
    }
    let mut identifiers = Vec::new();
    for segment in raw.split('.') {
        let identifier = match classify_pre_release_segment(segment)? {
            PreReleaseKind::Alphanumeric => PreReleaseIdentifier::Alphanumeric(segment.to_owned()),
            PreReleaseKind::Numeric => PreReleaseIdentifier::Numeric(segment.to_owned()),
        };
        identifiers.push(identifier);
    }
    Ok(identifiers)
}

/// Parses an ASCII unsigned `u64` decimal component rejecting empty strings and leading zeros.
fn parse_strict_u64(segment: &str) -> Result<u64, SemVerError> {
    if segment.is_empty() || !segment.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(SemVerError::InvalidCoreVersion);
    }
    if segment.len() > 1 && segment.starts_with('0') {
        return Err(SemVerError::InvalidCoreVersion);
    }
    segment
        .parse::<u64>()
        .map_err(|_| SemVerError::InvalidCoreVersion)
}

/// Enforces `1..=MAX_SEMVER_BYTES` ASCII bounds and splits `(core, pre_release, build_metadata)`.
fn split_semver_parts(raw: &str) -> Result<(&str, Option<&str>, Option<&str>), SemVerError> {
    if raw.is_empty() || raw.len() > MAX_SEMVER_BYTES || !raw.is_ascii() {
        return Err(SemVerError::InvalidSyntax);
    }
    let (without_build, build_part) = match raw.split_once('+') {
        Some((prefix, build)) => (prefix, Some(build)),
        None => (raw, None),
    };
    let (core_part, pre_release_part) = match without_build.split_once('-') {
        Some((core, pre_release)) => (core, Some(pre_release)),
        None => (without_build, None),
    };
    Ok((core_part, pre_release_part, build_part))
}

/// Validates dot-separated `SemVer` 2.0.0 build metadata identifiers without allocating.
fn validate_build_metadata(build: &str) -> Result<(), SemVerError> {
    if build.is_empty() {
        return Err(SemVerError::InvalidBuildMetadata);
    }
    for segment in build.split('.') {
        if !is_valid_semver_identifier(segment) {
            return Err(SemVerError::InvalidBuildMetadata);
        }
    }
    Ok(())
}

/// Validates dot-separated `SemVer` 2.0.0 pre-release identifiers without allocating.
fn validate_pre_release(raw: &str) -> Result<(), SemVerError> {
    if raw.is_empty() {
        return Err(SemVerError::InvalidPreRelease);
    }
    for segment in raw.split('.') {
        let _ = classify_pre_release_segment(segment)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::collections::hash_map::DefaultHasher;

    use super::*;

    fn hash_semver(version: &SemVer) -> u64 {
        let mut hasher = DefaultHasher::new();
        version.hash(&mut hasher);
        hasher.finish()
    }

    #[test]
    fn semver_parse_display_accessors_and_ordering_follow_spec_section_10_and_11() {
        let ordered = [
            "0.0.0",
            "0.1.0",
            "0.2.0",
            "0.10.0",
            "1.0.0-0",
            "1.0.0-1",
            "1.0.0-2",
            "1.0.0-10",
            "1.0.0-18446744073709551615",
            "1.0.0-18446744073709551616",
            "1.0.0-99999999999999999999999",
            "1.0.0-alpha",
            "1.0.0-alpha.1",
            "1.0.0-alpha.beta",
            "1.0.0-beta",
            "1.0.0-beta.2",
            "1.0.0-beta.11",
            "1.0.0-rc.1",
            "1.0.0",
            "2.0.0",
            "18446744073709551615.0.0",
        ];
        let parsed: Vec<SemVer> = ordered
            .iter()
            .map(|raw| {
                assert!(is_valid_semver(raw), "expected valid semver `{raw}`");
                let parsed: SemVer = raw.parse().expect("valid semver must parse");
                assert_eq!(parsed.to_string(), *raw);
                parsed
            })
            .collect();
        for pair in parsed.windows(2) {
            assert!(pair[0] < pair[1], "expected {:?} < {:?}", pair[0], pair[1]);
        }

        let detailed = SemVer::parse("3.14.159-1.alpha.01a+meta.001-sha").expect("detailed semver");
        assert_eq!(detailed.major(), 3);
        assert_eq!(detailed.minor(), 14);
        assert_eq!(detailed.patch(), 159);
        assert_eq!(
            detailed.pre_release(),
            &[
                PreReleaseIdentifier::Numeric("1".to_owned()),
                PreReleaseIdentifier::Alphanumeric("alpha".to_owned()),
                PreReleaseIdentifier::Alphanumeric("01a".to_owned()),
            ]
        );
        assert_eq!(detailed.pre_release()[0].to_string(), "1");
        assert_eq!(detailed.pre_release()[1].to_string(), "alpha");
        assert_eq!(detailed.build_metadata(), Some("meta.001-sha"));
        assert_eq!(detailed.to_string(), "3.14.159-1.alpha.01a+meta.001-sha");

        let build_one = SemVer::parse("1.2.3+build-1").expect("build-1 valid");
        let build_two = SemVer::parse("1.2.3+build.2").expect("build.2 valid");
        let plain = SemVer::parse("1.2.3").expect("plain valid");
        assert_eq!(build_one.pre_release(), &[]);
        assert_eq!(build_one.build_metadata(), Some("build-1"));
        assert_eq!(build_one, build_two);
        assert_eq!(build_one, plain);
        assert_eq!(build_one.cmp(&build_two), Ordering::Equal);
        assert_eq!(build_one.cmp(&plain), Ordering::Equal);
        assert_eq!(hash_semver(&build_one), hash_semver(&build_two));
        assert_eq!(hash_semver(&build_one), hash_semver(&plain));
    }

    #[test]
    fn semver_enforces_strict_bounds_and_rejects_malformed_inputs() {
        let prefix = "1.0.0+";
        let exact_max = format!("{prefix}{}", "a".repeat(MAX_SEMVER_BYTES - prefix.len()));
        let over_max = format!("{exact_max}a");
        assert_eq!(exact_max.len(), MAX_SEMVER_BYTES);
        assert!(is_valid_semver(&exact_max));
        assert!(SemVer::parse(&exact_max).is_ok());
        assert!(!is_valid_semver(&over_max));
        assert_eq!(SemVer::parse(&over_max), Err(SemVerError::InvalidSyntax));

        for (invalid, expected_error) in [
            ("", SemVerError::InvalidSyntax),
            ("1.0.0-α", SemVerError::InvalidSyntax),
            ("   ", SemVerError::InvalidCoreVersion),
            ("1", SemVerError::InvalidCoreVersion),
            ("1.2", SemVerError::InvalidCoreVersion),
            ("1.2.3.4", SemVerError::InvalidCoreVersion),
            ("v1.2.3", SemVerError::InvalidCoreVersion),
            ("01.2.3", SemVerError::InvalidCoreVersion),
            ("1.02.3", SemVerError::InvalidCoreVersion),
            ("1.2.03", SemVerError::InvalidCoreVersion),
            ("18446744073709551616.0.0", SemVerError::InvalidCoreVersion),
            ("1.2.3-", SemVerError::InvalidPreRelease),
            ("1.2.3-01", SemVerError::InvalidPreRelease),
            ("1.2.3-alpha.01", SemVerError::InvalidPreRelease),
            ("1.2.3-alpha..1", SemVerError::InvalidPreRelease),
            ("1.2.3-alpha_1", SemVerError::InvalidPreRelease),
            ("1.2.3+", SemVerError::InvalidBuildMetadata),
            ("1.2.3+build..1", SemVerError::InvalidBuildMetadata),
            ("1.2.3+a+b", SemVerError::InvalidBuildMetadata),
            ("1.2.3+build_1", SemVerError::InvalidBuildMetadata),
        ] {
            assert!(
                !is_valid_semver(invalid),
                "expected is_valid_semver false for `{invalid:?}`"
            );
            assert_eq!(
                SemVer::parse(invalid),
                Err(expected_error),
                "expected {expected_error:?} for `{invalid:?}`"
            );
        }

        for error_variant in [
            SemVerError::InvalidBuildMetadata,
            SemVerError::InvalidCoreVersion,
            SemVerError::InvalidPreRelease,
            SemVerError::InvalidSyntax,
        ] {
            assert!(!error_variant.to_string().is_empty());
            let error_ref: &dyn Error = &error_variant;
            assert!(error_ref.source().is_none());
        }
    }
}
