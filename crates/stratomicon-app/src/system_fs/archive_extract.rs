// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Safe staged `.zip`, `.tar.gz`/`.tgz`, and `.tar` archive extraction orchestration
//! for `context.systemFs.extractArchive` (`system_fs:write`).

use std::collections::BTreeSet;
use std::ffi::OsStr;
use std::fs::{self, File};
use std::io::{ErrorKind, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

use crate::error::IpcError;
use crate::fs_open_flags::is_symlink_or_reparse_point;

use super::archive_staging::ExtractionStagingSink;
use super::archive_tar_extract;
use super::archive_zip_extract;
use super::dto::{SystemFsExtractOptionsDto, SystemFsExtractResultDto};
use super::jobs::JobProgress;
use super::shared::{
    build_system_fs_entry, build_unique_collision_path, check_not_cancelled,
    generate_temp_entropy_token, map_io_error, open_verified_directory, open_verified_regular_file,
    path_exists_no_follow, publish_file_no_overwrite, validate_single_segment,
    validate_system_path, ConflictPolicy, MapSystemFsIo, VerifiedDirectory, MAX_ARCHIVE_ENTRIES,
    MAX_ARCHIVE_EXTRACT_BYTES, MAX_EXTRACT_RESULT_ENTRIES,
};
use super::write_ops::remove_entry_no_follow;

/// Maximum atomic sibling temporary directory or backup allocation attempts.
const MAX_TEMP_EXTRACT_ATTEMPTS: usize = 64;

/// Prefix for hidden sibling staging and backup entries during extraction.
const TEMP_EXTRACT_PREFIX: &str = ".stratomicon-extract-";

/// Monotonic counter keeping sibling staging directories and backup paths unique across threads.
static TEMP_EXTRACT_COUNTER: AtomicU64 = AtomicU64::new(1);

/// Supported archive input formats for extraction.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum ExtractFormat {
    /// Uncompressed POSIX USTAR/GNU/PAX `.tar` archive.
    Tar,
    /// Gzipped POSIX USTAR/GNU/PAX `.tar.gz` or `.tgz` archive.
    TarGz,
    /// PKWARE `.zip` archive with Stored or Deflate payloads.
    Zip,
}

/// Mutable counters updated during the publish phase from staging into destination.
struct PublishStats {
    extracted_dirs: usize,
    extracted_files: usize,
    published_top_level: BTreeSet<String>,
    skipped_entries: usize,
    total_bytes: u64,
}

/// RAII cleanup guard ensuring temporary sibling staging directories are removed on error or drop.
struct StagingDirGuard {
    active: bool,
    path: PathBuf,
}

impl StagingDirGuard {
    /// Creates an armed cleanup guard for `path`.
    const fn new(path: PathBuf) -> Self {
        Self { active: true, path }
    }

    /// Disarms automatic cleanup after `path` has been renamed to its final destination.
    fn disarm(&mut self) {
        self.active = false;
    }

    /// Returns the guarded staging directory path.
    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for StagingDirGuard {
    fn drop(&mut self) {
        if self.active && path_exists_no_follow(&self.path) {
            remove_path_best_effort(&self.path);
        }
    }
}

/// Strategy controlling whether extracted entries are placed directly in `targetDir` or a subfolder.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum SubfolderMode {
    /// Always extract into a `<archive-stem>` subfolder under `targetDir`.
    Always,
    /// Extract into `<archive-stem>` only when the archive contains multiple top-level entries.
    Auto,
    /// Always extract directly into `targetDir` (default).
    Never,
}

impl SubfolderMode {
    /// Parses an optional wire subfolder-mode token (`"never"`, `"always"`, `"auto"`).
    fn parse(raw: Option<&str>) -> Result<Self, IpcError> {
        let Some(token) = raw.map(str::trim).filter(|value| !value.is_empty()) else {
            return Ok(Self::Never);
        };
        match token {
            "always" => Ok(Self::Always),
            "auto" => Ok(Self::Auto),
            "never" => Ok(Self::Never),
            _ => Err(IpcError::SystemFsInvalidPath),
        }
    }
}

/// Extracts `archive_path` (`.zip`, `.tar.gz`/`.tgz`, or `.tar`) into `target_dir` atomically
/// through a hidden sibling staging directory without creating symlinks or following symlinked roots.
///
/// # Errors
///
/// Returns [`IpcError`] when validation, format detection, bounds, conflict checks, cancellation,
/// or filesystem I/O fail.
pub(super) fn extract_archive(
    archive_path: &str,
    target_dir: &str,
    options: &SystemFsExtractOptionsDto,
    cancel_flag: &AtomicBool,
) -> Result<SystemFsExtractResultDto, IpcError> {
    extract_archive_with_limits(
        archive_path,
        target_dir,
        options,
        cancel_flag,
        MAX_ARCHIVE_ENTRIES,
        MAX_ARCHIVE_EXTRACT_BYTES,
    )
}

