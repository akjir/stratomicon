// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Compile-time embedded Core plugin assets and atomic runtime materialization.
//!
//! Ensures packaged mobile (Android) and standalone desktop builds can always materialize and
//! SHA-256-verify the first-party Core plugins (`app-docs`, `app-gallery`, `app-graph`, `app-infobox`, `app-log`, `app-media`, `app-pdf`, `app-screenshot`, `app-sync`, `app-table`) inside platform
//! app-local storage without depending on workspace paths or Android virtual `AssetManager` URIs.

use std::fs::{self, File, FileType, Metadata};
use std::io::{self, Error as IoError, ErrorKind, Read};
#[cfg(windows)]
use std::os::windows::fs::{FileTypeExt, MetadataExt};
use std::path::{Path, PathBuf};
use std::process;
use std::sync::atomic::{AtomicU64, Ordering};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use flate2::read::DeflateDecoder;
use stratomicon_library::{has_unsafe_relative_path_pattern, is_valid_plugin_id};

use crate::core_plugins::whitelist::CORE_PLUGIN_WHITELIST_ENTRIES;

/// Prefix for temporary sibling backup directories created during atomic bundle refreshes.
const BACKUP_DIR_PREFIX: &str = ".backup-";

/// Hidden marker file written after staging completes to confirm an intact bundle directory.
const BUNDLE_READY_MARKER_FILE: &str = ".bundle-ready";

/// Subdirectory inside app-local data storage hosting content-addressed Core plugin bundles.
const CORE_PLUGINS_SUBDIR: &str = "core-plugins";

/// Maximum accepted byte length for the `.bundle-ready` readiness marker file.
const MAX_BUNDLE_MARKER_BYTES: usize = 128;

/// Maximum atomic promotion attempts when racing concurrent bundle materializers.
const MAX_PROMOTE_ATTEMPTS: usize = 32;

/// Canonical manifest file required inside every materialized Core plugin package directory.
const PLUGIN_MANIFEST_FILE_NAME: &str = "plugin.nom";

/// Prefix for temporary sibling staging directories prior to atomic promotion.
const STAGING_DIR_PREFIX: &str = ".staging-";

/// Grace period protecting active sibling `.staging-*` and `.backup-*` directories from concurrent pruning.
const TEMP_BUNDLE_PRUNE_GRACE_PERIOD: Duration = Duration::from_mins(5);

/// Windows `FILE_ATTRIBUTE_REPARSE_POINT` bit identifying symbolic links and NTFS junctions.
#[cfg(windows)]
const WINDOWS_FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;

/// Base exponential backoff delay in milliseconds between Windows atomic rename retries.
#[cfg(any(test, windows))]
const WINDOWS_RENAME_BASE_BACKOFF_MS: u64 = 10;

/// Maximum atomic rename attempts on Windows to survive brief Defender or indexer sharing locks.
#[cfg(any(test, windows))]
const WINDOWS_RENAME_MAX_ATTEMPTS: usize = 5;

/// Monotonic sequence counter preventing sibling temporary directory collisions across rapid writes.
static TEMP_DIR_SEQUENCE: AtomicU64 = AtomicU64::new(0);

/// Single runtime asset belonging to a compile-time embedded Core plugin package.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct EmbeddedCorePluginFile {
    /// Exact uncompressed byte length stored in `EMBEDDED_CORE_PLUGINS_DEFLATE`.
    pub byte_len: usize,
    /// Canonical lowercase Core plugin identifier (`app-docs`, `app-gallery`, `app-graph`, `app-infobox`, `app-log`, `app-media`, `app-pdf`, `app-screenshot`, `app-sync`, `app-table`).
    pub plugin_id: &'static str,
    /// Normalized forward-slash relative path inside the plugin package root.
    pub relative_path: &'static str,
}

include!(concat!(env!("OUT_DIR"), "/embedded_core_plugins.rs"));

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
    let target_directory = bundle_root.join(EMBEDDED_CORE_PLUGINS_DIGEST);

    if !force_refresh && is_bundle_ready(&target_directory) {
        prune_stale_bundle_directories(&bundle_root, EMBEDDED_CORE_PLUGINS_DIGEST);
        return Ok(target_directory);
    }

    fs::create_dir_all(&bundle_root)?;
    let staging_directory = build_sibling_temp_directory_path(&bundle_root, STAGING_DIR_PREFIX);
    fs::create_dir_all(&staging_directory)?;

    if let Err(error) = write_staged_bundle(&staging_directory) {
        let _ = fs::remove_dir_all(&staging_directory);
        if !force_refresh && is_bundle_ready(&target_directory) {
            return Ok(target_directory);
        }
        return Err(error);
    }

    if let Err(error) = promote_staged_bundle(&staging_directory, &target_directory, force_refresh)
    {
        let _ = fs::remove_dir_all(&staging_directory);
        if !force_refresh && is_bundle_ready(&target_directory) {
            return Ok(target_directory);
        }
        return Err(error);
    }

    prune_stale_bundle_directories(&bundle_root, EMBEDDED_CORE_PLUGINS_DIGEST);
    Ok(target_directory)
}

