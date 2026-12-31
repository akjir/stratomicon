// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Desktop live vault filesystem watcher runtime (`Windows` and `Linux`; disabled on `Android`).
//!
//! Observes the active open vault root with the approved `notify` crate and feeds coalesced,
//! exclusion-filtered, echo-suppressed external filesystem changes into
//! [`CoreBridge::reconcile_external_changes_for_epoch`] and
//! [`CoreBridge::reconcile_external_vault_rescan_for_epoch`]. On `Android`, the runtime is
//! compiled out via `#[cfg(not(target_os = "android"))]` with zero threads, fields, or watchers.

#[cfg(not(target_os = "android"))]
mod desktop;
#[cfg(all(test, not(target_os = "android")))]
mod desktop_tests;
#[cfg(not(target_os = "android"))]
mod platform;
#[cfg(not(target_os = "android"))]
mod state;

#[cfg(any(test, not(target_os = "android")))]
use std::path::Path;
#[cfg(not(target_os = "android"))]
use std::sync::Arc;

#[cfg(any(test, not(target_os = "android")))]
use stratomicon_core::{
    VAULT_SHARED_PLUGIN_SETTINGS_SUBDIRECTORY, VAULT_SHARED_SETTINGS_FILE_NAME,
    VAULT_SHARED_SETTINGS_SUBDIRECTORY,
};
#[cfg(any(test, not(target_os = "android")))]
use stratomicon_library::is_forbidden_control_or_bidi;
#[cfg(not(target_os = "android"))]
use stratomicon_protocol::CoreBridge;

/// Runtime managing automatic desktop vault filesystem watching bound to a [`CoreBridge`].
#[cfg(not(target_os = "android"))]
pub struct VaultWatcherRuntime {
    inner: Arc<desktop::DesktopVaultWatcher>,
}

#[cfg(not(target_os = "android"))]
impl VaultWatcherRuntime {
    /// Creates a live vault watcher runtime attached to `bridge` (`Windows` / `Linux`).
    #[must_use]
    pub fn new(bridge: &CoreBridge) -> Arc<Self> {
        let inner = desktop::DesktopVaultWatcher::new(bridge);
        Arc::new(Self { inner })
    }

    /// Creates a desktop vault watcher with an explicit trailing-edge debounce duration (tests only).
    #[cfg(test)]
    #[must_use]
    pub(crate) fn new_with_debounce(
        bridge: &CoreBridge,
        debounce: std::time::Duration,
    ) -> Arc<Self> {
        let inner = desktop::DesktopVaultWatcher::new_with_debounce(bridge, debounce);
        Arc::new(Self { inner })
    }

    /// Returns the current monotonic detach generation counter (tests).
    #[cfg(test)]
    #[must_use]
    pub(crate) fn detach_generation(&self) -> u64 {
        self.inner.detach_generation()
    }

    /// Returns true when the attached watcher is currently marked degraded (tests).
    #[cfg(test)]
    #[must_use]
    pub(crate) fn is_degraded(&self) -> bool {
        self.inner.is_degraded()
    }

    /// Returns true when an active OS filesystem watcher is currently attached to an open vault.
    #[cfg(test)]
    #[must_use]
    pub(crate) fn is_watching(&self) -> bool {
        self.inner.is_watching()
    }

    /// Notifies the watcher that the main desktop window regained OS focus so degraded or
    /// overflowed watch sessions can rebind and run a silent catch-up rescan.
    pub fn notify_window_focused(&self) {
        self.inner.notify_window_focused();
    }

    /// Stops any active OS watcher handles and joins/shuts down the background worker cleanly.
    pub fn shutdown(&self) {
        self.inner.shutdown();
    }

    /// Exercises generation-guarded OS driver installation against a stale detach generation (tests).
    #[cfg(test)]
    #[must_use]
    pub(crate) fn try_install_driver_for_generation(&self, expected_generation: u64) -> bool {
        self.inner
            .try_install_driver_for_generation(expected_generation)
    }

    /// Returns the count of currently attached OS watch directories (tests).
    #[cfg(test)]
    #[must_use]
    pub(crate) fn watched_dir_count(&self) -> usize {
        self.inner.watched_dir_count()
    }
}

/// Classification of OS filesystem events targeting `<vault>/.stratomicon` or its synced settings tree.
#[cfg(any(test, not(target_os = "android")))]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum VaultSharedPathMatch {
    /// `<vault>/.stratomicon`, `<vault>/.stratomicon/settings`, or `<vault>/.stratomicon/settings/plugins`.
    SharedSettingsDir,
    /// `<vault>/.stratomicon/settings.nom` or `<vault>/.stratomicon/settings/plugins/<plugin_id>.nom`.
    VaultSharedConfigFile,
}