/// Extracts an archive using explicit `max_entries` and `max_bytes` caps (used for deterministic
/// boundary testing without writing multi-hundred-megabyte fixtures).
#[cfg(any(test, not(target_os = "android")))]
fn extract_archive_with_limits(
    archive_path: &str,
    target_dir: &str,
    options: &SystemFsExtractOptionsDto,
    cancel_flag: &AtomicBool,
    max_entries: usize,
    max_bytes: u64,
) -> Result<SystemFsExtractResultDto, IpcError> {
    check_not_cancelled(cancel_flag)?;
    let validated_archive = validate_system_path(archive_path)?;
    let validated_target_dir = validate_system_path(target_dir)?;
    let conflict_policy = ConflictPolicy::parse(options.conflict_policy.as_deref())?;
    let subfolder_mode = SubfolderMode::parse(options.subfolder_mode.as_deref())?;

    let verified_target = open_verified_directory(&validated_target_dir)?;
    let mut archive_file = open_verified_regular_file(&validated_archive)?;
    let archive_length = archive_file.metadata().map_sysfs_io()?.len();
    if archive_length > MAX_ARCHIVE_EXTRACT_BYTES {
        return Err(IpcError::SystemFsOperationFailed);
    }

    let format = resolve_extract_format(
        &validated_archive,
        options.format.as_deref(),
        &mut archive_file,
    )?;

    let subfolder_stem = derive_archive_subfolder_name(&validated_archive);
    let destination_prefix_bytes = validated_target_dir
        .to_string_lossy()
        .len()
        .saturating_add(1)
        .saturating_add(subfolder_stem.len());

    let mut staging_guard = StagingDirGuard::new(create_temp_staging_dir(&validated_target_dir)?);
    let mut sink = ExtractionStagingSink::new(
        staging_guard.path().to_path_buf(),
        destination_prefix_bytes,
        max_entries,
        max_bytes,
        cancel_flag,
    );

    match format {
        ExtractFormat::Zip => {
            archive_zip_extract::extract_zip_to_staging(
                &mut archive_file,
                archive_length,
                &mut sink,
            )?;
        }
        ExtractFormat::TarGz => {
            archive_tar_extract::extract_tar_to_staging(
                &mut archive_file,
                archive_length,
                true,
                &mut sink,
            )?;
        }
        ExtractFormat::Tar => {
            archive_tar_extract::extract_tar_to_staging(
                &mut archive_file,
                archive_length,
                false,
                &mut sink,
            )?;
        }
    }

    // Close the source archive handle before publishing so Windows can overwrite sibling paths cleanly.
    drop(archive_file);
    check_not_cancelled(cancel_flag)?;
    verified_target.verify_path_unchanged()?;

    let summary = sink.into_summary();
    let use_subfolder = match subfolder_mode {
        SubfolderMode::Always => true,
        SubfolderMode::Auto => summary.top_level_names.len() > 1,
        SubfolderMode::Never => false,
    };

    let mut stats = PublishStats {
        extracted_dirs: summary.staged_dirs,
        extracted_files: summary.staged_files,
        published_top_level: BTreeSet::new(),
        skipped_entries: summary.skipped_entries,
        total_bytes: summary.staged_bytes,
    };

    let destination_path = if use_subfolder {
        publish_into_subfolder(
            &mut staging_guard,
            &verified_target,
            &subfolder_stem,
            conflict_policy,
            &summary.top_level_names,
            &mut stats,
            cancel_flag,
        )?
    } else {
        publish_staged_children(
            staging_guard.path(),
            &validated_target_dir,
            conflict_policy,
            &mut stats,
            cancel_flag,
        )?;
        validated_target_dir
    };

    drop(staging_guard);
    Ok(build_extract_result(&destination_path, &stats))
}

/// Allocates a non-colliding sibling temporary path inside `verified_directory`.
fn allocate_sibling_temp_path(
    verified_directory: &VerifiedDirectory,
    role: &str,
) -> Result<PathBuf, IpcError> {
    let process_id = std::process::id();
    for _ in 0..MAX_TEMP_EXTRACT_ATTEMPTS {
        let sequence = TEMP_EXTRACT_COUNTER.fetch_add(1, Ordering::Relaxed);
        let entropy = generate_temp_entropy_token(sequence);
        let file_name =
            format!("{TEMP_EXTRACT_PREFIX}{role}-{process_id}-{entropy:016x}-{sequence}.tmp");
        let candidate = verified_directory.child_io_path(OsStr::new(&file_name));
        if !path_exists_no_follow(&candidate) {
            return Ok(candidate);
        }
    }
    Err(IpcError::SystemFsConflict)
}