/// Returns true when every allowlisted Core plugin directory and its regular non-symlink
/// `plugin.nom` manifest exist beneath `directory`.
#[must_use]
pub(crate) fn bundle_contains_all_core_plugin_manifests(directory: &Path) -> bool {
    for &(plugin_id, _) in CORE_PLUGIN_WHITELIST_ENTRIES {
        let plugin_directory = directory.join(plugin_id);
        let Ok(directory_metadata) = fs::symlink_metadata(&plugin_directory) else {
            return false;
        };
        if is_symlink_or_reparse_point(&directory_metadata) || !directory_metadata.is_dir() {
            return false;
        }
        let manifest_path = plugin_directory.join(PLUGIN_MANIFEST_FILE_NAME);
        let Ok(manifest_metadata) = fs::symlink_metadata(&manifest_path) else {
            return false;
        };
        if is_symlink_or_reparse_point(&manifest_metadata) || !manifest_metadata.is_file() {
            return false;
        }
    }
    true
}

/// Returns all compile-time embedded Core plugin runtime files.
#[cfg(test)]
#[must_use]
pub(crate) const fn embedded_core_plugin_files() -> &'static [EmbeddedCorePluginFile] {
    EMBEDDED_CORE_PLUGIN_FILES
}

/// Returns the canonical SHA-256 digest covering the embedded Core plugin bundle.
#[cfg(test)]
#[must_use]
pub(crate) const fn embedded_core_plugins_digest() -> &'static str {
    EMBEDDED_CORE_PLUGINS_DIGEST
}

/// Constructs a unique sibling temporary directory path under `bundle_root`.
fn build_sibling_temp_directory_path(bundle_root: &Path, prefix: &str) -> PathBuf {
    let digest_prefix = EMBEDDED_CORE_PLUGINS_DIGEST
        .get(..12)
        .unwrap_or(EMBEDDED_CORE_PLUGINS_DIGEST);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |duration| duration.as_nanos());
    let sequence = TEMP_DIR_SEQUENCE.fetch_add(1, Ordering::Relaxed);
    bundle_root.join(format!(
        "{prefix}{digest_prefix}-{}-{nanos}-{sequence}",
        process::id()
    ))
}

/// Stream-decompresses `compressed_stream` into `staging_root`, validating exact entry bounds.
fn extract_deflate_bundle_entries(
    staging_root: &Path,
    compressed_stream: &[u8],
    entries: &[EmbeddedCorePluginFile],
    expected_total_bytes: usize,
) -> Result<(), IoError> {
    let mut declared_total: usize = 0;
    for entry in entries {
        declared_total = declared_total.checked_add(entry.byte_len).ok_or_else(|| {
            IoError::new(
                ErrorKind::InvalidData,
                "Embedded Core plugin bundle size overflow.",
            )
        })?;
    }
    if declared_total != expected_total_bytes {
        return Err(IoError::new(
            ErrorKind::InvalidData,
            "Embedded Core plugin bundle length mismatch.",
        ));
    }

    let mut decoder = DeflateDecoder::new(compressed_stream);
    for entry in entries {
        write_embedded_file(staging_root, entry, &mut decoder)?;
    }

    let mut trailing = [0_u8; 1];
    if decoder.read(&mut trailing)? != 0 {
        return Err(IoError::new(
            ErrorKind::InvalidData,
            "Unexpected trailing bytes in embedded Core plugin deflate payload.",
        ));
    }
    Ok(())
}

/// Returns true when `target_directory` exists, carries a valid bounded readiness marker, and
/// contains all allowlisted Core plugin directories and regular non-symlink `plugin.nom` manifests.
fn is_bundle_ready(target_directory: &Path) -> bool {
    let Ok(directory_metadata) = fs::symlink_metadata(target_directory) else {
        return false;
    };
    if is_symlink_or_reparse_point(&directory_metadata) || !directory_metadata.is_dir() {
        return false;
    }
    let marker_path = target_directory.join(BUNDLE_READY_MARKER_FILE);
    let Ok(marker_metadata) = fs::symlink_metadata(&marker_path) else {
        return false;
    };
    let max_bytes = u64::try_from(MAX_BUNDLE_MARKER_BYTES).unwrap_or(128);
    if is_symlink_or_reparse_point(&marker_metadata)
        || !marker_metadata.is_file()
        || marker_metadata.len() > max_bytes
    {
        return false;
    }
    let Ok(file) = File::open(&marker_path) else {
        return false;
    };
    let Ok(opened_metadata) = file.metadata() else {
        return false;
    };
    if !opened_metadata.is_file() || opened_metadata.len() > max_bytes {
        return false;
    }
    let mut bytes = Vec::with_capacity(MAX_BUNDLE_MARKER_BYTES);
    if file
        .take(max_bytes.saturating_add(1))
        .read_to_end(&mut bytes)
        .is_err()
    {
        return false;
    }
    if bytes.len() > MAX_BUNDLE_MARKER_BYTES {
        return false;
    }
    match String::from_utf8(bytes) {
        Ok(contents) => {
            contents.trim() == EMBEDDED_CORE_PLUGINS_DIGEST
                && bundle_contains_all_core_plugin_manifests(target_directory)
        }
        Err(_) => false,
    }
}

