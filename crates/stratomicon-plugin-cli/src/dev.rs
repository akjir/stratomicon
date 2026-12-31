// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Live runtime plugin mirroring into `<vault>/.stratomicon/plugins/<plugin_id>` (`strat-plugin dev`).

use std::cmp::Reverse;
use std::collections::BTreeSet;
use std::fs::{self, OpenOptions};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::process;
use std::sync::atomic::{AtomicU64, Ordering};
use std::thread;
use std::time::{Duration, UNIX_EPOCH};

use serde::Serialize;
use stratomicon_plugin::{
    compute_directory_package_sha256, compute_plugin_package_sha256_with_options,
    parse_plugin_manifest, PackOptions, MAX_ARCHIVE_FILE_BYTES, MAX_MANIFEST_BYTES,
    PLUGIN_MANIFEST_FILE_NAME,
};

use crate::check::{check_plugin_directory, read_bounded_utf8, CheckDiagnostic};
use crate::cli::DevArgs;
use crate::js_css_lint::{self, is_symlink_or_reparse};

/// Monotonic sequence counter diversifying sibling temporary filenames during atomic mirror writes.
static TEMP_DEV_SYNC_SEQUENCE: AtomicU64 = AtomicU64::new(1);

/// Summary produced after one atomic runtime mirror sync pass.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DevSyncReport {
    /// Number of runtime files written or updated in `target_dir`.
    pub copied_files: usize,
    /// Canonical `stratomicon-plugin-sha256-v1` digest verified on both source and target.
    pub package_sha256: String,
    /// Validated `plugin.nom` plugin identifier.
    pub plugin_id: String,
    /// Validated `plugin.nom` `SemVer` 2.0.0 version string.
    pub plugin_version: String,
    /// Number of stale files deleted from `target_dir`.
    pub removed_files: usize,
    /// Target directory `<vault>/.stratomicon/plugins/<plugin_id>`.
    pub target_dir: String,
    /// Total number of canonical runtime files mirrored.
    pub total_files: usize,
    /// Number of unchanged files skipped without rewriting.
    pub unchanged_files: usize,
}

/// RAII cleanup guard removing a sibling temp file unless disarmed after atomic rename.
struct TempSyncGuard {
    path: Option<PathBuf>,
}

impl TempSyncGuard {
    /// Creates an armed guard for `path`.
    const fn new(path: PathBuf) -> Self {
        Self { path: Some(path) }
    }

    /// Disarms the guard once rename succeeds.
    fn disarm(&mut self) {
        self.path = None;
    }
}

impl Drop for TempSyncGuard {
    fn drop(&mut self) {
        if let Some(path) = self.path.take() {
            let _ = fs::remove_file(path);
        }
    }
}

/// Runs `strat-plugin dev` in either `--once` mode or continuous polling watch mode.
///
/// # Errors
///
/// Returns a concise Sentence-case error string when validation or mirroring fails.
pub fn run_dev_watch<F>(args: &DevArgs, mut on_sync: F) -> Result<DevSyncReport, String>
where
    F: FnMut(&DevSyncReport),
{
    let initial = sync_plugin_to_vault_once_with_check(&args.dir, &args.vault, args.check)?;
    if args.once {
        return Ok(initial);
    }

    on_sync(&initial);
    let mut last_fingerprint = capture_runtime_fingerprint(&args.dir).unwrap_or_default();
    let sleep_duration = Duration::from_millis(args.poll_ms);

    loop {
        thread::sleep(sleep_duration);
        let current_fingerprint = capture_runtime_fingerprint(&args.dir).unwrap_or_default();
        if current_fingerprint == last_fingerprint {
            continue;
        }
        last_fingerprint = current_fingerprint;
        if let Ok(report) = sync_plugin_to_vault_once_with_check(&args.dir, &args.vault, args.check)
        {
            on_sync(&report);
        }
    }
}