/// Builds the bounded [`SystemFsExtractResultDto`] from published top-level entry names.
fn build_extract_result(destination_path: &Path, stats: &PublishStats) -> SystemFsExtractResultDto {
    let truncated = stats.published_top_level.len() > MAX_EXTRACT_RESULT_ENTRIES;
    let mut entries = Vec::with_capacity(
        stats
            .published_top_level
            .len()
            .min(MAX_EXTRACT_RESULT_ENTRIES),
    );
    for name in stats
        .published_top_level
        .iter()
        .take(MAX_EXTRACT_RESULT_ENTRIES)
    {
        let entry_path = destination_path.join(name);
        if let Ok(entry) = build_system_fs_entry(&entry_path, false) {
            entries.push(entry);
        }
    }
    SystemFsExtractResultDto {
        destination_path: destination_path.to_string_lossy().into_owned(),
        entries,
        extracted_dirs: stats.extracted_dirs,
        extracted_files: stats.extracted_files,
        skipped_entries: stats.skipped_entries,
        total_bytes: stats.total_bytes,
        truncated,
    }
}

/// Counts directories, regular files, and total bytes inside a staged subtree skipped on conflict.
fn count_staged_subtree(root: &Path) -> Result<(usize, usize, u64), IpcError> {
    let mut dirs = 0_usize;
    let mut files = 0_usize;
    let mut bytes = 0_u64;
    let mut stack = vec![root.to_path_buf()];

    while let Some(current) = stack.pop() {
        let metadata = fs::symlink_metadata(&current).map_sysfs_io()?;
        if metadata.is_dir() {
            dirs = dirs.saturating_add(1);
            for child in fs::read_dir(&current).map_sysfs_io()? {
                let entry = child.map_sysfs_io()?;
                stack.push(entry.path());
            }
        } else if metadata.is_file() {
            files = files.saturating_add(1);
            bytes = bytes.saturating_add(metadata.len());
        }
    }
    Ok((dirs, files, bytes))
}

/// Atomically creates a new unpredictable hidden sibling staging directory inside `target_dir`.
fn create_temp_staging_dir(target_dir: &Path) -> Result<PathBuf, IpcError> {
    let process_id = std::process::id();
    for _ in 0..MAX_TEMP_EXTRACT_ATTEMPTS {
        let sequence = TEMP_EXTRACT_COUNTER.fetch_add(1, Ordering::Relaxed);
        let entropy = generate_temp_entropy_token(sequence);
        let candidate = target_dir.join(format!(
            "{TEMP_EXTRACT_PREFIX}stage-{process_id}-{entropy:016x}-{sequence}.tmp"
        ));
        match fs::create_dir(&candidate) {
            Ok(()) => return Ok(candidate),
            Err(io_error) if io_error.kind() == ErrorKind::AlreadyExists => {}
            Err(io_error) => return Err(map_io_error(&io_error)),
        }
    }
    Err(IpcError::SystemFsConflict)
}

/// Derives a safe single-segment subfolder name from `archive_path` by stripping known archive extensions.
fn derive_archive_subfolder_name(archive_path: &Path) -> String {
    let file_name = archive_path
        .file_name()
        .map_or_default(|name| name.to_string_lossy());
    let lower = file_name.to_ascii_lowercase();
    let has_four_char_ext = archive_path.extension().is_some_and(|extension| {
        extension.eq_ignore_ascii_case("tgz")
            || extension.eq_ignore_ascii_case("tar")
            || extension.eq_ignore_ascii_case("zip")
    });
    let stripped = if lower.ends_with(".tar.gz") {
        &file_name[..file_name.len() - 7]
    } else if matches!(lower.as_str(), ".tar" | ".tgz" | ".zip") {
        ""
    } else if has_four_char_ext && file_name.len() > 4 {
        &file_name[..file_name.len() - 4]
    } else {
        archive_path
            .file_stem()
            .and_then(|stem| stem.to_str())
            .unwrap_or("")
    };
    let trimmed = stripped.trim();
    if validate_single_segment(trimmed).is_ok() {
        trimmed.to_owned()
    } else {
        "extracted".to_owned()
    }
}

/// Reads and sorts immediate children of a staging directory deterministically.
fn list_sorted_staged_children(directory: &Path) -> Result<Vec<(String, PathBuf)>, IpcError> {
    let mut children = Vec::new();
    for entry_result in fs::read_dir(directory).map_sysfs_io()? {
        let entry = entry_result.map_sysfs_io()?;
        let name = entry.file_name().to_string_lossy().into_owned();
        children.push((name, entry.path()));
    }
    children.sort_unstable_by(|left, right| left.0.cmp(&right.0));
    Ok(children)
}

