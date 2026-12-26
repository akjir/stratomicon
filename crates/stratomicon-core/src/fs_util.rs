// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Internal filesystem helpers for TOCTOU-safe bounded regular-file reads and atomic sibling
//! temporary-file writes inside `stratomicon-core`.

use std::fs::{self, File, Metadata, OpenOptions};
use std::io::{Error as IoError, ErrorKind, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::process;
use std::sync::atomic::{AtomicU64, Ordering};
#[cfg(windows)]
use std::thread;
#[cfg(any(test, windows))]
use std::time::Duration;
use std::time::{SystemTime, UNIX_EPOCH};

use stratomicon_library::Sha256;

use crate::error::CoreError;
use crate::revision::Revision;

/// Stack buffer size used for streaming SHA-256 hashing of regular files.
const HASH_READ_BUFFER_BYTES: usize = 8 * 1024;

/// Monotonic sequence counter preventing temporary filename collisions across rapid writes.
static TEMP_FILE_SEQUENCE: AtomicU64 = AtomicU64::new(0);

/// Maximum atomic rename attempts on Windows to survive brief Defender or indexer sharing locks.
#[cfg(any(test, windows))]
const WINDOWS_RENAME_MAX_ATTEMPTS: usize = 5;

/// Base exponential backoff delay in milliseconds between Windows atomic rename retries.
#[cfg(any(test, windows))]
const WINDOWS_RENAME_BASE_BACKOFF_MS: u64 = 10;

/// Compact filesystem change-detection signature `(mtime_ns, size_bytes)` shared across storage layers.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub(crate) struct FileStatSignature {
    /// Last modification time in nanoseconds since the Unix epoch (`0` when unavailable).
    pub(crate) mtime_ns: i64,
    /// File length in bytes on disk (`0` when unavailable).
    pub(crate) size_bytes: i64,
}

impl FileStatSignature {
    /// Extracts a [`FileStatSignature`] from already-read filesystem [`Metadata`].
    #[must_use]
    pub(crate) fn from_metadata(metadata: &Metadata) -> Self {
        let mtime_ns = metadata
            .modified()
            .ok()
            .and_then(|modified| modified.duration_since(UNIX_EPOCH).ok())
            .and_then(|duration| i64::try_from(duration.as_nanos()).ok())
            .unwrap_or(0);
        let size_bytes = i64::try_from(metadata.len()).unwrap_or(i64::MAX);
        Self {
            mtime_ns,
            size_bytes,
        }
    }

    /// Reads a [`FileStatSignature`] from `path` via `symlink_metadata`, defaulting to zero on failure.
    #[must_use]
    pub(crate) fn from_path(path: &Path) -> Self {
        fs::symlink_metadata(path)
            .map_or_else(|_| Self::default(), |meta| Self::from_metadata(&meta))
    }
}

/// Root classification used by [`strip_path_prefix_with_case`] when matching path prefixes.
#[derive(Clone, Copy, Eq, PartialEq)]
enum PathPrefixRoot {
    Posix,
    Relative,
    Unc,
    WindowsDrive,
}