/// Mirrors strictly canonical runtime files from `source_dir` into
/// `<vault_dir>/.stratomicon/plugins/<plugin_id>` atomically after passing full `check`
/// validation, pruning stale files and verifying canonical SHA-256 parity.
///
/// # Errors
///
/// Returns a concise Sentence-case error string when pre-sync validation, manifest validation,
/// symlink checks, file mirroring, or digest verification fails.
pub fn sync_plugin_to_vault_once(
    source_dir: &Path,
    vault_dir: &Path,
) -> Result<DevSyncReport, String> {
    sync_plugin_to_vault_once_with_check(source_dir, vault_dir, true)
}

/// Mirrors strictly canonical runtime files from `source_dir` into
/// `<vault_dir>/.stratomicon/plugins/<plugin_id>` atomically while pruning stale files and
/// verifying canonical SHA-256 parity.
///
/// When `run_check` is `true`, executes [`check_plugin_directory`] with canonical runtime
/// filtering before modifying `<vault_dir>/.stratomicon/plugins/<plugin_id>`, aborting cleanly
/// on any validation error so the last valid mirrored plugin remains intact.
///
/// # Errors
///
/// Returns a concise Sentence-case error string when pre-sync validation, manifest validation,
/// symlink checks, file mirroring, or digest verification fails.
pub fn sync_plugin_to_vault_once_with_check(
    source_dir: &Path,
    vault_dir: &Path,
    run_check: bool,
) -> Result<DevSyncReport, String> {
    if run_check {
        let report = check_plugin_directory(
            source_dir,
            PackOptions {
                canonical_runtime_only: true,
            },
        );
        if !report.ok {
            return Err(format_dev_check_failure(&report.errors));
        }
    }

    let manifest_source = read_bounded_utf8(
        &source_dir.join(PLUGIN_MANIFEST_FILE_NAME),
        MAX_MANIFEST_BYTES,
    )
    .map_err(|reason| format!("Cannot read `{PLUGIN_MANIFEST_FILE_NAME}`: {reason}"))?;
    let manifest = parse_plugin_manifest(&manifest_source)
        .map_err(|error| format!("Invalid `{PLUGIN_MANIFEST_FILE_NAME}`: {error}"))?;
    manifest
        .validate()
        .map_err(|error| format!("Invalid `{PLUGIN_MANIFEST_FILE_NAME}`: {error}"))?;

    let (source_sha256, runtime_files) = compute_plugin_package_sha256_with_options(
        source_dir,
        PackOptions {
            canonical_runtime_only: true,
        },
    )
    .map_err(|error| format!("Cannot scan source plugin runtime files: {error}"))?;

    let target_dir = ensure_symlink_free_target_plugin_dir(vault_dir, &manifest.id)?;
    let existing_files = collect_existing_target_files_checked(&target_dir)?;

    let mut copied_files: usize = 0;
    let mut unchanged_files: usize = 0;
    let expected_set: BTreeSet<&str> = runtime_files.iter().map(String::as_str).collect();

    for relative_path in &runtime_files {
        let copied = sync_single_runtime_file(source_dir, &target_dir, relative_path)?;
        if copied {
            copied_files += 1;
        } else {
            unchanged_files += 1;
        }
    }

    let mut removed_files: usize = 0;
    for stale_rel in &existing_files {
        if !expected_set.contains(stale_rel.as_str()) {
            remove_verified_target_file(&target_dir, stale_rel)?;
            removed_files += 1;
        }
    }
    prune_empty_target_subdirs(&target_dir)?;

    let target_sha256 = compute_directory_package_sha256(&target_dir)
        .map_err(|error| format!("Failed to verify mirrored plugin digest: {error}"))?;
    if target_sha256 != source_sha256 {
        return Err(format!(
            "Mirrored plugin digest mismatch (source {source_sha256}, target {target_sha256})."
        ));
    }

    Ok(DevSyncReport {
        copied_files,
        package_sha256: target_sha256,
        plugin_id: manifest.id,
        plugin_version: manifest.version,
        removed_files,
        target_dir: target_dir.to_string_lossy().into_owned(),
        total_files: runtime_files.len(),
        unchanged_files,
    })
}