/// Pre-flight checks the entire staged tree against `destination_root` under `ConflictPolicy::Fail`
/// so any conflict fails cleanly before mutating `destination_root`.
fn preflight_check_fail_conflicts(
    staging_root: &Path,
    destination_root: &Path,
    cancel_flag: &AtomicBool,
) -> Result<(), IpcError> {
    let mut stack = vec![(staging_root.to_path_buf(), destination_root.to_path_buf())];
    while let Some((staged_dir, dest_dir)) = stack.pop() {
        check_not_cancelled(cancel_flag)?;
        let verified_dest = open_verified_directory(&dest_dir)?;
        for (child_name, staged_child) in list_sorted_staged_children(&staged_dir)? {
            check_not_cancelled(cancel_flag)?;
            verified_dest.verify_path_unchanged()?;
            let child_os = OsStr::new(&child_name);
            let dest_child_io = verified_dest.child_io_path(child_os);
            if !path_exists_no_follow(&dest_child_io) {
                continue;
            }
            let staged_meta = fs::symlink_metadata(&staged_child).map_sysfs_io()?;
            let dest_meta = fs::symlink_metadata(&dest_child_io).map_sysfs_io()?;
            if staged_meta.is_dir()
                && !is_symlink_or_reparse_point(&dest_meta)
                && dest_meta.is_dir()
            {
                stack.push((staged_child, verified_dest.child_logical_path(child_os)));
            } else {
                return Err(IpcError::SystemFsConflict);
            }
        }
    }
    Ok(())
}

/// Publishes the staged archive into a `<subfolder_stem>` subfolder under `verified_target`.
fn publish_into_subfolder(
    staging_guard: &mut StagingDirGuard,
    verified_target: &VerifiedDirectory,
    subfolder_stem: &str,
    conflict_policy: ConflictPolicy,
    staged_top_level: &BTreeSet<String>,
    stats: &mut PublishStats,
    cancel_flag: &AtomicBool,
) -> Result<PathBuf, IpcError> {
    verified_target.verify_path_unchanged()?;
    let subfolder_os = OsStr::new(subfolder_stem);
    let direct_subfolder_io = verified_target.child_io_path(subfolder_os);
    let direct_subfolder_logical = verified_target.child_logical_path(subfolder_os);
    if !path_exists_no_follow(&direct_subfolder_io) {
        fs::rename(staging_guard.path(), &direct_subfolder_io).map_sysfs_io()?;
        staging_guard.disarm();
        stats.extracted_dirs = stats.extracted_dirs.saturating_add(1);
        stats
            .published_top_level
            .extend(staged_top_level.iter().cloned());
        return Ok(direct_subfolder_logical);
    }

    match conflict_policy {
        ConflictPolicy::Fail => Err(IpcError::SystemFsConflict),
        ConflictPolicy::Rename => {
            let unique_logical =
                build_unique_collision_path(verified_target.path(), subfolder_stem)?;
            let unique_name = unique_logical
                .file_name()
                .ok_or(IpcError::SystemFsInvalidPath)?;
            let unique_io = verified_target.child_io_path(unique_name);
            verified_target.verify_path_unchanged()?;
            if path_exists_no_follow(&unique_io) {
                return Err(IpcError::SystemFsConflict);
            }
            fs::rename(staging_guard.path(), &unique_io).map_sysfs_io()?;
            staging_guard.disarm();
            stats.extracted_dirs = stats.extracted_dirs.saturating_add(1);
            stats
                .published_top_level
                .extend(staged_top_level.iter().cloned());
            Ok(verified_target.child_logical_path(unique_name))
        }
        ConflictPolicy::Overwrite | ConflictPolicy::Skip => {
            let existing_meta = fs::symlink_metadata(&direct_subfolder_io).map_sysfs_io()?;
            if is_symlink_or_reparse_point(&existing_meta) || !existing_meta.is_dir() {
                return Err(IpcError::SystemFsConflict);
            }
            publish_staged_children(
                staging_guard.path(),
                &direct_subfolder_logical,
                conflict_policy,
                stats,
                cancel_flag,
            )?;
            Ok(direct_subfolder_logical)
        }
    }
}