/// Returns true when a promotion rename failed because a concurrent peer or existing entry
/// occupied `target_directory`.
fn is_promote_target_collision_error(error: &IoError, target_directory: &Path) -> bool {
    matches!(
        error.kind(),
        ErrorKind::AlreadyExists | ErrorKind::DirectoryNotEmpty | ErrorKind::NotADirectory
    ) || (error.kind() == ErrorKind::PermissionDenied
        && fs::symlink_metadata(target_directory).is_ok())
}

/// Returns true when `name` is a sibling `.staging-*` or `.backup-*` temp entry newer than
/// [`TEMP_BUNDLE_PRUNE_GRACE_PERIOD`] (or whose mtime cannot be verified safely).
fn is_recent_temp_bundle_entry(name: &str, path: &Path, now: SystemTime) -> bool {
    if !name.starts_with(STAGING_DIR_PREFIX) && !name.starts_with(BACKUP_DIR_PREFIX) {
        return false;
    }
    let Ok(metadata) = fs::symlink_metadata(path) else {
        return true;
    };
    let Ok(modified) = metadata.modified() else {
        return true;
    };
    match now.duration_since(modified) {
        Ok(age) => age < TEMP_BUNDLE_PRUNE_GRACE_PERIOD,
        Err(_) => true,
    }
}

/// Returns true when a Windows atomic rename failure reflects a transient sharing/access lock.
#[cfg(any(test, windows))]
fn is_retryable_windows_rename_error(error: &IoError) -> bool {
    error.kind() == ErrorKind::PermissionDenied || matches!(error.raw_os_error(), Some(5 | 32))
}

/// Validates a Core plugin identifier segment before joining it onto a filesystem path.
fn is_safe_plugin_id(plugin_id: &str) -> bool {
    is_valid_plugin_id(plugin_id)
}

/// Validates a normalized forward-slash relative asset path against traversal and hidden segments.
fn is_safe_relative_asset_path(relative_path: &str) -> bool {
    !has_unsafe_relative_path_pattern(relative_path)
}

/// Returns true when `metadata` represents a symbolic link or Windows reparse point.
fn is_symlink_or_reparse_point(metadata: &Metadata) -> bool {
    #[cfg(windows)]
    {
        metadata.file_type().is_symlink()
            || (metadata.file_attributes() & WINDOWS_FILE_ATTRIBUTE_REPARSE_POINT) != 0
    }
    #[cfg(not(windows))]
    {
        metadata.file_type().is_symlink()
    }
}

/// Returns true on Windows when `file_type` is a directory symlink or NTFS junction.
#[cfg(windows)]
fn is_windows_symlink_dir(file_type: FileType) -> bool {
    file_type.is_symlink_dir()
}

/// Always false on non-Windows targets where symlinks are removed via `fs::remove_file`.
#[cfg(not(windows))]
const fn is_windows_symlink_dir(_file_type: FileType) -> bool {
    false
}

/// Atomically promotes `staging_directory` to `target_directory`, restoring backup on non-collision failure.
fn promote_staged_bundle(
    staging_directory: &Path,
    target_directory: &Path,
    force_refresh: bool,
) -> Result<(), IoError> {
    if !force_refresh {
        if is_bundle_ready(target_directory) {
            let _ = fs::remove_dir_all(staging_directory);
            return Ok(());
        }
        match rename_bundle_directory(staging_directory, target_directory) {
            Ok(()) => return Ok(()),
            Err(rename_error) => {
                if is_bundle_ready(target_directory) {
                    let _ = fs::remove_dir_all(staging_directory);
                    return Ok(());
                }
                if !is_promote_target_collision_error(&rename_error, target_directory) {
                    return Err(rename_error);
                }
            }
        }
    }

    let parent_directory = target_directory
        .parent()
        .ok_or_else(|| IoError::new(ErrorKind::InvalidInput, "Missing bundle parent directory."))?;

    for attempt in 0..MAX_PROMOTE_ATTEMPTS {
        if !force_refresh && is_bundle_ready(target_directory) {
            let _ = fs::remove_dir_all(staging_directory);
            return Ok(());
        }

        let backup_directory = if fs::symlink_metadata(target_directory).is_ok() {
            let candidate = build_sibling_temp_directory_path(parent_directory, BACKUP_DIR_PREFIX);
            match rename_bundle_directory(target_directory, &candidate) {
                Ok(()) => Some(candidate),
                Err(error) if error.kind() == ErrorKind::NotFound => None,
                Err(error) => return Err(error),
            }
        } else {
            None
        };

        let Err(rename_error) = rename_bundle_directory(staging_directory, target_directory) else {
            if let Some(backup) = backup_directory {
                let _ = remove_path_if_exists(&backup);
            }
            return Ok(());
        };
        if !force_refresh && is_bundle_ready(target_directory) {
            if let Some(backup) = backup_directory {
                let _ = remove_path_if_exists(&backup);
            }
            let _ = fs::remove_dir_all(staging_directory);
            return Ok(());
        }
        if is_promote_target_collision_error(&rename_error, target_directory) {
            if let Some(backup) = backup_directory {
                let _ = remove_path_if_exists(&backup);
            }
            if attempt + 1 < MAX_PROMOTE_ATTEMPTS {
                thread::yield_now();
                continue;
            }
            return Err(rename_error);
        }
        if let Some(backup) = backup_directory {
            if rename_bundle_directory(&backup, target_directory).is_err()
                && fs::symlink_metadata(target_directory).is_ok()
            {
                let _ = remove_path_if_exists(&backup);
            }
        }
        return Err(rename_error);
    }

    Err(IoError::new(
        ErrorKind::AlreadyExists,
        "Exceeded concurrent Core plugin bundle promotion attempts.",
    ))
}