/// Captures a lightweight `(relative_path, byte_len, mtime_ns)` fingerprint across runtime files.
fn capture_runtime_fingerprint(source_dir: &Path) -> Result<Vec<(String, u64, u128)>, String> {
    let files = stratomicon_plugin::collect_plugin_runtime_files(
        source_dir,
        PackOptions {
            canonical_runtime_only: true,
        },
    )
    .map_err(|error| error.to_string())?;
    let mut snapshot = Vec::with_capacity(files.len());
    for relative_path in files {
        let meta = fs::symlink_metadata(source_dir.join(&relative_path))
            .map_err(|error| error.to_string())?;
        let mtime_ns = meta
            .modified()
            .ok()
            .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
            .map_or(0_u128, |duration| duration.as_nanos());
        snapshot.push((relative_path, meta.len(), mtime_ns));
    }
    Ok(snapshot)
}

/// Walks an existing target plugin directory, rejecting any symlink/reparse point and returning
/// sorted relative paths of existing regular files.
fn collect_existing_target_files_checked(target_dir: &Path) -> Result<Vec<String>, String> {
    let mut collected = Vec::new();
    let mut pending = vec![(String::new(), target_dir.to_path_buf())];

    while let Some((prefix, current_dir)) = pending.pop() {
        let entries =
            fs::read_dir(&current_dir).map_err(|error| format_target_read_dir_error(&error))?;
        for entry_result in entries {
            let entry = entry_result.map_err(|error| format_target_entry_error(&error))?;
            let path = entry.path();
            let meta =
                fs::symlink_metadata(&path).map_err(|error| format_target_stat_error(&error))?;
            if is_symlink_or_reparse(&meta) {
                return Err(
                    "Target vault plugin directory contains a symbolic link; refusing to sync."
                        .to_owned(),
                );
            }
            let file_name = entry.file_name();
            let Some(name_str) = file_name.to_str() else {
                return Err("Target plugin directory contains a non-UTF-8 entry.".to_owned());
            };
            let rel = join_rel(&prefix, name_str);
            if meta.is_dir() {
                pending.push((rel, path));
            } else if meta.is_file() {
                collected.push(rel);
            } else {
                return Err(
                    "Target vault plugin directory contains a non-regular entry.".to_owned(),
                );
            }
        }
    }

    collected.sort_unstable();
    Ok(collected)
}

/// Ensures one directory segment beneath `parent` exists as a real non-symlink directory.
fn ensure_real_subdir(parent: &Path, segment: &str) -> Result<PathBuf, String> {
    let next = parent.join(segment);
    match fs::symlink_metadata(&next) {
        Ok(meta) => {
            if is_symlink_or_reparse(&meta) || !meta.is_dir() {
                return Err(format!(
                    "Path segment `{segment}` inside vault target must be a real non-symlink directory."
                ));
            }
            Ok(next)
        }
        Err(error) if error.kind() == ErrorKind::NotFound => {
            fs::create_dir(&next).map_err(|create_err| {
                format!("Cannot create directory `{segment}`: {create_err}")
            })?;
            let created_meta = fs::symlink_metadata(&next)
                .map_err(|stat_err| format!("Cannot verify directory `{segment}`: {stat_err}"))?;
            if is_symlink_or_reparse(&created_meta) || !created_meta.is_dir() {
                return Err(format!(
                    "Created directory `{segment}` failed non-symlink verification."
                ));
            }
            Ok(next)
        }
        Err(error) => Err(format!("Cannot inspect directory `{segment}`: {error}")),
    }
}

/// Validates `vault_dir` and creates `<vault_dir>/.stratomicon/plugins/<plugin_id>` segment by
/// segment without following symlinks or Windows reparse points.
fn ensure_symlink_free_target_plugin_dir(
    vault_dir: &Path,
    plugin_id: &str,
) -> Result<PathBuf, String> {
    let vault_meta = fs::symlink_metadata(vault_dir)
        .map_err(|error| format!("Cannot access vault directory: {error}"))?;
    if is_symlink_or_reparse(&vault_meta) || !vault_meta.is_dir() {
        return Err("Vault path must be an existing non-symlink directory.".to_owned());
    }
    let dot_stratomicon = ensure_real_subdir(vault_dir, ".stratomicon")?;
    let plugins_dir = ensure_real_subdir(&dot_stratomicon, "plugins")?;
    ensure_real_subdir(&plugins_dir, plugin_id)
}

