// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Internal filesystem helpers for TOCTOU-safe bounded regular-file reads and atomic sibling
//! temporary-file writes inside `stratomicon-core`.

use std::fs::{self, File, OpenOptions};
use std::io::{Error as IoError, ErrorKind, Read, Seek, SeekFrom, Write};
use std::path::Path;
use std::process;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::error::CoreError;

/// Monotonic sequence counter preventing temporary filename collisions across rapid writes.
static TEMP_FILE_SEQUENCE: AtomicU64 = AtomicU64::new(0);

/// Reads at most `max_bytes` from a non-symlink regular file with pre-open, post-open, and
/// streaming `Read::take(max_bytes + 1)` enforcement against TOCTOU size growth and special files.
///
/// # Errors
///
/// Returns the caller-provided `too_large_error` when the file exceeds `max_bytes`, or
/// [`CoreError::Io`] when `path` is missing, symlinked, not a regular file, or unreadable.
pub(crate) fn read_regular_file_bounded_bytes<F>(
    path: &Path,
    max_bytes: usize,
    too_large_error: F,
) -> Result<Vec<u8>, CoreError>
where
    F: FnOnce(usize, usize) -> CoreError,
{
    let link_metadata = fs::symlink_metadata(path)?;
    let link_type = link_metadata.file_type();
    if link_type.is_symlink() || !link_type.is_file() {
        return Err(CoreError::Io(IoError::new(
            ErrorKind::InvalidInput,
            "Target path must be a regular non-symlink file.",
        )));
    }
    let pre_open_length = usize::try_from(link_metadata.len()).unwrap_or(usize::MAX);
    if pre_open_length > max_bytes {
        return Err(too_large_error(pre_open_length, max_bytes));
    }

    let file = File::open(path)?;
    let open_metadata = file.metadata()?;
    if !open_metadata.is_file() {
        return Err(CoreError::Io(IoError::new(
            ErrorKind::InvalidInput,
            "Target path must be a regular file.",
        )));
    }
    let open_length = usize::try_from(open_metadata.len()).unwrap_or(usize::MAX);
    if open_length > max_bytes {
        return Err(too_large_error(open_length, max_bytes));
    }

    let max_bytes_u64 = u64::try_from(max_bytes).unwrap_or(u64::MAX);
    let mut bytes = Vec::with_capacity(open_length.min(max_bytes));
    file.take(max_bytes_u64.saturating_add(1))
        .read_to_end(&mut bytes)?;
    if bytes.len() > max_bytes {
        return Err(too_large_error(bytes.len(), max_bytes));
    }
    Ok(bytes)
}

/// Reads a bounded UTF-8 regular non-symlink file enforcing `max_bytes` via
/// [`read_regular_file_bounded_bytes`].
///
/// # Errors
///
/// Returns `too_large_error` when the file exceeds `max_bytes`, or [`CoreError::Io`] on I/O,
/// symlink/special-file rejection, or invalid UTF-8 decoding.
pub(crate) fn read_regular_file_bounded_utf8<F>(
    path: &Path,
    max_bytes: usize,
    too_large_error: F,
) -> Result<String, CoreError>
where
    F: FnOnce(usize, usize) -> CoreError,
{
    let bytes = read_regular_file_bounded_bytes(path, max_bytes, too_large_error)?;
    String::from_utf8(bytes)
        .map_err(|error| CoreError::Io(IoError::new(ErrorKind::InvalidData, error)))
}

/// Reads up to `max_length` bytes starting at `start` from a non-symlink regular file with
/// pre-open and post-open regular-file verification.
///
/// # Errors
///
/// Returns [`CoreError::Io`] when `path` is missing, symlinked, not a regular file, seeking fails,
/// or reading fails.
pub(crate) fn read_regular_file_range(
    path: &Path,
    start: u64,
    max_length: usize,
) -> Result<Vec<u8>, CoreError> {
    let link_metadata = fs::symlink_metadata(path)?;
    let link_type = link_metadata.file_type();
    if link_type.is_symlink() || !link_type.is_file() {
        return Err(CoreError::Io(IoError::new(
            ErrorKind::InvalidInput,
            "Target path must be a regular non-symlink file.",
        )));
    }
    let mut file = File::open(path)?;
    let open_metadata = file.metadata()?;
    if !open_metadata.is_file() {
        return Err(CoreError::Io(IoError::new(
            ErrorKind::InvalidInput,
            "Target path must be a regular file.",
        )));
    }
    file.seek(SeekFrom::Start(start))?;
    let max_length_u64 = u64::try_from(max_length).unwrap_or(u64::MAX);
    let mut bytes = Vec::with_capacity(max_length.min(64 * 1024));
    file.take(max_length_u64).read_to_end(&mut bytes)?;
    Ok(bytes)
}