/// Classifies whether an OS-reported path targets `<vault>/.stratomicon`, its synced settings
/// directories (`settings/`, `settings/plugins/`), `.stratomicon/settings.nom`, or
/// `.stratomicon/settings/plugins/<plugin_id>.nom`, ignoring every other entry under `.stratomicon/`.
#[cfg(any(test, not(target_os = "android")))]
pub(crate) fn classify_vault_shared_path(
    event_path: &Path,
    canonical_root: &Path,
    case_insensitive: bool,
) -> Option<VaultSharedPathMatch> {
    let root_raw = canonical_root.to_str()?;
    let event_raw = event_path.to_str()?;
    classify_vault_shared_str(event_raw, root_raw, case_insensitive)
}

/// Pure string implementation of [`classify_vault_shared_path`] supporting POSIX and Windows paths.
#[cfg(any(test, not(target_os = "android")))]
pub(crate) fn classify_vault_shared_str(
    event_raw: &str,
    root_raw: &str,
    case_insensitive: bool,
) -> Option<VaultSharedPathMatch> {
    let root_clean = strip_windows_verbatim_prefix(root_raw);
    let event_clean = strip_windows_verbatim_prefix(event_raw);

    let root_segments = split_comparable_segments(&root_clean, case_insensitive);
    let event_segments = split_comparable_segments(&event_clean, case_insensitive);
    if root_segments.is_empty() || event_segments.len() <= root_segments.len() {
        return None;
    }

    for (root_part, event_part) in root_segments.iter().zip(event_segments.iter()) {
        let matched = if case_insensitive {
            root_part.eq_ignore_ascii_case(event_part)
        } else {
            root_part == event_part
        };
        if !matched {
            return None;
        }
    }

    let relative_parts = &event_segments[root_segments.len()..];
    let matches_segment = |actual: &str, expected: &str| {
        if case_insensitive {
            actual.eq_ignore_ascii_case(expected)
        } else {
            actual == expected
        }
    };
    match relative_parts {
        [first] if matches_segment(first, ".stratomicon") => {
            Some(VaultSharedPathMatch::SharedSettingsDir)
        }
        [first, second]
            if matches_segment(first, ".stratomicon")
                && matches_segment(second, VAULT_SHARED_SETTINGS_FILE_NAME) =>
        {
            Some(VaultSharedPathMatch::VaultSharedConfigFile)
        }
        [first, second]
            if matches_segment(first, ".stratomicon")
                && matches_segment(second, VAULT_SHARED_SETTINGS_SUBDIRECTORY) =>
        {
            Some(VaultSharedPathMatch::SharedSettingsDir)
        }
        [first, second, third]
            if matches_segment(first, ".stratomicon")
                && matches_segment(second, VAULT_SHARED_SETTINGS_SUBDIRECTORY)
                && matches_segment(third, VAULT_SHARED_PLUGIN_SETTINGS_SUBDIRECTORY) =>
        {
            Some(VaultSharedPathMatch::SharedSettingsDir)
        }
        [first, second, third, fourth]
            if matches_segment(first, ".stratomicon")
                && matches_segment(second, VAULT_SHARED_SETTINGS_SUBDIRECTORY)
                && matches_segment(third, VAULT_SHARED_PLUGIN_SETTINGS_SUBDIRECTORY)
                && is_valid_shared_plugin_settings_filename(fourth, case_insensitive) =>
        {
            Some(VaultSharedPathMatch::VaultSharedConfigFile)
        }
        _ => None,
    }
}

/// Validates `<plugin_id>.nom` inside `.stratomicon/settings/plugins/`.
#[cfg(any(test, not(target_os = "android")))]
fn is_valid_shared_plugin_settings_filename(file_name: &str, case_insensitive: bool) -> bool {
    let stem = if case_insensitive {
        let lower = file_name.to_ascii_lowercase();
        let Some(stripped) = lower.strip_suffix(".nom") else {
            return false;
        };
        if stripped.is_empty()
            || stripped.len() > 32
            || matches!(
                stripped,
                "core" | "deleted" | "ruleset" | "config" | "settings"
            )
        {
            return false;
        }
        let bytes = stripped.as_bytes();
        return bytes[0].is_ascii_lowercase()
            && bytes
                .iter()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-');
    } else {
        let Some(stripped) = file_name.strip_suffix(".nom") else {
            return false;
        };
        stripped
    };
    if stem.is_empty()
        || stem.len() > 32
        || matches!(stem, "core" | "deleted" | "ruleset" | "config" | "settings")
    {
        return false;
    }
    let bytes = stem.as_bytes();
    bytes[0].is_ascii_lowercase()
        && bytes
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
}