/// Removes stale version directories and abandoned staging directories under `bundle_root`.
fn prune_stale_bundle_directories(bundle_root: &Path, active_directory_name: &str) {
    let Ok(entries) = fs::read_dir(bundle_root) else {
        return;
    };
    let now = SystemTime::now();
    for entry_result in entries {
        let Ok(entry) = entry_result else {
            continue;
        };
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_symlink() || is_windows_symlink_dir(file_type) {
            continue;
        }
        let name = entry.file_name();
        if name.to_str() == Some(active_directory_name) {
            continue;
        }
        let path = entry.path();
        if name
            .to_str()
            .is_some_and(|entry_name| is_recent_temp_bundle_entry(entry_name, &path, now))
        {
            continue;
        }
        if file_type.is_dir() {
            let _ = fs::remove_dir_all(&path);
        } else {
            let _ = fs::remove_file(&path);
        }
    }
}

/// Removes an existing file, symlink (including Windows directory symlinks/junctions), or
/// directory without following symlinks into external paths.
fn remove_path_if_exists(path: &Path) -> Result<(), IoError> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(entry_metadata) => entry_metadata,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
    };
    let file_type = metadata.file_type();
    if is_windows_symlink_dir(file_type) {
        fs::remove_dir(path)
    } else if file_type.is_symlink() || metadata.is_file() {
        fs::remove_file(path)
    } else {
        fs::remove_dir_all(path)
    }
}

/// Atomically renames a bundle directory, retrying brief Windows sharing locks.
fn rename_bundle_directory(source: &Path, target: &Path) -> Result<(), IoError> {
    #[cfg(windows)]
    {
        rename_with_retry_impl(
            WINDOWS_RENAME_MAX_ATTEMPTS,
            || fs::rename(source, target),
            thread::sleep,
        )
    }
    #[cfg(not(windows))]
    {
        fs::rename(source, target)
    }
}

/// Executes `rename_fn` with bounded exponential backoff on retryable Windows sharing locks.
#[cfg(any(test, windows))]
fn rename_with_retry_impl<F, S>(
    max_attempts: usize,
    mut rename_fn: F,
    mut sleep_fn: S,
) -> Result<(), IoError>
where
    F: FnMut() -> Result<(), IoError>,
    S: FnMut(Duration),
{
    let total_attempts = max_attempts.max(1);
    let mut attempt = 0_usize;
    loop {
        match rename_fn() {
            Ok(()) => return Ok(()),
            Err(error) => {
                attempt += 1;
                if attempt >= total_attempts || !is_retryable_windows_rename_error(&error) {
                    return Err(error);
                }
                let shift = u32::try_from(attempt.saturating_sub(1)).unwrap_or(4).min(4);
                let delay_ms = WINDOWS_RENAME_BASE_BACKOFF_MS.saturating_mul(1_u64 << shift);
                sleep_fn(Duration::from_millis(delay_ms));
            }
        }
    }
}

/// Writes one embedded asset file beneath `staging_root/<plugin_id>/<relative_path>`.
fn write_embedded_file<R: Read>(
    staging_root: &Path,
    entry: &EmbeddedCorePluginFile,
    reader: &mut R,
) -> Result<(), IoError> {
    if !is_safe_plugin_id(entry.plugin_id) || !is_safe_relative_asset_path(entry.relative_path) {
        return Err(IoError::new(
            ErrorKind::InvalidInput,
            "Invalid embedded Core plugin path.",
        ));
    }
    let expected_bytes = u64::try_from(entry.byte_len).map_err(|_| {
        IoError::new(
            ErrorKind::InvalidData,
            "Embedded Core plugin file exceeds length bound.",
        )
    })?;
    let destination = staging_root.join(entry.plugin_id).join(entry.relative_path);
    if let Some(parent) = destination.parent() {
        fs::create_dir_all(parent)?;
    }
    let mut destination_file = File::create(&destination)?;
    let copied = io::copy(
        &mut reader.by_ref().take(expected_bytes),
        &mut destination_file,
    )?;
    if copied != expected_bytes {
        return Err(IoError::new(
            ErrorKind::UnexpectedEof,
            "Truncated embedded Core plugin deflate stream.",
        ));
    }
    Ok(())
}

