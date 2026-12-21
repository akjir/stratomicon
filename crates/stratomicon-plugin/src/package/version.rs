// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Strict Semantic Versioning 2.0.0 parsing and precedence ordering for runtime plugins.

use std::cmp::Ordering;

use stratomicon_library::semver::{SemVer, MAX_SEMVER_BYTES};

use crate::error::PluginError;

/// Maximum permitted byte length of a `version` string in `plugin.nom`.
pub const MAX_VERSION_BYTES: usize = MAX_SEMVER_BYTES;

/// Validated Semantic Versioning 2.0.0 precedence value (`MAJOR.MINOR.PATCH[-prerelease]`).
///
/// Build metadata (`+...`) is validated syntactically during [`PluginVersion::parse`] and
/// intentionally ignored in equality and ordering comparisons per `SemVer` 2.0.0 Section 10.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PluginVersion {
    inner: SemVer,
}

impl PluginVersion {
    /// Returns the numeric major version component.
    #[must_use]
    pub const fn major(&self) -> u64 {
        self.inner.major()
    }

    /// Returns the numeric minor version component.
    #[must_use]
    pub const fn minor(&self) -> u64 {
        self.inner.minor()
    }

    /// Parses and validates a Semantic Versioning 2.0.0 string via `stratomicon-library`.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError::InvalidVersion`] when length, numeric syntax, pre-release rules,
    /// or build metadata identifiers violate `SemVer` 2.0.0.
    pub fn parse(raw: &str) -> Result<Self, PluginError> {
        SemVer::parse(raw)
            .map(|inner| Self { inner })
            .map_err(|_| PluginError::InvalidVersion)
    }

    /// Returns the numeric patch version component.
    #[must_use]
    pub const fn patch(&self) -> u64 {
        self.inner.patch()
    }
}

impl Ord for PluginVersion {
    fn cmp(&self, other: &Self) -> Ordering {
        self.inner.cmp(&other.inner)
    }
}

impl PartialOrd for PluginVersion {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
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
