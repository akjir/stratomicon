// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! First-party Core plugin SHA-256 allowlist, verification diagnostics, and load reporting.

use std::collections::BTreeMap;

use stratomicon_library::{constant_time_eq_bytes, is_valid_sha256_hex};

use crate::error::PluginError;
use crate::manifest::validate;
use crate::package::safe_fs::PackageHashSummary;

/// Outcome returned when loading bundled Core plugins against a [`CorePluginWhitelist`].
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct CorePluginLoadReport {
    /// Sorted list of Core plugin IDs verified and loaded into the registry.
    pub loaded_ids: Vec<String>,
    /// Core plugin candidates rejected due to missing whitelist membership or hash mismatch.
    pub rejected: Vec<RejectedCorePlugin>,
}

/// Verified allowlist of first-party Core plugins mapping canonical plugin IDs to SHA-256 digests.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct CorePluginWhitelist {
    entries: BTreeMap<String, String>,
}

impl CorePluginWhitelist {
    /// Creates an empty [`CorePluginWhitelist`].
    #[must_use]
    pub const fn new() -> Self {
        Self {
            entries: BTreeMap::new(),
        }
    }

    /// Returns the expected 64-character lowercase SHA-256 hex digest for `plugin_id`, if whitelisted.
    #[must_use]
    pub fn expected_hash(&self, plugin_id: &str) -> Option<&str> {
        self.entries.get(plugin_id).map(String::as_str)
    }

    /// Builds a validated [`CorePluginWhitelist`] from static `(plugin_id, sha256_hex)` pairs.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError::InvalidIdentifier`] when a plugin ID is invalid,
    /// [`PluginError::CorePluginHashMismatch`] when a digest is not a 64-char lowercase hex SHA-256,
    /// or [`PluginError::DuplicatePluginId`] when an ID appears more than once.
    pub fn from_static_pairs(pairs: &[(&str, &str)]) -> Result<Self, PluginError> {
        let mut whitelist = Self::new();
        for (plugin_id, sha256) in pairs {
            whitelist.insert((*plugin_id).to_owned(), (*sha256).to_owned())?;
        }
        Ok(whitelist)
    }

    /// Inserts one validated `(plugin_id, sha256_hex)` entry into the whitelist.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] when the ID or SHA-256 hex is malformed or duplicated.
    pub fn insert(&mut self, plugin_id: String, sha256_hex: String) -> Result<(), PluginError> {
        if !validate::is_valid_plugin_identifier(&plugin_id) {
            return Err(PluginError::InvalidIdentifier);
        }
        if !is_valid_sha256_hex(&sha256_hex) {
            return Err(PluginError::CorePluginHashMismatch);
        }
        if self.entries.contains_key(&plugin_id) {
            return Err(PluginError::DuplicatePluginId);
        }
        self.entries.insert(plugin_id, sha256_hex);
        Ok(())
    }

    /// Returns true when the whitelist contains no Core plugin entries.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    /// Returns the total number of whitelisted Core plugins.
    #[must_use]
    pub fn len(&self) -> usize {
        self.entries.len()
    }

    /// Verifies `plugin_id` and `actual_sha256` in constant time against this whitelist.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError::CorePluginNotWhitelisted`] when `plugin_id` is absent or
    /// [`PluginError::CorePluginHashMismatch`] when the computed digest does not match.
    pub fn verify(&self, plugin_id: &str, actual_sha256: &str) -> Result<(), PluginError> {
        let Some(expected) = self.entries.get(plugin_id) else {
            return Err(PluginError::CorePluginNotWhitelisted);
        };
        if constant_time_eq_bytes(expected.as_bytes(), actual_sha256.as_bytes()) {
            Ok(())
        } else {
            Err(PluginError::CorePluginHashMismatch)
        }
    }
}

/// Static `(plugin_id, sha256)` entry describing one whitelisted Core plugin.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct CorePluginWhitelistEntry {
    /// Stable lowercase Core plugin identifier.
    pub id: &'static str,
    /// Expected 64-character lowercase SHA-256 hex digest of the runtime package.
    pub sha256: &'static str,
}

/// Diagnostic record describing a Core plugin candidate rejected during whitelist verification.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RejectedCorePlugin {
    /// Sanitized human-readable reason for rejection.
    pub detail: String,
    /// Stable lowercase identifier of the rejected plugin candidate.
    pub plugin_id: String,
    /// Machine-readable rejection code (`core_plugin_not_whitelisted` or `core_plugin_hash_mismatch`).
    pub reason_code: &'static str,
}

/// Builds a [`RejectedCorePlugin`] diagnostic record from a verification [`PluginError`].
pub(crate) fn rejected_core_plugin(plugin_id: &str, error: &PluginError) -> RejectedCorePlugin {
    RejectedCorePlugin {
        detail: error.public_message().to_owned(),
        plugin_id: plugin_id.to_owned(),
        reason_code: error.code(),
    }
}

/// Verifies one Core plugin candidate against `whitelist` and returns its verified canonical
/// package hash summary (including any single-pass tracked `.wasm` SHA-256 digest).
///
/// # Errors
///
/// Returns [`RejectedCorePlugin`] when `plugin_id` is not whitelisted, its digest cannot be computed,
/// or its computed digest does not match `whitelist`.
pub(crate) fn verify_core_candidate<F>(
    plugin_id: &str,
    whitelist: &CorePluginWhitelist,
    compute_sha256_summary: F,
) -> Result<PackageHashSummary, RejectedCorePlugin>
where
    F: FnOnce() -> Result<Option<PackageHashSummary>, PluginError>,
{
    if whitelist.expected_hash(plugin_id).is_none() {
        return Err(rejected_core_plugin(
            plugin_id,
            &PluginError::CorePluginNotWhitelisted,
        ));
    }

    let Ok(Some(summary)) = compute_sha256_summary() else {
        return Err(rejected_core_plugin(
            plugin_id,
            &PluginError::CorePluginHashMismatch,
        ));
    };

    if let Err(error) = whitelist.verify(plugin_id, &summary.package_sha256) {
        return Err(rejected_core_plugin(plugin_id, &error));
    }

    Ok(summary)
}