/// Populates `staging_directory` with all embedded Core plugin files and the completion marker.
fn write_staged_bundle(staging_directory: &Path) -> Result<(), IoError> {
    extract_deflate_bundle_entries(
        staging_directory,
        EMBEDDED_CORE_PLUGINS_DEFLATE,
        EMBEDDED_CORE_PLUGIN_FILES,
        EMBEDDED_CORE_PLUGINS_UNCOMPRESSED_BYTES,
    )?;
    let marker = format!("{EMBEDDED_CORE_PLUGINS_DIGEST}\n");
    fs::write(staging_directory.join(BUNDLE_READY_MARKER_FILE), marker)
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;
    use std::fs;
    use std::io::Write as _;
    use std::time::{SystemTime, UNIX_EPOCH};

    use flate2::write::DeflateEncoder;
    use flate2::Compression;
    use stratomicon_core::RuntimeMode;

    use crate::core_plugins::build_core_plugin_whitelist;
    use crate::core_plugins::whitelist::CORE_PLUGIN_IDS;
    use crate::ipc::AppState;

    use super::*;

    fn unique_temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock after epoch")
            .as_nanos();
        let sequence = TEMP_DIR_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        std::env::temp_dir().join(format!(
            "stratomicon-core-bundle-{label}-{}-{nanos}-{sequence}",
            std::process::id()
        ))
    }

    #[test]
    fn sibling_temp_paths_are_unique_and_windows_rename_retry_uses_bounded_backoff() {
        let root = Path::new("bundle-root");
        let first = build_sibling_temp_directory_path(root, STAGING_DIR_PREFIX);
        let second = build_sibling_temp_directory_path(root, STAGING_DIR_PREFIX);
        assert_ne!(
            first, second,
            "consecutive sibling staging paths must never collide"
        );

        let mut attempts = 0_usize;
        let mut sleeps = Vec::new();
        rename_with_retry_impl(
            WINDOWS_RENAME_MAX_ATTEMPTS,
            || {
                attempts += 1;
                if attempts < 3 {
                    Err(IoError::new(ErrorKind::PermissionDenied, "sharing lock"))
                } else {
                    Ok(())
                }
            },
            |delay| sleeps.push(delay),
        )
        .expect("transient sharing lock must recover within retry budget");
        assert_eq!(attempts, 3);
        assert_eq!(
            sleeps,
            vec![
                Duration::from_millis(WINDOWS_RENAME_BASE_BACKOFF_MS),
                Duration::from_millis(WINDOWS_RENAME_BASE_BACKOFF_MS * 2),
            ]
        );

        let mut non_retryable_attempts = 0_usize;
        let mut non_retryable_sleeps = Vec::new();
        let non_retryable_err = rename_with_retry_impl(
            WINDOWS_RENAME_MAX_ATTEMPTS,
            || {
                non_retryable_attempts += 1;
                Err(IoError::new(ErrorKind::NotFound, "missing"))
            },
            |delay| non_retryable_sleeps.push(delay),
        )
        .expect_err("NotFound must not retry");
        assert_eq!(non_retryable_err.kind(), ErrorKind::NotFound);
        assert_eq!(non_retryable_attempts, 1);
        assert_eq!(non_retryable_sleeps, Vec::<Duration>::new());

        let mut exhausted_attempts = 0_usize;
        let mut exhausted_sleeps = Vec::new();
        let exhausted_err = rename_with_retry_impl(
            3,
            || {
                exhausted_attempts += 1;
                Err(IoError::new(ErrorKind::PermissionDenied, "persistent lock"))
            },
            |delay| exhausted_sleeps.push(delay),
        )
        .expect_err("persistent sharing lock must fail after max attempts");
        assert_eq!(exhausted_err.kind(), ErrorKind::PermissionDenied);
        assert_eq!(exhausted_attempts, 3);
        assert_eq!(exhausted_sleeps.len(), 2);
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
        let summed_bytes: usize = files.iter().map(|entry| entry.byte_len).sum();
        assert_eq!(
            summed_bytes, EMBEDDED_CORE_PLUGINS_UNCOMPRESSED_BYTES,
            "entry lengths must sum to total uncompressed bundle length"
        );
        assert!(
            EMBEDDED_CORE_PLUGINS_DEFLATE.len() < EMBEDDED_CORE_PLUGINS_UNCOMPRESSED_BYTES,
            "compressed Core plugin bundle ({} bytes) must be smaller than uncompressed ({} bytes)",
            EMBEDDED_CORE_PLUGINS_DEFLATE.len(),
            EMBEDDED_CORE_PLUGINS_UNCOMPRESSED_BYTES
        );

        let plugin_ids: BTreeSet<&str> = files.iter().map(|entry| entry.plugin_id).collect();
        let expected_ids: BTreeSet<&str> = CORE_PLUGIN_IDS.iter().copied().collect();
        assert_eq!(
            plugin_ids, expected_ids,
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
            .core()
            .configure_core_plugins_dir_verified(&materialized, &whitelist, &[])
            .expect("verified Core plugin load from materialized bundle must succeed");
        assert_eq!(
            report.loaded_ids.len(),
            CORE_PLUGIN_IDS.len(),
            "all allowlisted Core plugins must load"
        );
        assert!(
            report.rejected.is_empty(),
            "zero Core plugins may be rejected from clean materialized bundle"
        );

        let excluded_state = AppState::new(RuntimeMode::LocalVault);
        let excluded_report = excluded_state
            .core()
            .configure_core_plugins_dir_verified(&materialized, &whitelist, &["app-*"])
            .expect("excluded app-* load must succeed from materialized bundle");
        let mut expected_non_app: Vec<String> = CORE_PLUGIN_IDS
            .iter()
            .filter(|id| !id.starts_with("app-"))
            .map(|id| (*id).to_owned())
            .collect();
        expected_non_app.sort_unstable();
        assert_eq!(
            excluded_report.loaded_ids, expected_non_app,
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
            .core()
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
            .core()
            .configure_core_plugins_dir_verified(&refreshed, &whitelist, &[])
            .expect("verified load must succeed after force refresh");
        assert_eq!(recovered_report.loaded_ids.len(), CORE_PLUGIN_IDS.len());
        assert_eq!(recovered_report.rejected, Vec::new());

        let _ = fs::remove_dir_all(&storage_root);
    }

    #[test]
    fn promote_staged_bundle_restores_existing_target_when_rename_fails_and_bounds_marker_reads() {
        let storage_root = unique_temp_dir("promote-rollback");
        let target_directory = storage_root.join("active-bundle");
        fs::create_dir_all(&target_directory).expect("create target dir");
        fs::write(target_directory.join("sentinel.txt"), "keep-me").expect("write sentinel");

        let missing_staging = storage_root.join("missing-staging");
        assert!(
            promote_staged_bundle(&missing_staging, &target_directory, true).is_err(),
            "missing staging directory must fail promotion"
        );
        assert_eq!(
            fs::read_to_string(target_directory.join("sentinel.txt"))
                .expect("existing target must be restored on promotion failure"),
            "keep-me"
        );

        let oversized_marker = "x".repeat(MAX_BUNDLE_MARKER_BYTES + 16);
        fs::write(
            target_directory.join(BUNDLE_READY_MARKER_FILE),
            oversized_marker,
        )
        .expect("write oversized marker");
        assert!(
            !is_bundle_ready(&target_directory),
            "oversized readiness marker must be rejected"
        );

        let _ = fs::remove_dir_all(&storage_root);
    }

    #[test]
    fn materialize_preserves_fresh_sibling_staging_and_ready_target_directory() {
        let storage_root = unique_temp_dir("preserve-sibling");
        let materialized = materialize_embedded_core_plugins(&storage_root, false)
            .expect("initial materialization");
        let bundle_root = storage_root.join(CORE_PLUGINS_SUBDIR);

        // Fresh sibling .staging-* directory belonging to an active concurrent peer must survive pruning.
        let active_peer_staging = bundle_root.join(".staging-active-peer");
        fs::create_dir_all(active_peer_staging.join("app-docs"))
            .expect("create active peer staging dir");
        let _ = materialize_embedded_core_plugins(&storage_root, false)
            .expect("warm materialization must succeed");
        assert!(
            active_peer_staging.is_dir(),
            "fresh sibling staging directory must not be deleted by concurrent prune"
        );
        let past_grace =
            SystemTime::now() + TEMP_BUNDLE_PRUNE_GRACE_PERIOD + Duration::from_secs(1);
        assert!(
            !is_recent_temp_bundle_entry(".staging-active-peer", &active_peer_staging, past_grace),
            "abandoned sibling staging directory past grace period must be eligible for pruning"
        );

        // Non-forced promote_staged_bundle must preserve an already-ready target untouched.
        let sentinel = materialized.join("sentinel-preserved.txt");
        fs::write(&sentinel, b"active-reader").expect("write sentinel");
        let competing_staging = bundle_root.join(".staging-competing");
        fs::create_dir_all(&competing_staging).expect("create competing staging");
        write_staged_bundle(&competing_staging).expect("populate competing staging");
        promote_staged_bundle(&competing_staging, &materialized, false)
            .expect("non-forced promote over ready target must succeed");
        assert!(
            sentinel.is_file(),
            "already-ready target directory must not be renamed away under non-forced promotion"
        );
        assert!(
            !competing_staging.exists(),
            "redundant competing staging directory must be cleaned up"
        );

        let _ = fs::remove_dir_all(&storage_root);
    }

    #[test]
    fn concurrent_force_refresh_promote_must_succeed_without_leaving_backups() {
        use std::sync::{Arc, Barrier};
        use std::thread;

        let storage_root = Arc::new(unique_temp_dir("concurrent-force-refresh"));
        let target = materialize_embedded_core_plugins(&storage_root, false)
            .expect("initial materialization");
        let bundle_root = storage_root.join(CORE_PLUGINS_SUBDIR);

        for iteration in 0..5_usize {
            fs::write(
                target.join("app-log").join("ui").join("app-log.js"),
                b"tampered",
            )
            .expect("tamper asset");

            let barrier = Arc::new(Barrier::new(8));
            let mut handles = Vec::with_capacity(8);
            for _ in 0..8 {
                let staging = build_sibling_temp_directory_path(&bundle_root, STAGING_DIR_PREFIX);
                fs::create_dir_all(&staging).expect("create staging dir");
                write_staged_bundle(&staging).expect("write staged bundle");
                let target_path = target.clone();
                let start_barrier = Arc::clone(&barrier);
                handles.push(thread::spawn(move || {
                    start_barrier.wait();
                    promote_staged_bundle(&staging, &target_path, true)
                }));
            }
            for handle in handles {
                let outcome = handle.join().expect("worker must not panic");
                assert!(
                    outcome.is_ok(),
                    "concurrent force_refresh promotion iteration {iteration} failed: {outcome:?}"
                );
            }

            let leaked_backups: Vec<_> = fs::read_dir(&bundle_root)
                .expect("read bundle root")
                .filter_map(Result::ok)
                .filter(|entry| {
                    entry
                        .file_name()
                        .to_str()
                        .is_some_and(|name| name.starts_with(BACKUP_DIR_PREFIX))
                })
                .collect();
            assert!(
                leaked_backups.is_empty(),
                "iteration {iteration} leaked .backup-* directories: {leaked_backups:?}"
            );
            assert!(
                is_bundle_ready(&target),
                "iteration {iteration} target bundle must remain ready"
            );
        }

        let whitelist = build_core_plugin_whitelist().expect("compiled whitelist must build");
        let state = AppState::new(RuntimeMode::LocalVault);
        let report = state
            .core()
            .configure_core_plugins_dir_verified(&target, &whitelist, &[])
            .expect("verified Core plugin load after concurrent force refresh");
        assert_eq!(report.loaded_ids.len(), CORE_PLUGIN_IDS.len());
        assert_eq!(report.rejected, Vec::new());

        let _ = fs::remove_dir_all(storage_root.as_ref());
    }

    #[test]
    fn non_forced_promote_replaces_corrupt_target_and_handles_concurrent_cold_start_cleanly() {
        use std::sync::{Arc, Barrier};
        use std::thread;

        let storage_root = Arc::new(unique_temp_dir("non-forced-corrupt-and-cold"));
        let bundle_root = storage_root.join(CORE_PLUGINS_SUBDIR);
        let target = bundle_root.join(EMBEDDED_CORE_PLUGINS_DIGEST);
        fs::create_dir_all(&bundle_root).expect("create bundle root");

        // Regular file blocking target_directory must be replaced cleanly under !force_refresh.
        fs::write(&target, b"corrupt-file").expect("seed corrupt file target");
        let repair_staging = build_sibling_temp_directory_path(&bundle_root, STAGING_DIR_PREFIX);
        fs::create_dir_all(&repair_staging).expect("create repair staging");
        write_staged_bundle(&repair_staging).expect("write repair staged bundle");
        promote_staged_bundle(&repair_staging, &target, false)
            .expect("non-forced promote must replace corrupt file target");
        assert!(is_bundle_ready(&target));

        // Concurrent cold-start non-forced promotion must succeed with zero leaked .backup-* dirs.
        for iteration in 0..5_usize {
            let _ = fs::remove_dir_all(&target);
            let barrier = Arc::new(Barrier::new(8));
            let mut handles = Vec::with_capacity(8);
            for _ in 0..8 {
                let staging = build_sibling_temp_directory_path(&bundle_root, STAGING_DIR_PREFIX);
                fs::create_dir_all(&staging).expect("create cold staging");
                write_staged_bundle(&staging).expect("write cold staged bundle");
                let target_path = target.clone();
                let start_barrier = Arc::clone(&barrier);
                handles.push(thread::spawn(move || {
                    start_barrier.wait();
                    promote_staged_bundle(&staging, &target_path, false)
                }));
            }
            for handle in handles {
                let outcome = handle.join().expect("worker must not panic");
                assert!(
                    outcome.is_ok(),
                    "concurrent non-forced promotion iteration {iteration} failed: {outcome:?}"
                );
            }
            let leaked_backups: Vec<_> = fs::read_dir(&bundle_root)
                .expect("read bundle root")
                .filter_map(Result::ok)
                .filter(|entry| {
                    entry
                        .file_name()
                        .to_str()
                        .is_some_and(|name| name.starts_with(BACKUP_DIR_PREFIX))
                })
                .collect();
            assert!(
                leaked_backups.is_empty(),
                "cold-start iteration {iteration} leaked .backup-* directories: {leaked_backups:?}"
            );
        }

        let _ = fs::remove_dir_all(storage_root.as_ref());
    }

    #[test]
    fn concurrent_materialize_embedded_core_plugins_succeeds_across_threads() {
        use std::sync::{Arc, Barrier};
        use std::thread;

        for iteration in 0..5_usize {
            let storage_root = Arc::new(unique_temp_dir(&format!("concurrent-{iteration}")));
            let barrier = Arc::new(Barrier::new(8));
            let mut handles = Vec::with_capacity(8);
            for _ in 0..8 {
                let root = Arc::clone(&storage_root);
                let start_barrier = Arc::clone(&barrier);
                handles.push(thread::spawn(move || {
                    start_barrier.wait();
                    materialize_embedded_core_plugins(&root, false)
                }));
            }
            for handle in handles {
                let result = handle.join().expect("worker thread must not panic");
                assert!(
                    result.is_ok(),
                    "concurrent materialization iteration {iteration} failed: {result:?}"
                );
            }
            let _ = fs::remove_dir_all(storage_root.as_ref());
        }
    }

    #[test]
    fn extract_deflate_bundle_entries_rejects_corrupt_truncated_trailing_and_mismatched_streams() {
        let mut encoder = DeflateEncoder::new(Vec::new(), Compression::best());
        encoder.write_all(b"alpha-data").expect("encode first");
        encoder.write_all(b"beta-payload").expect("encode second");
        let valid_stream = encoder.finish().expect("finish valid deflate");

        let entries = [
            EmbeddedCorePluginFile {
                byte_len: 10,
                plugin_id: "app-base",
                relative_path: "a.txt",
            },
            EmbeddedCorePluginFile {
                byte_len: 12,
                plugin_id: "app-log",
                relative_path: "nested/b.txt",
            },
        ];

        let ok_dir = unique_temp_dir("deflate-ok");
        extract_deflate_bundle_entries(&ok_dir, &valid_stream, &entries, 22)
            .expect("valid solid deflate bundle must extract cleanly");
        assert_eq!(
            fs::read(ok_dir.join("app-base/a.txt")).expect("read a.txt"),
            b"alpha-data"
        );
        assert_eq!(
            fs::read(ok_dir.join("app-log/nested/b.txt")).expect("read b.txt"),
            b"beta-payload"
        );

        let mismatch_dir = unique_temp_dir("deflate-mismatch");
        let mismatch_err =
            extract_deflate_bundle_entries(&mismatch_dir, &valid_stream, &entries, 21)
                .expect_err("declared total mismatch must fail");
        assert_eq!(mismatch_err.kind(), ErrorKind::InvalidData);

        let trailing_dir = unique_temp_dir("deflate-trailing");
        let trailing_entries = [EmbeddedCorePluginFile {
            byte_len: 10,
            plugin_id: "app-base",
            relative_path: "a.txt",
        }];
        let trailing_err =
            extract_deflate_bundle_entries(&trailing_dir, &valid_stream, &trailing_entries, 10)
                .expect_err("extra uncompressed trailing bytes must fail");
        assert_eq!(trailing_err.kind(), ErrorKind::InvalidData);

        let truncated_dir = unique_temp_dir("deflate-truncated");
        let truncated_entries = [EmbeddedCorePluginFile {
            byte_len: 30,
            plugin_id: "app-base",
            relative_path: "a.txt",
        }];
        let truncated_err =
            extract_deflate_bundle_entries(&truncated_dir, &valid_stream, &truncated_entries, 30)
                .expect_err("short deflate stream must fail with UnexpectedEof");
        assert_eq!(truncated_err.kind(), ErrorKind::UnexpectedEof);

        let corrupt_dir = unique_temp_dir("deflate-corrupt");
        let corrupt_err =
            extract_deflate_bundle_entries(&corrupt_dir, b"not-deflate-stream", &entries, 22)
                .expect_err("corrupt deflate payload must fail");
        assert_ne!(corrupt_err.to_string(), "");

        let _ = fs::remove_dir_all(&ok_dir);
        let _ = fs::remove_dir_all(&mismatch_dir);
        let _ = fs::remove_dir_all(&trailing_dir);
        let _ = fs::remove_dir_all(&truncated_dir);
        let _ = fs::remove_dir_all(&corrupt_dir);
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