/// Publishes one staged entry into `verified_dest`, applying `conflict_policy` on collisions.
fn publish_one_staged_entry(
    staged_child: &Path,
    verified_dest: &VerifiedDirectory,
    child_name: &str,
    is_root_level: bool,
    conflict_policy: ConflictPolicy,
    stats: &mut PublishStats,
    merge_stack: &mut Vec<(PathBuf, PathBuf, bool)>,
) -> Result<(), IpcError> {
    let child_os = OsStr::new(child_name);
    let dest_child_io = verified_dest.child_io_path(child_os);
    let dest_child_logical = verified_dest.child_logical_path(child_os);
    let staged_meta = fs::symlink_metadata(staged_child).map_sysfs_io()?;
    if !path_exists_no_follow(&dest_child_io) {
        if staged_meta.is_dir() {
            fs::rename(staged_child, &dest_child_io).map_sysfs_io()?;
        } else {
            publish_file_no_overwrite(staged_child, &dest_child_io)?;
        }
        if is_root_level {
            stats.published_top_level.insert(child_name.to_owned());
        }
        return Ok(());
    }

    let existing_meta = fs::symlink_metadata(&dest_child_io).map_sysfs_io()?;
    let existing_is_real_dir =
        !is_symlink_or_reparse_point(&existing_meta) && existing_meta.is_dir();

    if staged_meta.is_dir() {
        if existing_is_real_dir {
            stats.extracted_dirs = stats.extracted_dirs.saturating_sub(1);
            if is_root_level {
                stats.published_top_level.insert(child_name.to_owned());
            }
            merge_stack.push((staged_child.to_path_buf(), dest_child_logical, false));
            return Ok(());
        }
        return match conflict_policy {
            ConflictPolicy::Fail | ConflictPolicy::Overwrite => Err(IpcError::SystemFsConflict),
            ConflictPolicy::Rename => {
                let unique_logical = build_unique_collision_path(verified_dest.path(), child_name)?;
                let unique_name = unique_logical
                    .file_name()
                    .ok_or(IpcError::SystemFsInvalidPath)?;
                let unique_io = verified_dest.child_io_path(unique_name);
                verified_dest.verify_path_unchanged()?;
                if path_exists_no_follow(&unique_io) {
                    return Err(IpcError::SystemFsConflict);
                }
                fs::rename(staged_child, &unique_io).map_sysfs_io()?;
                if is_root_level {
                    stats
                        .published_top_level
                        .insert(unique_name.to_string_lossy().into_owned());
                }
                Ok(())
            }
            ConflictPolicy::Skip => {
                let (dirs, files, bytes) = count_staged_subtree(staged_child)?;
                stats.extracted_dirs = stats.extracted_dirs.saturating_sub(dirs);
                stats.extracted_files = stats.extracted_files.saturating_sub(files);
                stats.total_bytes = stats.total_bytes.saturating_sub(bytes);
                stats.skipped_entries = stats
                    .skipped_entries
                    .saturating_add(dirs.saturating_add(files));
                Ok(())
            }
        };
    }

    let staged_size = staged_meta.len();
    match conflict_policy {
        ConflictPolicy::Fail => Err(IpcError::SystemFsConflict),
        ConflictPolicy::Skip => {
            stats.extracted_files = stats.extracted_files.saturating_sub(1);
            stats.total_bytes = stats.total_bytes.saturating_sub(staged_size);
            stats.skipped_entries = stats.skipped_entries.saturating_add(1);
            Ok(())
        }
        ConflictPolicy::Rename => {
            let unique_logical = build_unique_collision_path(verified_dest.path(), child_name)?;
            let unique_name = unique_logical
                .file_name()
                .ok_or(IpcError::SystemFsInvalidPath)?;
            let unique_io = verified_dest.child_io_path(unique_name);
            verified_dest.verify_path_unchanged()?;
            publish_file_no_overwrite(staged_child, &unique_io)?;
            if is_root_level {
                stats
                    .published_top_level
                    .insert(unique_name.to_string_lossy().into_owned());
            }
            Ok(())
        }
        ConflictPolicy::Overwrite => {
            if existing_is_real_dir {
                return Err(IpcError::SystemFsConflict);
            }
            swap_staged_over_existing(staged_child, verified_dest, child_os)?;
            if is_root_level {
                stats.published_top_level.insert(child_name.to_owned());
            }
            Ok(())
        }
    }
}

/// Iteratively publishes children from `staging_root` into `destination_root` under `conflict_policy`.
fn publish_staged_children(
    staging_root: &Path,
    destination_root: &Path,
    conflict_policy: ConflictPolicy,
    stats: &mut PublishStats,
    cancel_flag: &AtomicBool,
) -> Result<(), IpcError> {
    if conflict_policy == ConflictPolicy::Fail {
        preflight_check_fail_conflicts(staging_root, destination_root, cancel_flag)?;
    }

    let mut stack = vec![(
        staging_root.to_path_buf(),
        destination_root.to_path_buf(),
        true,
    )];
    while let Some((staged_dir, dest_dir, is_root_level)) = stack.pop() {
        check_not_cancelled(cancel_flag)?;
        let verified_dest = open_verified_directory(&dest_dir)?;
        for (child_name, staged_child) in list_sorted_staged_children(&staged_dir)? {
            check_not_cancelled(cancel_flag)?;
            verified_dest.verify_path_unchanged()?;
            publish_one_staged_entry(
                &staged_child,
                &verified_dest,
                &child_name,
                is_root_level,
                conflict_policy,
                stats,
                &mut stack,
            )?;
        }
    }
    Ok(())
}

/// Removes a temporary staging or backup path without following symlinks or honoring job cancellation.
fn remove_path_best_effort(path: &Path) {
    let never_cancelled = AtomicBool::new(false);
    let mut silent = JobProgress::disabled();
    let _ = remove_entry_no_follow(path, &never_cancelled, &mut silent);
}