/// Computes the canonical `sha256:<64-lowercase-hex>` [`Revision`] of a regular non-symlink file
/// by streaming its exact on-disk bytes in bounded `8 KiB` chunks while enforcing `max_bytes`.
///
/// Returns `Ok(None)` when `path` does not exist (`ErrorKind::NotFound`).
///
/// # Errors
///
/// Returns `too_large_error` when `path` exceeds `max_bytes`, or [`CoreError::Io`] when `path`
/// is a symlink, directory, special file, or cannot be read.
pub(crate) fn hash_regular_file_bounded_revision<F>(
    path: &Path,
    max_bytes: usize,
    too_large_error: F,
) -> Result<Option<Revision>, CoreError>
where
    F: FnOnce(usize, usize) -> CoreError,
{
    let link_metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(CoreError::Io(error)),
    };
    let link_type = link_metadata.file_type();
    if link_type.is_symlink() || !link_type.is_file() {
        return Err(CoreError::Io(IoError::new(
            ErrorKind::InvalidInput,
            "Revision target must be a regular non-symlink file.",
        )));
    }
    let pre_open_length = usize::try_from(link_metadata.len()).unwrap_or(usize::MAX);
    if pre_open_length > max_bytes {
        return Err(too_large_error(pre_open_length, max_bytes));
    }
    let mut file = match File::open(path) {
        Ok(handle) => handle,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(CoreError::Io(error)),
    };
    let open_metadata = file.metadata()?;
    if !open_metadata.is_file() {
        return Err(CoreError::Io(IoError::new(
            ErrorKind::InvalidInput,
            "Revision target must be a regular file.",
        )));
    }
    let open_length = usize::try_from(open_metadata.len()).unwrap_or(usize::MAX);
    if open_length > max_bytes {
        return Err(too_large_error(open_length, max_bytes));
    }

    let mut hasher = Sha256::new();
    let mut buffer = [0_u8; HASH_READ_BUFFER_BYTES];
    let mut total_read: usize = 0;
    loop {
        let bytes_read = file.read(&mut buffer)?;
        if bytes_read == 0 {
            break;
        }
        total_read = total_read.saturating_add(bytes_read);
        if total_read > max_bytes {
            return Err(too_large_error(total_read, max_bytes));
        }
        if let Some(chunk) = buffer.get(..bytes_read) {
            hasher.update(chunk);
        }
    }
    Ok(Some(Revision::from_sha256_hex(&hasher.finalize_hex())))
}

/// Computes the canonical `sha256:<64-lowercase-hex>` [`Revision`] of a regular non-symlink file
/// by streaming its exact on-disk bytes in bounded `8 KiB` chunks.
///
/// Returns `Ok(None)` when `path` does not exist (`ErrorKind::NotFound`).
///
/// # Errors
///
/// Returns [`CoreError::Io`] when `path` is a symlink, directory, special file, or cannot be read.
pub(crate) fn hash_regular_file_revision(path: &Path) -> Result<Option<Revision>, CoreError> {
    let link_metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(CoreError::Io(error)),
    };
    let link_type = link_metadata.file_type();
    if link_type.is_symlink() || !link_type.is_file() {
        return Err(CoreError::Io(IoError::new(
            ErrorKind::InvalidInput,
            "Revision target must be a regular non-symlink file.",
        )));
    }
    let mut file = match File::open(path) {
        Ok(handle) => handle,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(CoreError::Io(error)),
    };
    let open_metadata = file.metadata()?;
    if !open_metadata.is_file() {
        return Err(CoreError::Io(IoError::new(
            ErrorKind::InvalidInput,
            "Revision target must be a regular file.",
        )));
    }

    let mut hasher = Sha256::new();
    let mut buffer = [0_u8; HASH_READ_BUFFER_BYTES];
    loop {
        let bytes_read = file.read(&mut buffer)?;
        if bytes_read == 0 {
            break;
        }
        if let Some(chunk) = buffer.get(..bytes_read) {
            hasher.update(chunk);
        }
    }
    Ok(Some(Revision::from_sha256_hex(&hasher.finalize_hex())))
}

/// Verifies that the regular file at `target_path` still matches `expected` immediately prior to
/// committing a write, rename, or delete.
///
/// # Errors
///
/// Returns [`CoreError::RevisionConflict`] when `target_path` is missing or its current SHA-256
/// digest differs from `expected`, or [`CoreError::Io`] on symlink/special-file/read errors.
pub(crate) fn verify_expected_file_revision(
    target_path: &Path,
    target_relative: &str,
    expected: &Revision,
) -> Result<(), CoreError> {
    let current = hash_regular_file_revision(target_path)?;
    match current {
        Some(ref current_revision) if current_revision == expected => Ok(()),
        other => Err(CoreError::RevisionConflict {
            current_revision: other.map(Revision::into_string),
            expected_revision: expected.as_str().to_owned(),
            target: target_relative.to_owned(),
        }),
    }
}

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

/// Removes a regular file from disk if present, ignoring [`ErrorKind::NotFound`].
///
/// # Errors
///
/// Returns [`CoreError::Io`] when removing an existing path fails for any error other than `NotFound`.
pub(crate) fn remove_file_if_exists(path: &Path) -> Result<(), CoreError> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        Err(error) => Err(CoreError::Io(error)),
    }
}