/// Reads a single `lstat` on a non-symlink regular file and returns `(weak_etag, size_bytes)`
/// without reading or hashing the file body.
///
/// # Errors
///
/// Returns [`CoreError::Io`] when `path` is missing, symlinked, not a regular file, or unreadable.
pub(crate) fn stat_regular_file_etag(path: &Path) -> Result<(String, u64), CoreError> {
    let metadata = fs::symlink_metadata(path)?;
    let file_type = metadata.file_type();
    if file_type.is_symlink() || !file_type.is_file() {
        return Err(CoreError::Io(IoError::new(
            ErrorKind::InvalidInput,
            "Target path must be a regular non-symlink file.",
        )));
    }
    let size_bytes = metadata.len();
    let mtime_ns = metadata
        .modified()
        .ok()
        .and_then(|modified| modified.duration_since(UNIX_EPOCH).ok())
        .map_or(0_u128, |duration| duration.as_nanos());
    Ok((format!("W/\"{mtime_ns:x}-{size_bytes:x}\""), size_bytes))
}

/// Writes raw `bytes` atomically to `target_path` via an exclusively created (`create_new`)
/// sibling temporary file, durable `sync_all`, and atomic rename.
///
/// When `create_parent_dirs` is true, missing parent directories are created before staging.
///
/// # Errors
///
/// Returns `missing_parent_error` when `target_path` has no parent directory, or [`CoreError::Io`]
/// when creating, writing, syncing, or renaming the temporary file fails.
pub(crate) fn write_bytes_atomically(
    target_path: &Path,
    temp_prefix: &str,
    temp_suffix: &str,
    bytes: &[u8],
    create_parent_dirs: bool,
    missing_parent_error: CoreError,
) -> Result<(), CoreError> {
    let Some(parent_directory) = target_path.parent() else {
        return Err(missing_parent_error);
    };
    if create_parent_dirs && !parent_directory.as_os_str().is_empty() {
        fs::create_dir_all(parent_directory)?;
    }

    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0_u128, |duration| duration.as_nanos());
    let sequence = TEMP_FILE_SEQUENCE.fetch_add(1, Ordering::Relaxed);
    let temp_name = format!(
        ".{temp_prefix}.{}.{nanos}.{sequence}{temp_suffix}",
        process::id()
    );
    let temp_path = if parent_directory.as_os_str().is_empty() {
        target_path.with_file_name(temp_name)
    } else {
        parent_directory.join(temp_name)
    };

    let mut temp_file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temp_path)?;
    if let Err(write_error) = temp_file
        .write_all(bytes)
        .and_then(|()| temp_file.sync_all())
    {
        drop(temp_file);
        let _ = fs::remove_file(&temp_path);
        return Err(CoreError::Io(write_error));
    }
    drop(temp_file);

    if let Err(rename_error) = fs::rename(&temp_path, target_path) {
        let _ = fs::remove_file(&temp_path);
        return Err(CoreError::Io(rename_error));
    }
    Ok(())
}

/// Writes UTF-8 `content` atomically to `target_path` via [`write_bytes_atomically`].
///
/// # Errors
///
/// Returns `missing_parent_error` when `target_path` has no parent directory, or [`CoreError::Io`]
/// when writing, syncing, or atomically renaming the temporary file fails.
pub(crate) fn write_utf8_atomically(
    target_path: &Path,
    temp_prefix: &str,
    temp_suffix: &str,
    content: &str,
    create_parent_dirs: bool,
    missing_parent_error: CoreError,
) -> Result<(), CoreError> {
    write_bytes_atomically(
        target_path,
        temp_prefix,
        temp_suffix,
        content.as_bytes(),
        create_parent_dirs,
        missing_parent_error,
    )
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use super::*;

    fn unique_temp_dir(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let sequence = TEMP_FILE_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        std::env::temp_dir().join(format!("stratomicon-fs-util-{tag}-{nanos}-{sequence}"))
    }

    #[test]
    fn write_bytes_atomically_and_bounded_readers_enforce_exact_size_and_utf8_bounds() {
        let directory = unique_temp_dir("bounds");
        let file_path = directory.join("sample.txt");
        write_utf8_atomically(
            &file_path,
            "test-tmp",
            ".tmp",
            "hello",
            true,
            CoreError::InvalidRelativeVaultPath,
        )
        .expect("atomic write must succeed");

        let exact = read_regular_file_bounded_utf8(&file_path, 5, |length, max_length| {
            CoreError::RawTextFileTooLarge { length, max_length }
        })
        .expect("exact max_bytes must succeed");
        assert_eq!(exact, "hello");

        let overflow = read_regular_file_bounded_bytes(&file_path, 4, |length, max_length| {
            CoreError::RawTextFileTooLarge { length, max_length }
        });
        assert!(matches!(
            overflow,
            Err(CoreError::RawTextFileTooLarge {
                length: 5,
                max_length: 4
            })
        ));

        let dir_read = read_regular_file_bounded_bytes(&directory, 64, |length, max_length| {
            CoreError::RawTextFileTooLarge { length, max_length }
        });
        assert!(matches!(
            dir_read,
            Err(CoreError::Io(ref error)) if error.kind() == ErrorKind::InvalidInput
        ));

        #[cfg(unix)]
        {
            let link_path = directory.join("link.txt");
            std::os::unix::fs::symlink(&file_path, &link_path).expect("create symlink");
            let link_read =
                read_regular_file_bounded_bytes(&link_path, 64, |length, max_length| {
                    CoreError::RawTextFileTooLarge { length, max_length }
                });
            assert!(matches!(
                link_read,
                Err(CoreError::Io(ref error)) if error.kind() == ErrorKind::InvalidInput
            ));
        }

        let _ = fs::remove_dir_all(&directory);
    }
}
