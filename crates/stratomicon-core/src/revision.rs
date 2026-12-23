// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Canonical content revision identifier (`sha256:<64-lowercase-hex>`) used for optimistic
//! concurrency control (OCC) across vault reads, writes, and transport boundaries.

use std::fmt::{Display, Formatter, Result as FmtResult};
use std::hash::{Hash, Hasher};
use std::str::FromStr;

use stratomicon_library::{
    constant_time_eq_bytes, is_valid_sha256_hex, sha256_hex, SHA256_HEX_LEN,
};

use crate::error::CoreError;

/// Canonical prefix identifying a raw-file SHA-256 content revision token.
pub const CONTENT_REVISION_PREFIX: &str = "sha256:";

/// Exact byte length of a canonical [`Revision`] string (`"sha256:"` + 64 lowercase hex digits).
pub const CONTENT_REVISION_LEN: usize = CONTENT_REVISION_PREFIX.len() + SHA256_HEX_LEN;

/// Validated canonical file content revision in `"sha256:<64-lowercase-hex>"` format.
///
/// Computed strictly over the exact raw bytes of the persisted file on disk so structured `.nom`
/// files, raw `.nom` edits, and non-`.nom` raw text files share one deterministic, rule-blind
/// revision model.
#[derive(Clone, Debug, Eq, Ord, PartialOrd)]
pub struct Revision(String);

impl Revision {
    /// Returns the canonical `"sha256:<64-lowercase-hex>"` string slice.
    #[must_use]
    pub fn as_str(&self) -> &str {
        self.0.as_str()
    }

    /// Computes the canonical [`Revision`] of raw persisted file `bytes`.
    #[must_use]
    pub fn from_bytes(bytes: &[u8]) -> Self {
        Self::from_sha256_hex(&sha256_hex(bytes))
    }

    /// Wraps an already-computed lowercase 64-character SHA-256 hex digest as a [`Revision`].
    #[must_use]
    pub(crate) fn from_sha256_hex(hex_digest: &str) -> Self {
        debug_assert!(is_valid_sha256_hex(hex_digest));
        let mut token = String::with_capacity(CONTENT_REVISION_LEN);
        token.push_str(CONTENT_REVISION_PREFIX);
        token.push_str(hex_digest);
        Self(token)
    }

    /// Consumes this [`Revision`] and returns its owned canonical string representation.
    #[must_use]
    pub fn into_string(self) -> String {
        self.0
    }

    /// Parses and strictly validates an external `"sha256:<64-lowercase-hex>"` revision token.
    ///
    /// Rejects empty strings, missing prefixes, uppercase hexadecimal digits, whitespace,
    /// non-hex characters, and wrong lengths.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::InvalidRevision`] when `raw` does not match canonical format.
    pub fn parse(raw: &str) -> Result<Self, CoreError> {
        if raw.len() != CONTENT_REVISION_LEN {
            return Err(CoreError::InvalidRevision);
        }
        let Some(hex_part) = raw.strip_prefix(CONTENT_REVISION_PREFIX) else {
            return Err(CoreError::InvalidRevision);
        };
        if !is_valid_sha256_hex(hex_part) {
            return Err(CoreError::InvalidRevision);
        }
        Ok(Self(raw.to_owned()))
    }

    /// Parses an optional revision token, returning `Ok(None)` when `raw` is `None`.
    ///
    /// Note that `Some("")` is rejected with [`CoreError::InvalidRevision`] rather than silently
    /// treated as absent.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::InvalidRevision`] when `Some(value)` is malformed.
    pub fn parse_optional(raw: Option<&str>) -> Result<Option<Self>, CoreError> {
        raw.map(Self::parse).transpose()
    }
}

impl AsRef<str> for Revision {
    fn as_ref(&self) -> &str {
        self.as_str()
    }
}

impl Display for Revision {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        formatter.write_str(self.as_str())
    }
}

impl FromStr for Revision {
    type Err = CoreError;

    fn from_str(raw: &str) -> Result<Self, Self::Err> {
        Self::parse(raw)
    }
}

impl Hash for Revision {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.0.hash(state);
    }
}

impl PartialEq for Revision {
    fn eq(&self, other: &Self) -> bool {
        constant_time_eq_bytes(self.0.as_bytes(), other.0.as_bytes())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn from_bytes_matches_known_sha256_vectors_with_canonical_prefix() {
        let empty = Revision::from_bytes(b"");
        assert_eq!(
            empty.as_str(),
            "sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(empty.as_str().len(), CONTENT_REVISION_LEN);

        let hello = Revision::from_bytes(b"test");
        assert_eq!(
            hello.as_str(),
            "sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08"
        );
        assert_ne!(empty, hello);
        assert_eq!(
            Revision::parse(hello.as_str()).expect("valid revision"),
            hello
        );
    }

    #[test]
    fn parse_rejects_malformed_or_non_canonical_revision_tokens() {
        let valid_hex = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";
        let upper_hex = valid_hex.to_ascii_uppercase();
        let invalid_cases = [
            String::new(),
            valid_hex.to_owned(),
            format!("SHA256:{valid_hex}"),
            format!("sha256:{upper_hex}"),
            format!("sha256:{valid_hex} "),
            format!(" sha256:{valid_hex}"),
            format!("sha256:{}", &valid_hex[..63]),
            format!("sha256:{valid_hex}0"),
            format!("sha256:{}g", &valid_hex[..63]),
            "md5:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08".to_owned(),
        ];

        for invalid in invalid_cases {
            assert!(
                matches!(Revision::parse(&invalid), Err(CoreError::InvalidRevision)),
                "must reject `{invalid}`"
            );
        }
        assert!(matches!(Revision::parse_optional(None), Ok(None)));
        assert!(matches!(
            Revision::parse_optional(Some("")),
            Err(CoreError::InvalidRevision)
        ));
    }
}
