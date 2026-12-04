// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Compile-time embedded Core plugin assets and atomic runtime materialization.
//!
//! Ensures packaged mobile (Android) and standalone desktop builds can always materialize and
//! SHA-256-verify the first-party Core plugins (`app-base`, `app-log`, `pdf`) inside platform
//! app-local storage without depending on workspace paths or Android virtual `AssetManager` URIs.

use std::fs;
use std::io::{Error as IoError, ErrorKind};
use std::path::{Path, PathBuf};
use std::process;
use std::time::{SystemTime, UNIX_EPOCH};

/// Hidden marker file written after staging completes to confirm an intact bundle directory.
const BUNDLE_READY_MARKER_FILE: &str = ".bundle-ready";

/// Subdirectory inside app-local data storage hosting content-addressed Core plugin bundles.
const CORE_PLUGINS_SUBDIR: &str = "core-plugins";

/// Prefix for temporary sibling staging directories prior to atomic promotion.
const STAGING_DIR_PREFIX: &str = ".staging-";

/// Single runtime asset belonging to a compile-time embedded Core plugin package.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct EmbeddedCorePluginFile {
    /// Raw file content embedded directly into the compiled binary.
    pub bytes: &'static [u8],
    /// Canonical lowercase Core plugin identifier (`app-base`, `app-log`, `pdf`).
    pub plugin_id: &'static str,
    /// Normalized forward-slash relative path inside the plugin package root.
    pub relative_path: &'static str,
}

include!(concat!(env!("OUT_DIR"), "/embedded_core_plugins.rs"));

/// Returns all compile-time embedded Core plugin runtime files.
#[must_use]
pub const fn embedded_core_plugin_files() -> &'static [EmbeddedCorePluginFile] {
    EMBEDDED_CORE_PLUGIN_FILES
}

/// Returns the canonical SHA-256 digest covering the embedded Core plugin bundle.
#[must_use]
pub const fn embedded_core_plugins_digest() -> &'static str {
    EMBEDDED_CORE_PLUGINS_DIGEST
}

/// Atomically materializes embedded Core plugins into `<storage_root>/core-plugins/<digest>`.
///
/// Reuses an already-ready directory unless `force_refresh` is true, and prunes stale older
/// bundle versions under `<storage_root>/core-plugins/`.
///
/// # Errors
///
/// Returns [`std::io::Error`] if directory creation, path validation, file writing, or atomic
/// promotion fails.
pub fn materialize_embedded_core_plugins(
    storage_root: &Path,
    force_refresh: bool,
) -> Result<PathBuf, IoError> {
    let bundle_root = storage_root.join(CORE_PLUGINS_SUBDIR);
    let target_dir = bundle_root.join(EMBEDDED_CORE_PLUGINS_DIGEST);

    if !force_refresh && is_bundle_ready(&target_dir) {
        prune_stale_bundle_directories(&bundle_root, EMBEDDED_CORE_PLUGINS_DIGEST);
        return Ok(target_dir);
    }

    fs::create_dir_all(&bundle_root)?;
    let staging_dir = build_staging_directory_path(&bundle_root);
    fs::create_dir_all(&staging_dir)?;

    if let Err(error) = write_staged_bundle(&staging_dir) {
        let _ = fs::remove_dir_all(&staging_dir);
        return Err(error);
    }

    if let Err(error) = promote_staged_bundle(&staging_dir, &target_dir, force_refresh) {
        let _ = fs::remove_dir_all(&staging_dir);
        return Err(error);
    }

    prune_stale_bundle_directories(&bundle_root, EMBEDDED_CORE_PLUGINS_DIGEST);
    Ok(target_dir)
}

/// Constructs a unique sibling staging directory path under `bundle_root`.
fn build_staging_directory_path(bundle_root: &Path) -> PathBuf {
    let digest_prefix = EMBEDDED_CORE_PLUGINS_DIGEST
        .get(..12)
        .unwrap_or(EMBEDDED_CORE_PLUGINS_DIGEST);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |duration| duration.as_nanos());
    bundle_root.join(format!(
        "{STAGING_DIR_PREFIX}{digest_prefix}-{}-{nanos}",
        process::id()
    ))
}

/// Returns true when `target_dir` exists and carries a valid readiness marker matching this build.
fn is_bundle_ready(target_dir: &Path) -> bool {
    if !target_dir.is_dir() {
        return false;
    }
    let marker_path = target_dir.join(BUNDLE_READY_MARKER_FILE);
    match fs::read_to_string(marker_path) {
        Ok(contents) => contents.trim() == EMBEDDED_CORE_PLUGINS_DIGEST,
        Err(_) => false,
    }
}

