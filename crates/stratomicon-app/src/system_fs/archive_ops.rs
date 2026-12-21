// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Bounded archive entry collection and atomic `.zip` / `.tar.gz` orchestration
//! for `context.systemFs.compressEntries` (`system_fs:write`).

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

use crate::error::IpcError;

use super::archive_tar;
use super::archive_zip;
use super::dto::SystemFsEntryDto;
use super::shared::{
    build_system_fs_entry, check_not_cancelled, map_io_error, path_exists_no_follow,
    validate_system_path, CollectedArchiveEntry, CollectedEntryKind, MapSystemFsIo,
    MAX_ARCHIVE_ENTRIES, MAX_ARCHIVE_INPUT_BYTES, MAX_BATCH_PATHS,
};

/// Monotonic counter keeping sibling temporary archive filenames unique across threads.
static TEMP_ARCHIVE_COUNTER: AtomicU64 = AtomicU64::new(1);

/// Supported archive output formats.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum ArchiveFormat {
    /// Gzipped POSIX USTAR `.tar.gz` archive.
    TarGz,
    /// PKWARE `.zip` archive with Deflate compression.
    Zip,
}

/// Compresses `source_paths` into `target_archive_path` (`.zip` or `.tar.gz`) atomically
/// without following symlinks and without overwriting an existing archive.
///
/// # Errors
///
/// Returns [`IpcError`] when inputs are invalid, target exists, bounds exceed limits, cancelled, or I/O fails.
pub(super) fn compress_entries(
    source_paths: &[String],
    target_archive_path: &str,
    raw_format: Option<&str>,
    cancel_flag: &AtomicBool,
) -> Result<SystemFsEntryDto, IpcError> {
    if source_paths.is_empty() || source_paths.len() > MAX_BATCH_PATHS {
        return Err(IpcError::SystemFsInvalidPath);
    }
    let target_path = validate_system_path(target_archive_path)?;
    if path_exists_no_follow(&target_path) {
        return Err(IpcError::SystemFsConflict);
    }
    let parent_directory = target_path.parent().ok_or(IpcError::SystemFsInvalidPath)?;
    if !parent_directory.is_dir() {
        return Err(IpcError::SystemFsNotFound);
    }
    let format = resolve_archive_format(&target_path, raw_format)?;
    let entries = collect_archive_entries(source_paths, cancel_flag)?;

    let temporary_path = allocate_temp_archive_path(parent_directory);
    let write_result = match format {
        ArchiveFormat::Zip => {
            archive_zip::write_zip_archive(&temporary_path, &entries, cancel_flag)
        }
        ArchiveFormat::TarGz => {
            archive_tar::write_tar_gz_archive(&temporary_path, &entries, cancel_flag)
        }
    };

    if let Err(error) = write_result {
        let _ = fs::remove_file(&temporary_path);
        return Err(error);
    }
    if path_exists_no_follow(&target_path) {
        let _ = fs::remove_file(&temporary_path);
        return Err(IpcError::SystemFsConflict);
    }
    if let Err(io_error) = fs::rename(&temporary_path, &target_path) {
        let _ = fs::remove_file(&temporary_path);
        return Err(map_io_error(&io_error));
    }
    build_system_fs_entry(&target_path, false)
}

/// Allocates a unique hidden temporary filename inside `parent_directory` for atomic archive writes.
fn allocate_temp_archive_path(parent_directory: &Path) -> PathBuf {
    let sequence = TEMP_ARCHIVE_COUNTER.fetch_add(1, Ordering::Relaxed);
    let process_id = std::process::id();
    parent_directory.join(format!(".stratomicon-archive-{process_id}-{sequence}.tmp"))
}