/// Formats a concise Sentence-case summary when `dev` pre-sync validation fails.
fn format_dev_check_failure(errors: &[CheckDiagnostic]) -> String {
    let count = errors.len();
    let Some(first) = errors.first() else {
        return "Plugin check failed before mirroring; vault target left unchanged.".to_owned();
    };
    let location = match (&first.path, first.line) {
        (Some(path), Some(line)) => format!("{path}:{line} "),
        (Some(path), None) => format!("{path} "),
        (None, Some(line)) => format!("line {line} "),
        (None, None) => String::new(),
    };
    format!(
        "Plugin check failed with {count} error(s); vault target left unchanged. First error: {location}[{}] {}",
        first.code, first.message
    )
}

/// Formats a target cleanup directory scan error outside traversal loops.
fn format_target_cleanup_error(error: &std::io::Error) -> String {
    format!("Cannot scan target directory during cleanup: {error}")
}

/// Formats a directory-entry inspection error outside traversal loops.
fn format_target_entry_error(error: &std::io::Error) -> String {
    format!("Cannot inspect target entry: {error}")
}

/// Formats a target directory read error outside traversal loops.
fn format_target_read_dir_error(error: &std::io::Error) -> String {
    format!("Cannot read target plugin directory: {error}")
}

/// Formats a target metadata stat error outside traversal loops.
fn format_target_stat_error(error: &std::io::Error) -> String {
    format!("Cannot stat target entry: {error}")
}

/// Joins a relative prefix and child segment without loop `format!` allocations.
fn join_rel(prefix: &str, name: &str) -> String {
    if prefix.is_empty() {
        return name.to_owned();
    }
    let mut out = String::with_capacity(prefix.len() + 1 + name.len());
    out.push_str(prefix);
    out.push('/');
    out.push_str(name);
    out
}

/// Removes empty subdirectories beneath `target_dir` bottom-up after stale file pruning.
fn prune_empty_target_subdirs(target_dir: &Path) -> Result<(), String> {
    let mut directories = Vec::new();
    let mut pending = vec![target_dir.to_path_buf()];

    while let Some(dir) = pending.pop() {
        let entries = fs::read_dir(&dir).map_err(|error| format_target_cleanup_error(&error))?;
        for entry_result in entries {
            let entry = entry_result.map_err(|error| error.to_string())?;
            let path = entry.path();
            let meta = fs::symlink_metadata(&path).map_err(|error| error.to_string())?;
            if !is_symlink_or_reparse(&meta) && meta.is_dir() {
                directories.push(path.clone());
                pending.push(path);
            }
        }
    }

    directories.sort_unstable_by_key(|path| Reverse(path.components().count()));
    for dir in directories {
        let is_empty = fs::read_dir(&dir)
            .map_err(|error| error.to_string())?
            .next()
            .is_none();
        if is_empty {
            fs::remove_dir(&dir).map_err(|error| error.to_string())?;
        }
    }
    Ok(())
}

/// Reads at most `MAX_ARCHIVE_FILE_BYTES` from a verified non-symlink regular file.
fn read_bounded_regular_bytes(path: &Path) -> Result<Vec<u8>, String> {
    js_css_lint::read_bounded_regular_bytes(path, MAX_ARCHIVE_FILE_BYTES)
}

/// Removes one stale regular non-symlink file inside `target_dir`.
fn remove_verified_target_file(target_dir: &Path, stale_rel: &str) -> Result<(), String> {
    let target_file = target_dir.join(stale_rel);
    let meta = fs::symlink_metadata(&target_file)
        .map_err(|error| format!("Cannot inspect stale file `{stale_rel}`: {error}"))?;
    if is_symlink_or_reparse(&meta) || !meta.is_file() {
        return Err(format!(
            "Refusing to remove non-regular or symlinked target `{stale_rel}`."
        ));
    }
    fs::remove_file(&target_file)
        .map_err(|error| format!("Cannot remove stale file `{stale_rel}`: {error}"))
}