/// Validates a Core plugin identifier segment before joining it onto a filesystem path.
fn is_safe_plugin_id(plugin_id: &str) -> bool {
    !plugin_id.is_empty()
        && plugin_id
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
}

/// Validates a normalized forward-slash relative asset path against traversal and hidden segments.
fn is_safe_relative_asset_path(relative_path: &str) -> bool {
    if relative_path.is_empty()
        || relative_path.contains('\\')
        || relative_path.contains(':')
        || relative_path
            .bytes()
            .any(|byte| byte < 0x20 || byte == 0x7F)
    {
        return false;
    }
    relative_path.split('/').all(|segment| {
        !segment.is_empty() && segment != "." && segment != ".." && !segment.starts_with('.')
    })
}

/// Promotes `staging_dir` to `target_dir`, removing an existing target when refreshing or repairing.
fn promote_staged_bundle(
    staging_dir: &Path,
    target_dir: &Path,
    force_refresh: bool,
) -> Result<(), IoError> {
    if force_refresh || target_dir.exists() {
        remove_path_if_exists(target_dir)?;
    }
    match fs::rename(staging_dir, target_dir) {
        Ok(()) => Ok(()),
        Err(rename_error) => {
            if !force_refresh && is_bundle_ready(target_dir) {
                let _ = fs::remove_dir_all(staging_dir);
                return Ok(());
            }
            Err(rename_error)
        }
    }
}

/// Removes stale version directories and abandoned staging directories under `bundle_root`.
fn prune_stale_bundle_directories(bundle_root: &Path, active_dir_name: &str) {
    let Ok(entries) = fs::read_dir(bundle_root) else {
        return;
    };
    for entry_result in entries {
        let Ok(entry) = entry_result else {
            continue;
        };
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_symlink() {
            continue;
        }
        let name = entry.file_name();
        if name.to_str() == Some(active_dir_name) {
            continue;
        }
        let path = entry.path();
        if file_type.is_dir() {
            let _ = fs::remove_dir_all(&path);
        } else {
            let _ = fs::remove_file(&path);
        }
    }
}

/// Removes an existing file, symlink, or directory without following symlinks into external paths.
fn remove_path_if_exists(path: &Path) -> Result<(), IoError> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
    };
    if metadata.file_type().is_symlink() || metadata.is_file() {
        fs::remove_file(path)
    } else {
        fs::remove_dir_all(path)
    }
}

/// Writes one embedded asset file beneath `staging_root/<plugin_id>/<relative_path>`.
fn write_embedded_file(staging_root: &Path, entry: &EmbeddedCorePluginFile) -> Result<(), IoError> {
    if !is_safe_plugin_id(entry.plugin_id) || !is_safe_relative_asset_path(entry.relative_path) {
        return Err(IoError::new(
            ErrorKind::InvalidInput,
            "Invalid embedded Core plugin path.",
        ));
    }
    let destination = staging_root.join(entry.plugin_id).join(entry.relative_path);
    if let Some(parent) = destination.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::write(&destination, entry.bytes)
}