/// Resolves archive format from explicit `raw_format`, filename extension, or leading magic bytes.
fn resolve_extract_format(
    archive_path: &Path,
    raw_format: Option<&str>,
    file: &mut File,
) -> Result<ExtractFormat, IpcError> {
    if let Some(format_token) = raw_format.map(str::trim).filter(|token| !token.is_empty()) {
        return match format_token.to_ascii_lowercase().as_str() {
            "tar" => Ok(ExtractFormat::Tar),
            "tar.gz" | "tgz" => Ok(ExtractFormat::TarGz),
            "zip" => Ok(ExtractFormat::Zip),
            _ => Err(IpcError::SystemFsInvalidPath),
        };
    }

    let lower_name = archive_path
        .file_name()
        .map_or_default(|name| name.to_string_lossy().to_ascii_lowercase());
    let extension = archive_path.extension();
    if lower_name.ends_with(".tar.gz")
        || extension.is_some_and(|ext| ext.eq_ignore_ascii_case("tgz"))
    {
        return Ok(ExtractFormat::TarGz);
    }
    if extension.is_some_and(|ext| ext.eq_ignore_ascii_case("tar")) {
        return Ok(ExtractFormat::Tar);
    }
    if extension.is_some_and(|ext| ext.eq_ignore_ascii_case("zip")) {
        return Ok(ExtractFormat::Zip);
    }

    file.seek(SeekFrom::Start(0)).map_sysfs_io()?;
    let mut header = [0_u8; 512];
    let mut read_total = 0_usize;
    while read_total < header.len() {
        let count = file.read(&mut header[read_total..]).map_sysfs_io()?;
        if count == 0 {
            break;
        }
        read_total = read_total.saturating_add(count);
    }
    file.seek(SeekFrom::Start(0)).map_sysfs_io()?;

    if read_total >= 4 && (&header[0..4] == b"PK\x03\x04" || &header[0..4] == b"PK\x05\x06") {
        return Ok(ExtractFormat::Zip);
    }
    if read_total >= 2 && header[0] == 0x1F && header[1] == 0x8B {
        return Ok(ExtractFormat::TarGz);
    }
    if read_total >= 263 && (&header[257..263] == b"ustar\0" || &header[257..263] == b"ustar ") {
        return Ok(ExtractFormat::Tar);
    }
    Err(IpcError::SystemFsUnsupported)
}

/// Atomically swaps `staged_path` onto an existing non-directory child of `verified_parent`,
/// restoring the original entry if a directory raced into place or final rename fails.
fn swap_staged_over_existing(
    staged_path: &Path,
    verified_parent: &VerifiedDirectory,
    child_name: &OsStr,
) -> Result<(), IpcError> {
    verified_parent.verify_path_unchanged()?;
    let destination_io = verified_parent.child_io_path(child_name);
    let backup_path = allocate_sibling_temp_path(verified_parent, "backup")?;
    let backed_up = match fs::rename(&destination_io, &backup_path) {
        Ok(()) => true,
        Err(error) if error.kind() == ErrorKind::NotFound => false,
        Err(error) => return Err(map_io_error(&error)),
    };
    if backed_up {
        let backup_meta = fs::symlink_metadata(&backup_path).map_sysfs_io()?;
        if !is_symlink_or_reparse_point(&backup_meta) && backup_meta.is_dir() {
            let _ = fs::rename(&backup_path, &destination_io);
            return Err(IpcError::SystemFsConflict);
        }
    }
    match fs::rename(staged_path, &destination_io) {
        Ok(()) => {
            if backed_up {
                if let Ok(backup_meta) = fs::symlink_metadata(&backup_path) {
                    if is_symlink_or_reparse_point(&backup_meta) || !backup_meta.is_dir() {
                        remove_path_best_effort(&backup_path);
                    }
                }
            }
            Ok(())
        }
        Err(error) => {
            if backed_up {
                let _ = fs::rename(&backup_path, &destination_io);
            }
            Err(map_io_error(&error))
        }
    }
}

#[cfg(test)]
mod tests {
    use std::io::Write;
    use std::sync::atomic::AtomicU64;
    use std::time::{SystemTime, UNIX_EPOCH};

    use flate2::write::GzEncoder;
    use flate2::{Compression, Crc};

    use super::*;