/// Converts an OS-reported filesystem path into a validated, non-hidden vault-relative forward-slash
/// path beneath `canonical_root`, returning `None` for the root itself, outside paths, dot-prefixed
/// segments (`.stratomicon`, `.git`, `.tmp`), traversal segments, or control/BiDi characters.
#[cfg(any(test, not(target_os = "android")))]
pub(crate) fn normalize_vault_relative_path(
    event_path: &Path,
    canonical_root: &Path,
    case_insensitive: bool,
) -> Option<String> {
    let root_raw = canonical_root.to_str()?;
    let event_raw = event_path.to_str()?;
    normalize_vault_relative_str(event_raw, root_raw, case_insensitive)
}

/// Pure string implementation of [`normalize_vault_relative_path`] supporting both POSIX and
/// Windows drive/UNC/`\\?\` verbatim paths for cross-platform unit testability.
#[cfg(any(test, not(target_os = "android")))]
pub(crate) fn normalize_vault_relative_str(
    event_raw: &str,
    root_raw: &str,
    case_insensitive: bool,
) -> Option<String> {
    let root_clean = strip_windows_verbatim_prefix(root_raw);
    let event_clean = strip_windows_verbatim_prefix(event_raw);

    let root_segments = split_comparable_segments(&root_clean, case_insensitive);
    let event_segments = split_comparable_segments(&event_clean, case_insensitive);
    if root_segments.is_empty() || event_segments.len() <= root_segments.len() {
        return None;
    }

    for (root_part, event_part) in root_segments.iter().zip(event_segments.iter()) {
        let matched = if case_insensitive {
            root_part.eq_ignore_ascii_case(event_part)
        } else {
            root_part == event_part
        };
        if !matched {
            return None;
        }
    }

    let relative_parts = &event_segments[root_segments.len()..];
    if relative_parts.is_empty() {
        return None;
    }
    let mut joined = String::new();
    for (index, segment) in relative_parts.iter().enumerate() {
        if segment.is_empty()
            || *segment == "."
            || *segment == ".."
            || segment.starts_with('.')
            || segment.chars().any(is_forbidden_control_or_bidi)
        {
            return None;
        }
        if index > 0 {
            joined.push('/');
        }
        joined.push_str(segment);
    }
    Some(joined)
}

/// Splits an absolute path string into comparable segments while keeping the leading root marker.
#[cfg(any(test, not(target_os = "android")))]
fn split_comparable_segments(raw: &str, split_backslash: bool) -> Vec<&str> {
    let splitter = |character: char| character == '/' || (split_backslash && character == '\\');
    let mut parts = Vec::new();
    if raw.starts_with("//") || (split_backslash && raw.starts_with(r"\\")) {
        parts.push("//");
    } else if raw.starts_with('/') {
        parts.push("/");
    }
    for segment in raw.split(splitter) {
        if !segment.is_empty() {
            parts.push(segment);
        }
    }
    parts
}