/// Atomically mirrors one runtime file from `source_dir` into `target_dir`, returning `true` if
/// bytes were written or `false` if the target file was already identical.
fn sync_single_runtime_file(
    source_dir: &Path,
    target_dir: &Path,
    relative_path: &str,
) -> Result<bool, String> {
    let source_bytes = read_bounded_regular_bytes(&source_dir.join(relative_path))
        .map_err(|reason| format!("Cannot read `{relative_path}`: {reason}"))?;

    let mut current_dir = target_dir.to_path_buf();
    let mut parts = relative_path.split('/').peekable();
    let mut file_name = relative_path;
    while let Some(segment) = parts.next() {
        if parts.peek().is_none() {
            file_name = segment;
            break;
        }
        current_dir = ensure_real_subdir(&current_dir, segment)?;
    }

    let destination = current_dir.join(file_name);
    match fs::symlink_metadata(&destination) {
        Ok(meta) => {
            if is_symlink_or_reparse(&meta) || !meta.is_file() {
                return Err(format!(
                    "Destination `{relative_path}` must be a regular non-symlink file."
                ));
            }
            let is_unchanged = meta.len() == u64::try_from(source_bytes.len()).unwrap_or(u64::MAX)
                && read_bounded_regular_bytes(&destination)
                    .is_ok_and(|existing| existing == source_bytes);
            if is_unchanged {
                return Ok(false);
            }
        }
        Err(error) if error.kind() == ErrorKind::NotFound => {}
        Err(error) => {
            return Err(format!("Cannot inspect target `{relative_path}`: {error}"));
        }
    }

    let sequence = TEMP_DEV_SYNC_SEQUENCE.fetch_add(1, Ordering::Relaxed);
    let temp_path = current_dir.join(format!(".{file_name}.dev-tmp-{}-{sequence}", process::id()));
    let mut guard = TempSyncGuard::new(temp_path.clone());
    let mut temp_file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temp_path)
        .map_err(|error| format!("Cannot create temporary file for `{relative_path}`: {error}"))?;
    temp_file
        .write_all(&source_bytes)
        .map_err(|error| format!("Cannot write `{relative_path}`: {error}"))?;
    temp_file
        .flush()
        .map_err(|error| format!("Cannot flush `{relative_path}`: {error}"))?;
    drop(temp_file);

    match fs::rename(&temp_path, &destination) {
        Ok(()) => {}
        #[cfg(windows)]
        Err(error)
            if matches!(
                error.kind(),
                ErrorKind::AlreadyExists | ErrorKind::PermissionDenied
            ) =>
        {
            let _ = fs::remove_file(&destination);
            fs::rename(&temp_path, &destination)
                .map_err(|err| format!("Cannot publish `{relative_path}`: {err}"))?;
        }
        Err(error) => {
            return Err(format!("Cannot publish `{relative_path}`: {error}"));
        }
    }
    guard.disarm();
    Ok(true)
}

#[cfg(all(test, unix))]
mod tests {
    use std::os::unix::fs::symlink;
    use std::process::Command;
    use std::sync::atomic::{AtomicU64, Ordering};

    use super::*;

    static DEV_TEST_SEQ: AtomicU64 = AtomicU64::new(0);

    #[test]
    fn read_bounded_regular_bytes_rejects_symlinks_and_fifos_without_blocking() {
        let seq = DEV_TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let root = std::env::temp_dir().join(format!(
            "stratomicon-cli-dev-safe-open-{}-{seq}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).expect("mkdir temp root");

        let real_file = root.join("asset.bin");
        fs::write(&real_file, b"payload").expect("write real file");
        assert_eq!(
            read_bounded_regular_bytes(&real_file).expect("regular file must read"),
            b"payload"
        );

        let link_file = root.join("link.bin");
        symlink(&real_file, &link_file).expect("create symlink");
        assert!(
            read_bounded_regular_bytes(&link_file).is_err(),
            "read_bounded_regular_bytes must reject symbolic links"
        );

        let fifo_path = root.join("stream.fifo");
        let status = Command::new("mkfifo")
            .arg(&fifo_path)
            .status()
            .expect("mkfifo must succeed on Unix");
        assert!(status.success(), "mkfifo must create test FIFO");
        assert!(
            read_bounded_regular_bytes(&fifo_path).is_err(),
            "read_bounded_regular_bytes must reject FIFOs without blocking"
        );

        let _ = fs::remove_dir_all(&root);
    }
}