/// Populates `staging_dir` with all embedded Core plugin files and the completion marker.
fn write_staged_bundle(staging_dir: &Path) -> Result<(), IoError> {
    for entry in EMBEDDED_CORE_PLUGIN_FILES {
        write_embedded_file(staging_dir, entry)?;
    }
    let marker = format!("{EMBEDDED_CORE_PLUGINS_DIGEST}\n");
    fs::write(staging_dir.join(BUNDLE_READY_MARKER_FILE), marker)
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    use stratomicon_core::RuntimeMode;

    use crate::core_whitelist::build_core_plugin_whitelist;
    use crate::ipc::AppState;

    use super::*;

    fn unique_temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock after epoch")
            .as_nanos();
        std::env::temp_dir().join(format!(
            "stratomicon-core-bundle-{label}-{}-{nanos}",
            std::process::id()
        ))
    }

    #[test]
    fn embedded_bundle_includes_all_whitelisted_core_plugins_and_valid_digest() {
        let digest = embedded_core_plugins_digest();
        assert_eq!(
            digest.len(),
            64,
            "bundle digest must be 64-char SHA-256 hex"
        );
        assert!(
            digest.bytes().all(|byte| byte.is_ascii_hexdigit()),
            "bundle digest must contain valid hex digits"
        );

        let files = embedded_core_plugin_files();
        assert!(
            !files.is_empty(),
            "embedded bundle must contain Core plugin assets"
        );

        let plugin_ids: BTreeSet<&str> = files.iter().map(|entry| entry.plugin_id).collect();
        assert_eq!(
            plugin_ids,
            BTreeSet::from(["app-base", "app-log", "pdf"]),
            "embedded bundle must cover every allowlisted Core plugin"
        );
    }

    #[test]
    fn materialize_embedded_core_plugins_verifies_against_whitelist_reuses_cache_and_prunes_stale()
    {
        let storage_root = unique_temp_dir("materialize");
        let stale_dir = storage_root.join("core-plugins").join("0000stale0000");
        fs::create_dir_all(&stale_dir).expect("create stale bundle dir");
        fs::write(stale_dir.join("obsolete.txt"), b"stale").expect("write stale file");

        let materialized = materialize_embedded_core_plugins(&storage_root, false)
            .expect("initial materialization must succeed");
        assert!(
            materialized.is_dir(),
            "materialized bundle directory must exist"
        );
        assert!(
            !stale_dir.exists(),
            "stale older bundle directory must be pruned"
        );

        let whitelist = build_core_plugin_whitelist().expect("compiled whitelist must build");
        let state = AppState::new(RuntimeMode::LocalVault);
        let report = state
            .configure_core_plugins_dir_verified(&materialized, &whitelist, &[])
            .expect("verified Core plugin load from materialized bundle must succeed");
        assert_eq!(
            report.loaded_ids.len(),
            3,
            "all three Core plugins must load"
        );
        assert!(
            report.rejected.is_empty(),
            "zero Core plugins may be rejected from clean materialized bundle"
        );

        let excluded_state = AppState::new(RuntimeMode::LocalVault);
        let excluded_report = excluded_state
            .configure_core_plugins_dir_verified(&materialized, &whitelist, &["app-*"])
            .expect("excluded app-* load must succeed from materialized bundle");
        assert_eq!(
            excluded_report.loaded_ids,
            vec!["pdf".to_owned()],
            "app-* exclusion must still work with materialized bundle"
        );

        let cached = materialize_embedded_core_plugins(&storage_root, false)
            .expect("warm cache reuse must succeed");
        assert_eq!(cached, materialized);

        // Tamper one materialized plugin asset, verify whitelist rejects it, then force refresh.
        let tampered_asset = materialized.join("app-log").join("ui").join("app-log.js");
        fs::write(&tampered_asset, b"export const tampered = true;")
            .expect("tamper materialized asset");
        let tampered_state = AppState::new(RuntimeMode::LocalVault);
        let tampered_report = tampered_state
            .configure_core_plugins_dir_verified(&materialized, &whitelist, &[])
            .expect("verified load returns report with rejected tampered plugin");
        assert!(
            !tampered_report.rejected.is_empty(),
            "tampered materialized Core plugin must be rejected by SHA-256 whitelist"
        );

        let refreshed = materialize_embedded_core_plugins(&storage_root, true)
            .expect("force refresh must restore clean Core plugin bundle");
        let recovered_state = AppState::new(RuntimeMode::LocalVault);
        let recovered_report = recovered_state
            .configure_core_plugins_dir_verified(&refreshed, &whitelist, &[])
            .expect("verified load must succeed after force refresh");
        assert_eq!(recovered_report.loaded_ids.len(), 3);
        assert!(recovered_report.rejected.is_empty());

        let _ = fs::remove_dir_all(&storage_root);
    }

    #[test]
    fn embedded_path_validators_reject_traversal_hidden_and_control_segments() {
        assert!(is_safe_plugin_id("app-base"));
        assert!(is_safe_plugin_id("pdf"));
        assert!(!is_safe_plugin_id(""));
        assert!(!is_safe_plugin_id("../escape"));
        assert!(!is_safe_plugin_id("AppBase"));

        assert!(is_safe_relative_asset_path("plugin.nom"));
        assert!(is_safe_relative_asset_path("ui/app-base.js"));
        for unsafe_path in [
            "",
            "/leading.js",
            "trailing/",
            "../secret.txt",
            "ui/../secret.txt",
            ".hidden",
            "ui/.hidden",
            "ui\\windows.js",
            "C:drive.js",
            "ui/bad\0.js",
        ] {
            assert!(
                !is_safe_relative_asset_path(unsafe_path),
                "expected rejection for `{unsafe_path}`"
            );
        }
    }
}