/// Atomically renames `source` to `target`, retrying brief Windows sharing or access locks with
/// bounded exponential backoff.
///
/// # Errors
///
/// Returns [`IoError`] when renaming fails immediately (non-retryable) or after all retries.
pub(crate) fn rename_with_retry(source: &Path, target: &Path) -> Result<(), IoError> {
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

/// Strips `prefix` from `path` on path-segment boundaries, optionally folding ASCII case and
/// normalizing `/` vs `\` separators and Windows verbatim prefixes for case-insensitive filesystems.
#[must_use]
pub(crate) fn strip_path_prefix_with_case(
    path: &Path,
    prefix: &Path,
    ignore_ascii_case: bool,
) -> Option<PathBuf> {
    if !ignore_ascii_case {
        return path.strip_prefix(prefix).ok().map(Path::to_path_buf);
    }
    let (Some(path_str), Some(prefix_str)) = (path.to_str(), prefix.to_str()) else {
        return path.strip_prefix(prefix).ok().map(Path::to_path_buf);
    };
    let (path_root, path_segments) = split_comparable_path_segments(path_str);
    let (prefix_root, prefix_segments) = split_comparable_path_segments(prefix_str);
    if path_root != prefix_root || prefix_segments.len() > path_segments.len() {
        return None;
    }
    let prefix_matches = prefix_segments
        .iter()
        .zip(path_segments.iter())
        .all(|(expected, actual)| expected.eq_ignore_ascii_case(actual));
    if !prefix_matches {
        return None;
    }
    let mut suffix = PathBuf::new();
    for segment in &path_segments[prefix_segments.len()..] {
        suffix.push(segment);
    }
    Some(suffix)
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
    write_bytes_atomically_checked(
        target_path,
        temp_prefix,
        temp_suffix,
        bytes,
        create_parent_dirs,
        missing_parent_error,
        |_| Ok(()),
    )
}

/// Writes raw `bytes` atomically to `target_path` via a sibling temporary file and durable
/// `sync_all`, executing `pre_commit_verify` immediately before atomic replacement.
///
/// If `pre_commit_verify` returns an error (such as [`CoreError::RevisionConflict`] after an
/// external writer modified `target_path` between Stage 1 and Stage 3), the staged sibling
/// temporary file is removed immediately and `target_path` remains unmodified.
///
/// # Filesystem Concurrency Caveat
///
/// Re-verifying the target file's raw SHA-256 digest immediately before `rename` closes the
/// Stage 1-to-Stage 3 preparation, serialization, and temp-file flush TOCTOU window against
/// external local processes. Because portable POSIX `rename(2)` and Windows `MoveFileEx` replace
/// targets atomically without mandatory OS-level file locks (which are advisory on POSIX and
/// behave inconsistently across Linux, Windows, and Android), a minimal OS-level race window
/// remains between the pre-commit digest read and the final rename syscall. This provides the
/// strongest practical application-level optimistic concurrency protection on local filesystems
/// prior to the `WebDAV` synchronization layer.
///
/// # Errors
///
/// Returns `missing_parent_error` when `target_path` has no parent directory, any error returned
/// by `pre_commit_verify`, or [`CoreError::Io`] on filesystem failure.
pub(crate) fn write_bytes_atomically_checked<F>(
    target_path: &Path,
    temp_prefix: &str,
    temp_suffix: &str,
    bytes: &[u8],
    create_parent_dirs: bool,
    missing_parent_error: CoreError,
    pre_commit_verify: F,
) -> Result<(), CoreError>
where
    F: FnOnce(&Path) -> Result<(), CoreError>,
{
    let temp_path = stage_sibling_temp_file(
        target_path,
        temp_prefix,
        temp_suffix,
        bytes,
        create_parent_dirs,
        missing_parent_error,
    )?;

    if let Err(verify_error) = pre_commit_verify(target_path) {
        let _ = fs::remove_file(&temp_path);
        return Err(verify_error);
    }

    if let Err(rename_error) = rename_with_retry(&temp_path, target_path) {
        let _ = fs::remove_file(&temp_path);
        return Err(CoreError::Io(rename_error));
    }
    Ok(())
}

/// Writes raw `bytes` atomically to a brand-new `target_path` without overwriting an existing
/// target (`MustNotExist`).
///
/// Uses kernel-atomic `hard_link` + temp unlink where supported by the underlying filesystem
/// (POSIX and NTFS) so concurrent creation of `target_path` fails atomically with
/// [`CoreError::TargetPathExists`]. On filesystems that do not support hard links (for example
/// FAT32 or restricted mobile volumes), falls back to a pre-commit `symlink_metadata` absence
/// check immediately before atomic rename, cleaning up the staged temporary file on any conflict.
///
/// # Errors
///
/// Returns [`CoreError::TargetPathExists`] if `target_path` already exists,
/// `missing_parent_error` when `target_path` has no parent directory, or [`CoreError::Io`] on I/O
/// failure.
pub(crate) fn write_bytes_atomically_new(
    target_path: &Path,
    temp_prefix: &str,
    temp_suffix: &str,
    bytes: &[u8],
    create_parent_dirs: bool,
    missing_parent_error: CoreError,
) -> Result<(), CoreError> {
    let temp_path = stage_sibling_temp_file(
        target_path,
        temp_prefix,
        temp_suffix,
        bytes,
        create_parent_dirs,
        missing_parent_error,
    )?;

    match fs::hard_link(&temp_path, target_path) {
        Ok(()) => {
            let _ = fs::remove_file(&temp_path);
            return Ok(());
        }
        Err(error) if error.kind() == ErrorKind::AlreadyExists => {
            let _ = fs::remove_file(&temp_path);
            return Err(CoreError::TargetPathExists);
        }
        Err(error)
            if matches!(
                error.kind(),
                ErrorKind::Unsupported | ErrorKind::PermissionDenied
            ) => {}
        Err(error) => {
            let _ = fs::remove_file(&temp_path);
            return Err(CoreError::Io(error));
        }
    }

    match fs::symlink_metadata(target_path) {
        Ok(_) => {
            let _ = fs::remove_file(&temp_path);
            return Err(CoreError::TargetPathExists);
        }
        Err(error) if error.kind() == ErrorKind::NotFound => {}
        Err(error) => {
            let _ = fs::remove_file(&temp_path);
            return Err(CoreError::Io(error));
        }
    }

    if let Err(rename_error) = rename_with_retry(&temp_path, target_path) {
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

/// Writes UTF-8 `content` atomically to `target_path` after running `pre_commit_verify` via
/// [`write_bytes_atomically_checked`].
///
/// # Errors
///
/// Returns `missing_parent_error` when `target_path` has no parent directory, any error returned
/// by `pre_commit_verify`, or [`CoreError::Io`] on filesystem failure.
pub(crate) fn write_utf8_atomically_checked<F>(
    target_path: &Path,
    temp_prefix: &str,
    temp_suffix: &str,
    content: &str,
    create_parent_dirs: bool,
    missing_parent_error: CoreError,
    pre_commit_verify: F,
) -> Result<(), CoreError>
where
    F: FnOnce(&Path) -> Result<(), CoreError>,
{
    write_bytes_atomically_checked(
        target_path,
        temp_prefix,
        temp_suffix,
        content.as_bytes(),
        create_parent_dirs,
        missing_parent_error,
        pre_commit_verify,
    )
}

/// Returns true when an atomic rename I/O error reflects a transient Windows sharing or access lock.
#[cfg(any(test, windows))]
fn is_retryable_windows_rename_error(error: &IoError) -> bool {
    error.kind() == ErrorKind::PermissionDenied || matches!(error.raw_os_error(), Some(5 | 32))
}

/// Executes `rename_fn` with bounded exponential backoff on retryable Windows sharing errors.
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

/// Splits `raw` into its root classification and normalized non-empty path segments.
fn split_comparable_path_segments(raw: &str) -> (PathPrefixRoot, Vec<&str>) {
    let (root, body) = if let Some(rest) = raw
        .strip_prefix(r"\\?\")
        .or_else(|| raw.strip_prefix("//?/"))
    {
        if rest.len() >= 4
            && rest.as_bytes()[..3].eq_ignore_ascii_case(b"UNC")
            && matches!(rest.as_bytes()[3], b'\\' | b'/')
        {
            (PathPrefixRoot::Unc, &rest[4..])
        } else if starts_with_windows_drive(rest) {
            (PathPrefixRoot::WindowsDrive, rest)
        } else {
            (PathPrefixRoot::Relative, raw)
        }
    } else if raw.starts_with(r"\\") || (raw.starts_with("//") && !raw.starts_with("///")) {
        (PathPrefixRoot::Unc, &raw[2..])
    } else if starts_with_windows_drive(raw) {
        (PathPrefixRoot::WindowsDrive, raw)
    } else if raw.starts_with('/') {
        (PathPrefixRoot::Posix, raw)
    } else {
        (PathPrefixRoot::Relative, raw)
    };

    let segments = body
        .split(['/', '\\'])
        .filter(|segment| !segment.is_empty() && *segment != ".")
        .collect();
    (root, segments)
}

/// Stages `bytes` into an exclusively created (`create_new`) sibling temporary file and calls `sync_all`.
fn stage_sibling_temp_file(
    target_path: &Path,
    temp_prefix: &str,
    temp_suffix: &str,
    bytes: &[u8],
    create_parent_dirs: bool,
    missing_parent_error: CoreError,
) -> Result<PathBuf, CoreError> {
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
    Ok(temp_path)
}

/// Returns true when `raw` begins with a Windows drive designator (`C:`, `C:\`, or `C:/`).
fn starts_with_windows_drive(raw: &str) -> bool {
    let bytes = raw.as_bytes();
    bytes.len() >= 2
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes.len() == 2 || matches!(bytes[2], b'\\' | b'/'))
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
        std::env::temp_dir().join(format!(
            "stratomicon-fs-util-{tag}-{}-{nanos}-{sequence}",
            process::id()
        ))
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

    #[test]
    fn checked_and_new_atomic_writes_enforce_pre_commit_verification_and_cleanup_temp_files() {
        let directory = unique_temp_dir("checked-atomic");
        let file_path = directory.join("doc.nom");
        write_bytes_atomically_new(
            &file_path,
            "stratomicon-test",
            ".nom",
            b"v1",
            true,
            CoreError::InvalidRelativeNomPath,
        )
        .expect("initial create must succeed");

        let rev1 = hash_regular_file_revision(&file_path)
            .expect("hash v1")
            .expect("file exists");
        assert_eq!(rev1, Revision::from_bytes(b"v1"));

        let duplicate_create = write_bytes_atomically_new(
            &file_path,
            "stratomicon-test",
            ".nom",
            b"overwrite",
            false,
            CoreError::InvalidRelativeNomPath,
        );
        assert!(matches!(duplicate_create, Err(CoreError::TargetPathExists)));
        assert_eq!(fs::read(&file_path).expect("read after failed new"), b"v1");

        // Simulate an external change before pre-commit verification.
        let conflict = write_utf8_atomically_checked(
            &file_path,
            "stratomicon-test",
            ".nom",
            "v2-client",
            false,
            CoreError::InvalidRelativeNomPath,
            |target| {
                fs::write(target, "v2-external").expect("simulate concurrent write");
                verify_expected_file_revision(target, "doc.nom", &rev1)
            },
        );
        assert!(matches!(
            conflict,
            Err(CoreError::RevisionConflict {
                current_revision: Some(ref current),
                ref expected_revision,
                ref target,
            }) if target == "doc.nom"
                && expected_revision == rev1.as_str()
                && current == Revision::from_bytes(b"v2-external").as_str()
        ));
        assert_eq!(
            fs::read_to_string(&file_path).expect("external write preserved"),
            "v2-external"
        );
        let remaining_entries: Vec<_> = fs::read_dir(&directory)
            .expect("list temp dir")
            .filter_map(Result::ok)
            .collect();
        assert_eq!(
            remaining_entries.len(),
            1,
            "staged sibling temp file must be removed after conflict"
        );

        let _ = fs::remove_dir_all(&directory);
    }

    #[test]
    fn rename_with_retry_survives_transient_windows_sharing_locks_and_aborts_on_permanent_errors() {
        let mut attempts = 0_usize;
        let mut sleeps = Vec::new();
        let outcome = rename_with_retry_impl(
            WINDOWS_RENAME_MAX_ATTEMPTS,
            || {
                attempts += 1;
                if attempts < 3 {
                    Err(IoError::new(ErrorKind::PermissionDenied, "transient lock"))
                } else {
                    Ok(())
                }
            },
            |delay| sleeps.push(delay.as_millis()),
        );
        assert!(outcome.is_ok());
        assert_eq!(attempts, 3);
        assert_eq!(sleeps, vec![10, 20]);

        let mut permanent_attempts = 0_usize;
        let mut permanent_sleeps = 0_usize;
        let permanent = rename_with_retry_impl(
            WINDOWS_RENAME_MAX_ATTEMPTS,
            || {
                permanent_attempts += 1;
                Err(IoError::new(ErrorKind::NotFound, "missing temp file"))
            },
            |_| permanent_sleeps += 1,
        );
        assert!(matches!(permanent, Err(error) if error.kind() == ErrorKind::NotFound));
        assert_eq!(permanent_attempts, 1);
        assert_eq!(permanent_sleeps, 0);

        let mut exhausted_attempts = 0_usize;
        let mut exhausted_sleeps = 0_usize;
        let exhausted = rename_with_retry_impl(
            3,
            || {
                exhausted_attempts += 1;
                Err(IoError::from_raw_os_error(32))
            },
            |_| exhausted_sleeps += 1,
        );
        assert!(exhausted.is_err());
        assert_eq!(exhausted_attempts, 3);
        assert_eq!(exhausted_sleeps, 2);

        let directory = unique_temp_dir("rename-retry-live");
        fs::create_dir_all(&directory).expect("create temp dir");
        let source = directory.join("source.txt");
        let target = directory.join("target.txt");
        fs::write(&source, "payload").expect("write source");
        rename_with_retry(&source, &target).expect("rename_with_retry must move file");
        assert!(!source.exists());
        assert_eq!(fs::read_to_string(&target).expect("read target"), "payload");
        let _ = fs::remove_dir_all(&directory);
    }

    #[test]
    fn strip_path_prefix_with_case_handles_windows_casing_separators_and_boundaries() {
        let windows_file = Path::new(r"c:\Vaults\Work\.stratomicon\config.nom");
        let windows_prefix = Path::new(r"C:\vaults\work");
        assert_eq!(
            strip_path_prefix_with_case(windows_file, windows_prefix, true),
            Some(PathBuf::from(".stratomicon").join("config.nom"))
        );
        assert_eq!(
            strip_path_prefix_with_case(windows_file, windows_prefix, false),
            None
        );

        let verbatim_file = Path::new(r"\\?\C:\Vaults\Work\.stratomicon\logs");
        let slash_prefix = Path::new("c:/vaults/work");
        assert_eq!(
            strip_path_prefix_with_case(verbatim_file, slash_prefix, true),
            Some(PathBuf::from(".stratomicon").join("logs"))
        );

        let unc_file = Path::new(r"\\FileServer\Share\Vault\.stratomicon\config.nom");
        let unc_prefix = Path::new("//fileserver/share/vault");
        assert_eq!(
            strip_path_prefix_with_case(unc_file, unc_prefix, true),
            Some(PathBuf::from(".stratomicon").join("config.nom"))
        );

        let sibling = Path::new(r"c:\Vaults\WorkTwo\.stratomicon\config.nom");
        assert_eq!(
            strip_path_prefix_with_case(sibling, windows_prefix, true),
            None,
            "partial folder name prefix must never match"
        );

        let posix_file = Path::new("/home/User/Vault/.stratomicon/config.nom");
        let posix_prefix = Path::new("/home/user/vault");
        assert_eq!(
            strip_path_prefix_with_case(posix_file, posix_prefix, false),
            None
        );
        assert_eq!(
            strip_path_prefix_with_case(posix_file, Path::new("/home/User/Vault"), false),
            Some(PathBuf::from(".stratomicon").join("config.nom"))
        );
    }
}