/// Strips optional Windows verbatim path prefixes (`\\?\UNC\` to `//`, `\\?\` to empty).
#[cfg(any(test, not(target_os = "android")))]
fn strip_windows_verbatim_prefix(raw: &str) -> std::borrow::Cow<'_, str> {
    if let Some(unc_rest) = raw
        .strip_prefix(r"\\?\UNC\")
        .or_else(|| raw.strip_prefix(r"\\?\unc\"))
        .or_else(|| raw.strip_prefix("//?/UNC/"))
        .or_else(|| raw.strip_prefix("//?/unc/"))
    {
        return std::borrow::Cow::Owned(format!("//{unc_rest}"));
    }
    if let Some(rest) = raw
        .strip_prefix(r"\\?\")
        .or_else(|| raw.strip_prefix("//?/"))
    {
        return std::borrow::Cow::Borrowed(rest);
    }
    std::borrow::Cow::Borrowed(raw)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_vault_relative_str_handles_posix_windows_verbatim_and_blocks_hidden_segments() {
        assert_eq!(
            normalize_vault_relative_str(
                "/home/user/vault/Notes/Alpha.nom",
                "/home/user/vault",
                false
            ),
            Some("Notes/Alpha.nom".to_owned())
        );
        assert_eq!(
            normalize_vault_relative_str("/home/user/vault", "/home/user/vault", false),
            None
        );
        assert_eq!(
            normalize_vault_relative_str(
                "/home/user/vault/.stratomicon/index.sqlite3-wal",
                "/home/user/vault",
                false
            ),
            None
        );
        assert_eq!(
            normalize_vault_relative_str(
                "/home/user/vault/.git/objects/ab/1234",
                "/home/user/vault",
                false
            ),
            None
        );
        assert_eq!(
            normalize_vault_relative_str(
                "/home/user/vault/Notes/.tmp-save",
                "/home/user/vault",
                false
            ),
            None
        );
        assert_eq!(
            normalize_vault_relative_str(
                "/home/user/vault-other/Note.nom",
                "/home/user/vault",
                false
            ),
            None
        );

        // Windows verbatim canonical root vs non-verbatim ReadDirectoryChangesW mixed-case path.
        assert_eq!(
            normalize_vault_relative_str(
                r"c:\Users\Stefan\Vault\Projects\Plan.nom",
                r"\\?\C:\Users\Stefan\Vault",
                true
            ),
            Some("Projects/Plan.nom".to_owned())
        );
        assert_eq!(
            normalize_vault_relative_str(
                r"\\?\UNC\fileserver\share\Vault\Docs\Note.nom",
                r"\\fileserver\share\Vault",
                true
            ),
            Some("Docs/Note.nom".to_owned())
        );
        assert_eq!(
            normalize_vault_relative_str(
                r"C:\Users\Stefan\Vault\Notes\bad\u{202E}name.nom",
                r"\\?\C:\Users\Stefan\Vault",
                true
            ),
            Some(r"Notes/bad/u{202E}name.nom".to_owned())
        );
        assert_eq!(
            normalize_vault_relative_str("/vault/Notes/bidi\u{202E}file.nom", "/vault", false),
            None
        );
    }

    #[test]
    fn classify_vault_shared_str_matches_only_shared_settings_tree_and_files() {
        assert_eq!(
            classify_vault_shared_str("/home/user/vault/.stratomicon", "/home/user/vault", false),
            Some(VaultSharedPathMatch::SharedSettingsDir)
        );
        assert_eq!(
            classify_vault_shared_str(
                "/home/user/vault/.stratomicon/settings",
                "/home/user/vault",
                false
            ),
            Some(VaultSharedPathMatch::SharedSettingsDir)
        );
        assert_eq!(
            classify_vault_shared_str(
                "/home/user/vault/.stratomicon/settings/plugins",
                "/home/user/vault",
                false
            ),
            Some(VaultSharedPathMatch::SharedSettingsDir)
        );
        assert_eq!(
            classify_vault_shared_str(
                "/home/user/vault/.stratomicon/settings.nom",
                "/home/user/vault",
                false
            ),
            Some(VaultSharedPathMatch::VaultSharedConfigFile)
        );
        assert_eq!(
            classify_vault_shared_str(
                "/home/user/vault/.stratomicon/settings/plugins/app-docs.nom",
                "/home/user/vault",
                false
            ),
            Some(VaultSharedPathMatch::VaultSharedConfigFile)
        );
        assert_eq!(
            classify_vault_shared_str(
                r"c:\Users\Stefan\Vault\.Stratomicon\SETTINGS.NOM",
                r"\\?\C:\Users\Stefan\Vault",
                true
            ),
            Some(VaultSharedPathMatch::VaultSharedConfigFile)
        );
        assert_eq!(
            classify_vault_shared_str(
                r"c:\Users\Stefan\Vault\.Stratomicon\Settings\Plugins\APP-DOCS.NOM",
                r"\\?\C:\Users\Stefan\Vault",
                true
            ),
            Some(VaultSharedPathMatch::VaultSharedConfigFile)
        );
        for ignored in [
            "/home/user/vault",
            "/home/user/vault/settings.nom",
            "/home/user/vault/.stratomicon/config.nom",
            "/home/user/vault/.stratomicon/index.sqlite3-wal",
            "/home/user/vault/.stratomicon/settings.nom.tmp",
            "/home/user/vault/.stratomicon/plugins/ext/plugin.nom",
            "/home/user/vault/.stratomicon/settings/plugins/core.nom",
            "/home/user/vault/.stratomicon/settings/plugins/nested/app-docs.nom",
            "/home/user/vault/.git/settings.nom",
            "/home/user/vault-other/.stratomicon/settings.nom",
        ] {
            assert_eq!(
                classify_vault_shared_str(ignored, "/home/user/vault", false),
                None,
                "path `{ignored}` must not match vault_shared settings target"
            );
        }
    }
}