/// Collects regular files, directories, and symlink records iteratively without following symlinks.
fn collect_archive_entries(
    source_paths: &[String],
    cancel_flag: &AtomicBool,
) -> Result<Vec<CollectedArchiveEntry>, IpcError> {
    let mut stack: Vec<(PathBuf, String)> = Vec::with_capacity(source_paths.len());
    for raw_source in source_paths.iter().rev() {
        let path = validate_system_path(raw_source)?;
        let base_name = path
            .file_name()
            .and_then(|name| name.to_str())
            .ok_or(IpcError::SystemFsInvalidPath)?
            .to_owned();
        stack.push((path, base_name));
    }

    let mut collected = Vec::new();
    let mut total_bytes = 0_u64;

    while let Some((current_path, archive_name)) = stack.pop() {
        check_not_cancelled(cancel_flag)?;
        if collected.len() >= MAX_ARCHIVE_ENTRIES {
            return Err(IpcError::SystemFsOperationFailed);
        }
        process_archive_node(
            &current_path,
            archive_name,
            &mut stack,
            &mut collected,
            &mut total_bytes,
        )?;
    }
    Ok(collected)
}

/// Inspects one filesystem node without following symlinks and appends it to `collected` or `stack`.
fn process_archive_node(
    current_path: &Path,
    archive_name: String,
    stack: &mut Vec<(PathBuf, String)>,
    collected: &mut Vec<CollectedArchiveEntry>,
    total_bytes: &mut u64,
) -> Result<(), IpcError> {
    let metadata = fs::symlink_metadata(current_path).map_sysfs_io()?;
    let file_type = metadata.file_type();
    if file_type.is_symlink() {
        let target_text = fs::read_link(current_path)
            .map_sysfs_io()?
            .to_string_lossy()
            .into_owned();
        collected.push(CollectedArchiveEntry {
            archive_name,
            kind: CollectedEntryKind::Symlink { target_text },
        });
        return Ok(());
    }
    if file_type.is_file() {
        let size_bytes = metadata.len();
        *total_bytes = total_bytes
            .checked_add(size_bytes)
            .ok_or(IpcError::SystemFsOperationFailed)?;
        if *total_bytes > MAX_ARCHIVE_INPUT_BYTES {
            return Err(IpcError::SystemFsOperationFailed);
        }
        collected.push(CollectedArchiveEntry {
            archive_name,
            kind: CollectedEntryKind::File {
                size_bytes,
                source_path: current_path.to_path_buf(),
            },
        });
        return Ok(());
    }
    if file_type.is_dir() {
        let directory_name = format!("{archive_name}/");
        collected.push(CollectedArchiveEntry {
            archive_name: directory_name,
            kind: CollectedEntryKind::Directory,
        });
        push_directory_archive_children(current_path, &archive_name, stack)?;
    }
    Ok(())
}

/// Pushes sorted immediate children of `directory` onto the iterative archival stack.
fn push_directory_archive_children(
    directory: &Path,
    archive_prefix: &str,
    stack: &mut Vec<(PathBuf, String)>,
) -> Result<(), IpcError> {
    let read_dir = fs::read_dir(directory).map_sysfs_io()?;
    let mut children = Vec::new();
    for item_result in read_dir {
        let item = item_result.map_sysfs_io()?;
        let child_name = item.file_name().to_string_lossy().into_owned();
        children.push((item.path(), format!("{archive_prefix}/{child_name}")));
    }
    children.sort_unstable_by(|left, right| right.1.cmp(&left.1));
    stack.extend(children);
    Ok(())
}

/// Resolves the output archive format from explicit `raw_format` or target filename extension.
fn resolve_archive_format(
    target_path: &Path,
    raw_format: Option<&str>,
) -> Result<ArchiveFormat, IpcError> {
    if let Some(format_token) = raw_format.map(str::trim).filter(|token| !token.is_empty()) {
        return match format_token.to_ascii_lowercase().as_str() {
            "zip" => Ok(ArchiveFormat::Zip),
            "tar.gz" | "tgz" => Ok(ArchiveFormat::TarGz),
            _ => Err(IpcError::SystemFsInvalidPath),
        };
    }
    let lower_name = target_path
        .file_name()
        .map(|name| name.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    let has_tgz_extension = target_path
        .extension()
        .is_some_and(|extension| extension.eq_ignore_ascii_case("tgz"));
    if lower_name.ends_with(".tar.gz") || has_tgz_extension {
        Ok(ArchiveFormat::TarGz)
    } else {
        Ok(ArchiveFormat::Zip)
    }
}