    static EXTRACT_TEST_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    fn unique_extract_temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock after epoch")
            .as_nanos();
        let sequence = EXTRACT_TEST_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let root = std::env::temp_dir().join(format!(
            "stratomicon-extract-{label}-{}-{nanos}-{sequence}",
            std::process::id()
        ));
        fs::create_dir_all(&root).expect("create temp dir");
        root
    }

    fn build_stored_zip_with_optional_bad_crc(entries: &[(&str, &[u8], Option<u32>)]) -> Vec<u8> {
        let mut archive = Vec::new();
        let mut central = Vec::new();

        for (name, payload, bad_crc) in entries {
            let local_offset = u32::try_from(archive.len()).expect("u32 offset");
            let mut crc = Crc::new();
            crc.update(payload);
            let crc32 = bad_crc.unwrap_or_else(|| crc.sum());
            let length = u32::try_from(payload.len()).expect("u32 len");
            let name_bytes = name.as_bytes();
            let name_len = u16::try_from(name_bytes.len()).expect("u16 len");

            let mut local = [0_u8; 30];
            local[0..4].copy_from_slice(&0x0403_4B50_u32.to_le_bytes());
            local[4..6].copy_from_slice(&20_u16.to_le_bytes());
            local[6..8].copy_from_slice(&0x0800_u16.to_le_bytes());
            local[14..18].copy_from_slice(&crc32.to_le_bytes());
            local[18..22].copy_from_slice(&length.to_le_bytes());
            local[22..26].copy_from_slice(&length.to_le_bytes());
            local[26..28].copy_from_slice(&name_len.to_le_bytes());
            archive.extend_from_slice(&local);
            archive.extend_from_slice(name_bytes);
            archive.extend_from_slice(payload);

            let mut cd = [0_u8; 46];
            cd[0..4].copy_from_slice(&0x0201_4B50_u32.to_le_bytes());
            cd[4..6].copy_from_slice(&0x0314_u16.to_le_bytes());
            cd[6..8].copy_from_slice(&20_u16.to_le_bytes());
            cd[8..10].copy_from_slice(&0x0800_u16.to_le_bytes());
            cd[16..20].copy_from_slice(&crc32.to_le_bytes());
            cd[20..24].copy_from_slice(&length.to_le_bytes());
            cd[24..28].copy_from_slice(&length.to_le_bytes());
            cd[28..30].copy_from_slice(&name_len.to_le_bytes());
            cd[42..46].copy_from_slice(&local_offset.to_le_bytes());
            central.extend_from_slice(&cd);
            central.extend_from_slice(name_bytes);
        }

        let cd_offset = u32::try_from(archive.len()).expect("u32 cd offset");
        let cd_size = u32::try_from(central.len()).expect("u32 cd size");
        let count = u16::try_from(entries.len()).expect("u16 count");
        archive.extend_from_slice(&central);

        let mut eocd = [0_u8; 22];
        eocd[0..4].copy_from_slice(&0x0605_4B50_u32.to_le_bytes());
        eocd[8..10].copy_from_slice(&count.to_le_bytes());
        eocd[10..12].copy_from_slice(&count.to_le_bytes());
        eocd[12..16].copy_from_slice(&cd_size.to_le_bytes());
        eocd[16..20].copy_from_slice(&cd_offset.to_le_bytes());
        archive.extend_from_slice(&eocd);
        archive
    }

    #[test]
    fn derive_archive_subfolder_name_strips_compound_and_simple_extensions() {
        assert_eq!(
            derive_archive_subfolder_name(Path::new("/tmp/project.tar.gz")),
            "project"
        );
        assert_eq!(
            derive_archive_subfolder_name(Path::new("/tmp/ARCHIVE.TAR.GZ")),
            "ARCHIVE"
        );
        assert_eq!(
            derive_archive_subfolder_name(Path::new("/tmp/bundle.tgz")),
            "bundle"
        );
        assert_eq!(
            derive_archive_subfolder_name(Path::new("/tmp/photos.zip")),
            "photos"
        );
        assert_eq!(
            derive_archive_subfolder_name(Path::new("/tmp/.zip")),
            "extracted"
        );
        assert_eq!(
            derive_archive_subfolder_name(Path::new("/tmp/.tar.gz")),
            "extracted"
        );
    }

    #[test]
    fn extract_archive_rolls_back_staged_entries_and_leaves_zero_temp_dirs_on_failure() {
        let root = unique_extract_temp_dir("rollback");
        let out_dir = root.join("out");
        fs::create_dir_all(&out_dir).expect("create out");
        let sentinel = out_dir.join("keep.txt");
        fs::write(&sentinel, "original").expect("write sentinel");

        let bad_zip = root.join("bad.zip");
        fs::write(
            &bad_zip,
            build_stored_zip_with_optional_bad_crc(&[
                ("first.txt", b"ok", None),
                ("second.txt", b"corrupted", Some(0xDEAD_BEEF)),
            ]),
        )
        .expect("write bad zip");

        let cancel = AtomicBool::new(false);
        let result = extract_archive_with_limits(
            bad_zip.to_str().expect("utf8 zip"),
            out_dir.to_str().expect("utf8 out"),
            &SystemFsExtractOptionsDto::default(),
            &cancel,
            100,
            1024 * 1024,
        );
        assert!(matches!(result, Err(IpcError::SystemFsOperationFailed)));
        let remaining_names: Vec<String> = fs::read_dir(&out_dir)
            .expect("read out")
            .map(|entry| {
                entry
                    .expect("entry")
                    .file_name()
                    .to_string_lossy()
                    .into_owned()
            })
            .collect();
        assert_eq!(
            remaining_names,
            vec!["keep.txt"],
            "rollback must remove staging temp directory and leave target directory untouched"
        );

        // Corrupt gzip stream also rolls back cleanly.
        let bad_gz = root.join("corrupt.tar.gz");
        let mut gz = GzEncoder::new(Vec::new(), Compression::default());
        gz.write_all(&[0x42_u8; 600])
            .expect("write bad tar inside gz");
        fs::write(&bad_gz, gz.finish().expect("finish gz")).expect("write bad gz");
        let gz_err = extract_archive_with_limits(
            bad_gz.to_str().expect("utf8 gz"),
            out_dir.to_str().expect("utf8 out"),
            &SystemFsExtractOptionsDto::default(),
            &cancel,
            100,
            1024 * 1024,
        );
        assert!(matches!(gz_err, Err(IpcError::SystemFsOperationFailed)));
        assert_eq!(
            fs::read_dir(&out_dir).expect("read out").count(),
            1,
            "corrupt tar.gz must not leak temp staging directory"
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn resolve_extract_format_detects_extensions_magic_bytes_and_rejects_unknown() {
        let root = unique_extract_temp_dir("magic");

        let zip_magic = root.join("renamed-zip.bin");
        fs::write(
            &zip_magic,
            b"PK\x05\x06\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0",
        )
        .expect("write empty zip magic");
        let mut zip_file = File::open(&zip_magic).expect("open zip magic");
        assert_eq!(
            resolve_extract_format(&zip_magic, None, &mut zip_file).expect("detect zip magic"),
            ExtractFormat::Zip
        );

        let gz_magic = root.join("renamed-gz.bin");
        fs::write(&gz_magic, [0x1F, 0x8B, 0x08, 0x00]).expect("write gz magic");
        let mut gz_file = File::open(&gz_magic).expect("open gz magic");
        assert_eq!(
            resolve_extract_format(&gz_magic, None, &mut gz_file).expect("detect gz magic"),
            ExtractFormat::TarGz
        );

        let mut tar_header = [0_u8; 512];
        tar_header[257..263].copy_from_slice(b"ustar\0");
        let tar_magic = root.join("renamed-tar.bin");
        fs::write(&tar_magic, tar_header).expect("write tar magic");
        let mut tar_file = File::open(&tar_magic).expect("open tar magic");
        assert_eq!(
            resolve_extract_format(&tar_magic, None, &mut tar_file).expect("detect tar magic"),
            ExtractFormat::Tar
        );

        let unknown = root.join("unknown.bin");
        fs::write(&unknown, b"plain text not an archive").expect("write unknown");
        let mut unknown_file = File::open(&unknown).expect("open unknown");
        assert!(matches!(
            resolve_extract_format(&unknown, None, &mut unknown_file),
            Err(IpcError::SystemFsUnsupported)
        ));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn swap_staged_over_existing_restores_raced_directory_and_replaces_regular_files() {
        let root = unique_extract_temp_dir("swap-dir-guard");
        let destination_directory = root.join("dest");
        fs::create_dir_all(&destination_directory).expect("create dest");
        let verified_parent =
            open_verified_directory(&destination_directory).expect("verify dest dir");

        // 1. Existing regular file is atomically replaced and backup removed.
        let staged_file = root.join("staged-file.tmp");
        fs::write(&staged_file, "new-content").expect("write staged file");
        let existing_file = destination_directory.join("note.txt");
        fs::write(&existing_file, "old-content").expect("write existing file");
        swap_staged_over_existing(&staged_file, &verified_parent, OsStr::new("note.txt"))
            .expect("swap over regular file must succeed");
        assert_eq!(
            fs::read_to_string(&existing_file).expect("read replaced file"),
            "new-content"
        );
        assert!(!path_exists_no_follow(&staged_file));

        // 2. If a real directory raced into place at destination, restore it without deleting contents.
        let raced_directory = destination_directory.join("collision");
        fs::create_dir(&raced_directory).expect("create raced directory");
        let precious_file = raced_directory.join("precious.txt");
        fs::write(&precious_file, "must-survive").expect("write precious file");
        let staged_replacement = root.join("staged-collision.tmp");
        fs::write(&staged_replacement, "incoming-file").expect("write staged replacement");

        let outcome = swap_staged_over_existing(
            &staged_replacement,
            &verified_parent,
            OsStr::new("collision"),
        );
        assert!(
            matches!(outcome, Err(IpcError::SystemFsConflict)),
            "swapping a staged file over a raced directory must fail with SystemFsConflict, got {outcome:?}"
        );
        assert!(raced_directory.is_dir(), "raced directory must be restored");
        assert_eq!(
            fs::read_to_string(&precious_file).expect("read restored precious file"),
            "must-survive"
        );
        assert!(
            staged_replacement.is_file(),
            "staged source must remain untouched after conflict"
        );
        let leftover_backups: Vec<String> = fs::read_dir(&destination_directory)
            .expect("list dest")
            .filter_map(|entry| {
                let name = entry.ok()?.file_name().to_string_lossy().into_owned();
                name.starts_with(TEMP_EXTRACT_PREFIX).then_some(name)
            })
            .collect();
        assert_eq!(
            leftover_backups,
            Vec::<String>::new(),
            "failed directory swap must not leave backup temp entries"
        );

        let _ = fs::remove_dir_all(&root);
    }
}
