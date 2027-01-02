// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Internal filesystem helpers for TOCTOU-safe bounded regular-file reads and atomic sibling
//! temporary-file writes inside `stratomicon-core`.

use std::fs::{self, File, FileType, Metadata, OpenOptions};
use std::io::{Error as IoError, ErrorKind, Read, Seek, SeekFrom, Write};
use std::num::NonZeroUsize;
#[cfg(unix)]
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
#[cfg(windows)]
use std::os::windows::fs::{FileTypeExt, MetadataExt, OpenOptionsExt};
use std::path::{Component, Path, PathBuf};
use std::process;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::OnceLock;
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use stratomicon_library::Sha256;

use crate::error::CoreError;
use crate::revision::Revision;

/// Maximum bounded retries when a concurrent atomic vault save swaps one regular file for another
/// between `symlink_metadata` and no-follow opening.
pub(crate) const MAX_CONCURRENT_RENAME_OPEN_ATTEMPTS: usize = 64;

/// Sleep duration in milliseconds after early yield-only retries during sustained rename contention.
const CONCURRENT_RENAME_SLEEP_MS: u64 = 1;

/// Initial yield-only retry count before switching to 1 ms sleep under concurrent rename contention.
const CONCURRENT_RENAME_YIELD_ATTEMPTS: usize = 8;

/// Stack buffer size used for streaming SHA-256 hashing of regular files.
const HASH_READ_BUFFER_BYTES: usize = 8 * 1024;

/// Maximum bounded retries when an append-open target vanishes between `AlreadyExists` and `open`.
const MAX_APPEND_OPEN_ATTEMPTS: usize = 3;

/// Monotonic sequence counter preventing temporary filename collisions across rapid writes.
static TEMP_FILE_SEQUENCE: AtomicU64 = AtomicU64::new(0);

/// Linux/Android `ELOOP` errno returned when `O_NOFOLLOW` encounters a symbolic link.
#[cfg(any(target_os = "linux", target_os = "android"))]
const UNIX_ERRNO_ELOOP: i32 = 40;

/// Apple (`iOS`/`macOS`) `ELOOP` errno returned when `O_NOFOLLOW` encounters a symbolic link.
#[cfg(target_vendor = "apple")]
const UNIX_ERRNO_ELOOP: i32 = 62;

/// Unix `ENXIO` errno returned when `O_NONBLOCK` write-open encounters a readerless FIFO or device.
#[cfg(any(target_os = "linux", target_os = "android", target_vendor = "apple"))]
const UNIX_ERRNO_ENXIO: i32 = 6;

/// Linux/Android `O_NOFOLLOW | O_NONBLOCK` flags for `arm`/`aarch64`.
#[cfg(all(
    any(target_os = "linux", target_os = "android"),
    any(target_arch = "arm", target_arch = "aarch64")
))]
const UNIX_OPEN_NOFOLLOW_NONBLOCK: i32 = 0x8000 | 0x800;

/// Linux/Android `O_NOFOLLOW | O_NONBLOCK` flags for `x86`/`x86_64` and `asm-generic` architectures.
#[cfg(all(
    any(target_os = "linux", target_os = "android"),
    any(
        target_arch = "x86",
        target_arch = "x86_64",
        target_arch = "riscv32",
        target_arch = "riscv64",
        target_arch = "s390x",
        target_arch = "loongarch64"
    )
))]
const UNIX_OPEN_NOFOLLOW_NONBLOCK: i32 = 0x2_0000 | 0x800;

/// Apple (`iOS`/`macOS`) `O_NOFOLLOW | O_NONBLOCK` flags.
#[cfg(target_vendor = "apple")]
const UNIX_OPEN_NOFOLLOW_NONBLOCK: i32 = 0x0100 | 0x0004;

/// Fallback Unix custom open flags when architecture-specific flag values are unknown.
#[cfg(all(
    unix,
    not(target_vendor = "apple"),
    not(all(
        any(target_os = "linux", target_os = "android"),
        any(
            target_arch = "arm",
            target_arch = "aarch64",
            target_arch = "x86",
            target_arch = "x86_64",
            target_arch = "riscv32",
            target_arch = "riscv64",
            target_arch = "s390x",
            target_arch = "loongarch64"
        )
    ))
))]
const UNIX_OPEN_NOFOLLOW_NONBLOCK: i32 = 0;

/// Windows `ERROR_INVALID_FUNCTION` returned by `CreateHardLinkW` on FAT32/exFAT volumes.
const WINDOWS_ERROR_INVALID_FUNCTION: i32 = 1;

/// Windows `ERROR_NOT_SUPPORTED` returned by `CreateHardLinkW` on non-hardlink network/virtual volumes.
const WINDOWS_ERROR_NOT_SUPPORTED: i32 = 50;

/// Windows `FILE_ATTRIBUTE_REPARSE_POINT` bit identifying symlinks and junctions.
#[cfg(windows)]
const WINDOWS_FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;

/// Windows `FILE_FLAG_BACKUP_SEMANTICS` flag required to open a directory handle.
#[cfg(windows)]
const WINDOWS_FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;

/// Windows `FILE_FLAG_OPEN_REPARSE_POINT` flag opening reparse points without dereferencing.
#[cfg(windows)]
const WINDOWS_FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;

/// Windows `FILE_LIST_DIRECTORY` access mask participating in share-mode enforcement on directories.
#[cfg(windows)]
const WINDOWS_FILE_LIST_DIRECTORY: u32 = 0x0001;

/// Windows `FILE_SHARE_READ | FILE_SHARE_WRITE` share mode omitting `FILE_SHARE_DELETE` so pinned
/// ancestor directories cannot be renamed or replaced with junctions during a contained file open.
#[cfg(windows)]
const WINDOWS_FILE_SHARE_READ_WRITE: u32 = 0x0001 | 0x0002;

/// Base exponential backoff delay in milliseconds between Windows atomic rename retries.
#[cfg(any(test, windows))]
const WINDOWS_RENAME_BASE_BACKOFF_MS: u64 = 10;

/// Maximum atomic rename attempts on Windows to survive brief Defender or indexer sharing locks.
#[cfg(any(test, windows))]
const WINDOWS_RENAME_MAX_ATTEMPTS: usize = 5;

/// Maximum attempts for transient Windows sharing or access violations during metadata/open reads.
#[cfg(any(test, windows))]
const WINDOWS_TRANSIENT_IO_MAX_ATTEMPTS: usize = 24;

/// Sleep duration in milliseconds after early yields on transient Windows sharing errors.
#[cfg(windows)]
const WINDOWS_TRANSIENT_IO_SLEEP_MS: u64 = 1;

/// Platform directory identity pinning `(dev, ino)` on Unix and `creation_time` on Windows so
/// directory swaps are detected even while concurrent atomic file renames update directory mtime.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub(crate) struct DirectoryIdentity {
    #[cfg(unix)]
    dev: u64,
    #[cfg(unix)]
    ino: u64,
    #[cfg(windows)]
    creation_time: u64,
}

impl DirectoryIdentity {
    /// Captures the directory identity from verified filesystem [`Metadata`].
    #[must_use]
    pub(crate) fn from_metadata(metadata: &Metadata) -> Self {
        #[cfg(unix)]
        {
            Self {
                dev: metadata.dev(),
                ino: metadata.ino(),
            }
        }
        #[cfg(windows)]
        {
            Self {
                creation_time: metadata.creation_time(),
            }
        }
        #[cfg(not(any(unix, windows)))]
        {
            let _ = metadata;
            Self {}
        }
    }
}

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

/// Outcome of opening a regular file with platform no-follow/non-blocking flags and identity pinning.
pub(crate) enum OpenRegularFileOutcome {
    /// Target remained a regular non-symlink file, but its Unix `(dev, ino)` changed across open
    /// (for example due to a concurrent atomic temp-file rename).
    IdentityChanged,
    /// Target opened safely as a regular non-symlink file matching the pinned identity.
    Opened(File, Metadata),
}

/// Platform file identity pinning `(dev, ino)` on Unix and `(creation_time, file_size,
/// last_write_time)` on Windows across `symlink_metadata`, `canonicalize`, and `open`.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
struct FileIdentity {
    #[cfg(unix)]
    dev: u64,
    #[cfg(unix)]
    ino: u64,
    #[cfg(windows)]
    creation_time: u64,
    #[cfg(windows)]
    file_size: u64,
    #[cfg(windows)]
    last_write_time: u64,
}

impl FileIdentity {
    /// Captures the file identity from verified filesystem [`Metadata`].
    #[must_use]
    fn from_metadata(metadata: &Metadata) -> Self {
        #[cfg(unix)]
        {
            Self {
                dev: metadata.dev(),
                ino: metadata.ino(),
            }
        }
        #[cfg(windows)]
        {
            Self {
                creation_time: metadata.creation_time(),
                file_size: metadata.file_size(),
                last_write_time: metadata.last_write_time(),
            }
        }
        #[cfg(not(any(unix, windows)))]
        {
            let _ = metadata;
            Self {}
        }
    }
}

/// Root classification used by [`strip_path_prefix_with_case`] when matching path prefixes.
#[derive(Clone, Copy, Eq, PartialEq)]
enum PathPrefixRoot {
    Posix,
    Relative,
    Unc,
    WindowsDeviceNamespace,
    WindowsDriveRelative,
    WindowsDriveRoot,
    WindowsRootRelative,
    WindowsVerbatimOther,
}

/// Minimal regular-file probe extracted from filesystem metadata so concurrent-rename recovery
/// during `fs::canonicalize` is unit-testable across all OSes.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct RegularFileProbe<I> {
    identity: I,
    is_regular_non_symlink: bool,
}

/// Canonicalizes an existing regular non-symlink file at `path` whose canonical path must satisfy
/// `is_contained`, retrying boundedly only when a concurrent atomic save replaces one regular file
/// with another during `fs::canonicalize` (for example Windows NTFS
/// `FILE_RENAME_FLAG_POSIX_SEMANTICS` displacing an open handle to `\$Extend\$Deleted\...` or
/// returning transient `NotFound`).
///
/// Genuine symlinks, reparse points, non-regular files, Windows 8.3 aliases, and containment
/// escapes fail closed immediately on attempt 0 with [`CoreError::InvalidRelativeVaultPath`].
///
/// # Errors
///
/// Returns [`CoreError::FileNotFound`] if `path` does not exist,
/// [`CoreError::InvalidRelativeVaultPath`] on symlink, non-regular file, or containment failure,
/// or [`CoreError::Io`] on underlying filesystem errors.
pub(crate) fn canonicalize_contained_regular_file_retrying<F>(
    path: &Path,
    is_contained: F,
) -> Result<(PathBuf, Metadata), CoreError>
where
    F: FnMut(&Path) -> bool,
{
    canonicalize_contained_regular_file_impl(
        path,
        MAX_CONCURRENT_RENAME_OPEN_ATTEMPTS,
        |target| {
            let metadata = retry_windows_transient_io(|| fs::symlink_metadata(target))?;
            let probe = RegularFileProbe {
                identity: FileIdentity::from_metadata(&metadata),
                is_regular_non_symlink: !is_symlink_or_reparse_point(&metadata)
                    && metadata.file_type().is_file(),
            };
            Ok((probe, metadata))
        },
        |target| retry_windows_transient_io(|| fs::canonicalize(target)),
        is_contained,
        pause_between_concurrent_rename_retries,
    )
}

/// Verifies that `path`, when present on disk, is a real directory and neither a symbolic link
/// nor a Windows reparse point.
///
/// # Errors
///
/// Returns [`CoreError::Io`] with [`ErrorKind::InvalidInput`] when `path` is a symlink, reparse
/// point, or non-directory, or the underlying I/O error if metadata cannot be queried.
pub(crate) fn ensure_dir_not_symlinked(path: &Path, message: &str) -> Result<(), CoreError> {
    let normalized = normalize_directory_inspection_path(path);
    match retry_windows_transient_io(|| fs::symlink_metadata(&normalized)) {
        Ok(metadata) => verify_directory_metadata(&metadata, message),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        Err(error) => Err(CoreError::Io(error)),
    }
}

/// Ensures `path` exists as a real non-symlink, non-reparse-point directory without traversing
/// an existing symbolic link or junction at `path`.
///
/// # Errors
///
/// Returns [`CoreError::Io`] with [`ErrorKind::InvalidInput`] when `path` is a symlink, reparse
/// point, or non-directory, or the underlying I/O error if directory creation fails.
pub(crate) fn ensure_non_symlink_directory(path: &Path, message: &str) -> Result<(), CoreError> {
    let normalized = normalize_directory_inspection_path(path);
    match retry_windows_transient_io(|| fs::symlink_metadata(&normalized)) {
        Ok(metadata) => verify_directory_metadata(&metadata, message),
        Err(error) if error.kind() == ErrorKind::NotFound => match fs::create_dir(&normalized) {
            Ok(()) => Ok(()),
            Err(create_error) if create_error.kind() == ErrorKind::AlreadyExists => {
                let metadata = retry_windows_transient_io(|| fs::symlink_metadata(&normalized))?;
                verify_directory_metadata(&metadata, message)
            }
            Err(create_error) => Err(CoreError::Io(create_error)),
        },
        Err(error) => Err(CoreError::Io(error)),
    }
}

/// Verifies that a per-vault runtime state directory (such as `<app_local_data_dir>/vaults/<vault_id>`
/// or `<vault_root>/.stratomicon`) and any enclosing `vaults` parent directory are real non-symlink,
/// non-reparse directories canonically contained inside their parent directory with exact segment parity.
///
/// When `allow_create` is `true`, creates missing directories safely without traversing existing
/// symlinks. When `allow_create` is `false`, a missing directory returns `Ok(())`.
///
/// # Errors
///
/// Returns [`CoreError::Io`] with [`ErrorKind::InvalidInput`] on symlink, reparse-point,
/// non-directory, or containment failure, or the underlying I/O error.
pub(crate) fn ensure_vault_state_dir_safe(
    state_dir: &Path,
    allow_create: bool,
    message: &str,
) -> Result<(), CoreError> {
    let normalized = normalize_directory_inspection_path(state_dir);
    let parent = normalized
        .parent()
        .filter(|path| !path.as_os_str().is_empty());

    let grandparent = parent
        .and_then(Path::parent)
        .filter(|path| !path.as_os_str().is_empty());

    if let Some(vaults_dir) =
        grandparent.filter(|dir| dir.file_name().and_then(|name| name.to_str()) == Some("vaults"))
    {
        if let Some(vault_dir) = parent {
            ensure_vaults_and_child_safe(vaults_dir, vault_dir, allow_create, message)?;
        }
    } else if let Some(vaults_dir) =
        parent.filter(|dir| dir.file_name().and_then(|name| name.to_str()) == Some("vaults"))
    {
        let root_parent = vaults_dir
            .parent()
            .filter(|path| !path.as_os_str().is_empty());
        if let Some(root) = root_parent {
            let _ = ensure_ancestor_dir_ready(root, allow_create, message)?;
        }
        ensure_dir_not_symlinked(vaults_dir, message)?;
        let vaults_present = match retry_windows_transient_io(|| fs::symlink_metadata(vaults_dir)) {
            Ok(_) => true,
            Err(error) if error.kind() == ErrorKind::NotFound => {
                if allow_create {
                    ensure_non_symlink_directory(vaults_dir, message)?;
                    true
                } else {
                    false
                }
            }
            Err(error) => return Err(CoreError::Io(error)),
        };
        if vaults_present {
            if let Some(root) = root_parent {
                verify_canonical_child_containment(root, vaults_dir, message)?;
            }
        }
    } else if let Some(parent_dir) = parent {
        let _ = ensure_ancestor_dir_ready(parent_dir, allow_create, message)?;
    }

    ensure_dir_not_symlinked(&normalized, message)?;
    match retry_windows_transient_io(|| fs::symlink_metadata(&normalized)) {
        Ok(_) => {}
        Err(error) if error.kind() == ErrorKind::NotFound => {
            if !allow_create {
                return Ok(());
            }
            ensure_non_symlink_directory(&normalized, message)?;
        }
        Err(error) => return Err(CoreError::Io(error)),
    }

    if let Some(parent_dir) = parent {
        verify_canonical_child_containment(parent_dir, &normalized, message)?;
    }
    Ok(())
}

/// Verifies and optionally creates `<root>/vaults/<vault_id>` safely for nested per-vault state
/// subdirectories (`db`, `state`, `sync`, `history`).
fn ensure_vaults_and_child_safe(
    parent_vaults_dir: &Path,
    child_vault_dir: &Path,
    allow_create: bool,
    message: &str,
) -> Result<(), CoreError> {
    let root_parent = parent_vaults_dir
        .parent()
        .filter(|path| !path.as_os_str().is_empty());
    if let Some(root) = root_parent {
        let _ = ensure_ancestor_dir_ready(root, allow_create, message)?;
    }
    ensure_dir_not_symlinked(parent_vaults_dir, message)?;
    let parent_vaults_present =
        match retry_windows_transient_io(|| fs::symlink_metadata(parent_vaults_dir)) {
            Ok(_) => true,
            Err(error) if error.kind() == ErrorKind::NotFound => {
                if allow_create {
                    ensure_non_symlink_directory(parent_vaults_dir, message)?;
                    true
                } else {
                    false
                }
            }
            Err(error) => return Err(CoreError::Io(error)),
        };
    if parent_vaults_present {
        if let Some(root) = root_parent {
            verify_canonical_child_containment(root, parent_vaults_dir, message)?;
        }
    }
    ensure_dir_not_symlinked(child_vault_dir, message)?;
    let child_vault_present =
        match retry_windows_transient_io(|| fs::symlink_metadata(child_vault_dir)) {
            Ok(_) => true,
            Err(error) if error.kind() == ErrorKind::NotFound => {
                if allow_create {
                    ensure_non_symlink_directory(child_vault_dir, message)?;
                    true
                } else {
                    false
                }
            }
            Err(error) => return Err(CoreError::Io(error)),
        };
    if child_vault_present {
        verify_canonical_child_containment(parent_vaults_dir, child_vault_dir, message)?;
    }
    Ok(())
}

/// Formats a lightweight weak HTTP `ETag` validator and total byte size from already-read
/// regular-file [`Metadata`].
#[must_use]
pub(crate) fn format_weak_etag_from_metadata(metadata: &Metadata) -> (String, u64) {
    let size_bytes = metadata.len();
    let mtime_ns = metadata
        .modified()
        .ok()
        .and_then(|modified| modified.duration_since(UNIX_EPOCH).ok())
        .map_or(0_u128, |duration| duration.as_nanos());
    (
        stratomicon_library::http::format_weak_mtime_etag(mtime_ns, size_bytes),
        size_bytes,
    )
}

/// Computes the canonical `sha256:<64-lowercase-hex>` [`Revision`] of an already-opened regular
/// file by streaming its exact bytes in bounded `8 KiB` chunks while enforcing `max_bytes`.
///
/// # Errors
///
/// Returns `too_large_error` when the file exceeds `max_bytes`, or [`CoreError::Io`] on read failure.
pub(crate) fn hash_opened_regular_file_bounded<F>(
    file: &mut File,
    open_metadata: &Metadata,
    max_bytes: usize,
    too_large_error: F,
) -> Result<Revision, CoreError>
where
    F: FnOnce(usize, usize) -> CoreError,
{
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
    Ok(Revision::from_sha256_hex(&hasher.finalize_hex()))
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
    let (mut file, open_metadata) =
        match open_regular_file_nofollow_retrying_within_limit(path, max_bytes) {
            Ok(Ok(opened)) => opened,
            Ok(Err(oversized)) => return Err(too_large_error(oversized, max_bytes)),
            Err(CoreError::Io(error)) if error.kind() == ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error),
        };
    hash_opened_regular_file_bounded(&mut file, &open_metadata, max_bytes, too_large_error)
        .map(Some)
}

/// Returns true when `file_type` represents a symbolic link or Windows directory/file reparse link.
#[must_use]
pub(crate) fn is_symlink_file_type(file_type: FileType) -> bool {
    #[cfg(windows)]
    {
        file_type.is_symlink() || file_type.is_symlink_dir() || file_type.is_symlink_file()
    }
    #[cfg(not(windows))]
    {
        file_type.is_symlink()
    }
}

/// Returns true when `metadata` represents a symbolic link or Windows reparse point.
#[must_use]
pub(crate) fn is_symlink_or_reparse_point(metadata: &Metadata) -> bool {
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

/// Returns true when `path` is a Windows NTFS POSIX-delete staging path
/// (`\\?\<drive>:\$Extend\$Deleted\<id>`, `<drive>:\$Extend\$Deleted\<id>`, or
/// `\\?\Volume{...}\$Extend\$Deleted\<id>`), which `GetFinalPathNameByHandleW` can return inside
/// `std::fs::canonicalize` when a concurrent `FILE_RENAME_FLAG_POSIX_SEMANTICS` rename unlinks a
/// regular file while its handle is open.
#[must_use]
pub(crate) fn is_windows_ntfs_deleted_path(path: &Path) -> bool {
    let Some(raw) = path.to_str() else {
        return false;
    };
    let (had_verbatim_prefix, rest) =
        if let Some(verbatim_tail) = strip_windows_verbatim_prefix(raw) {
            (true, verbatim_tail)
        } else if raw.starts_with(['\\', '/']) {
            return false;
        } else {
            (false, raw)
        };
    let mut parts = rest
        .split(['\\', '/'])
        .filter(|segment| !segment.is_empty());
    let Some(volume_root) = parts.next() else {
        return false;
    };
    let is_drive_root = matches!(
        volume_root.as_bytes(),
        [drive, b':'] if drive.is_ascii_alphabetic()
    );
    let is_volume_guid = had_verbatim_prefix
        && volume_root.len() > 8
        && volume_root
            .get(..7)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case("volume{"))
        && volume_root.ends_with('}');
    if !is_drive_root && !is_volume_guid {
        return false;
    }
    let Some(extend_segment) = parts.next() else {
        return false;
    };
    let Some(deleted_segment) = parts.next() else {
        return false;
    };
    extend_segment.eq_ignore_ascii_case("$Extend")
        && deleted_segment.eq_ignore_ascii_case("$Deleted")
        && parts.next().is_some()
}

/// Opens a Windows directory handle without dereferencing reparse points and without sharing
/// `FILE_SHARE_DELETE` so the directory cannot be renamed or replaced with a junction while held.
///
/// # Errors
///
/// Returns [`CoreError::FileNotFound`] when missing, [`CoreError::InvalidRelativeVaultPath`] when
/// `path` is a reparse point or non-directory, or [`CoreError::Io`] on underlying I/O failure.
#[cfg(windows)]
pub(crate) fn open_pinned_non_reparse_directory(path: &Path) -> Result<File, CoreError> {
    let mut options = OpenOptions::new();
    options
        .access_mode(WINDOWS_FILE_LIST_DIRECTORY)
        .share_mode(WINDOWS_FILE_SHARE_READ_WRITE)
        .custom_flags(WINDOWS_FILE_FLAG_BACKUP_SEMANTICS | WINDOWS_FILE_FLAG_OPEN_REPARSE_POINT);
    let directory = match retry_windows_transient_io(|| options.open(path)) {
        Ok(file) => file,
        Err(error) if error.kind() == ErrorKind::NotFound => return Err(CoreError::FileNotFound),
        Err(error) => return Err(CoreError::Io(error)),
    };
    let metadata = retry_windows_transient_io(|| directory.metadata())?;
    if is_symlink_or_reparse_point(&metadata) || !metadata.is_dir() {
        return Err(CoreError::InvalidRelativeVaultPath);
    }
    Ok(directory)
}

/// Opens `path` for appending (atomically creating a brand-new file if absent) with platform
/// no-follow and non-blocking flags (`O_NOFOLLOW | O_NONBLOCK` on Unix,
/// `FILE_FLAG_OPEN_REPARSE_POINT` on Windows), verifying regular-file status and Unix `(dev, ino)`
/// identity stability against `symlink_metadata`.
///
/// # Errors
///
/// Returns [`CoreError::Io`] with [`ErrorKind::InvalidInput`] when `path` is a symlink, reparse
/// point, directory, FIFO/special file, or changed identity across open, or the underlying I/O error.
pub(crate) fn open_regular_file_append_nofollow(path: &Path) -> Result<File, CoreError> {
    for attempt in 0..MAX_APPEND_OPEN_ATTEMPTS {
        let mut create_options = OpenOptions::new();
        create_options.write(true).append(true).create_new(true);
        apply_nofollow_open_flags(&mut create_options);

        match create_options.open(path) {
            Ok(file) => {
                let open_metadata = file.metadata()?;
                if is_symlink_or_reparse_point(&open_metadata) || !open_metadata.is_file() {
                    return Err(invalid_regular_file_error());
                }
                return Ok(file);
            }
            Err(error) if error.kind() == ErrorKind::AlreadyExists => {}
            Err(error) => return Err(map_nofollow_open_error(error)),
        }

        let link_metadata = match fs::symlink_metadata(path) {
            Ok(metadata) => metadata,
            Err(error)
                if error.kind() == ErrorKind::NotFound
                    && attempt + 1 < MAX_APPEND_OPEN_ATTEMPTS =>
            {
                continue;
            }
            Err(error) => return Err(CoreError::Io(error)),
        };
        verify_link_metadata_is_regular_file(&link_metadata)?;

        let mut append_options = OpenOptions::new();
        append_options.append(true);
        apply_nofollow_open_flags(&mut append_options);

        let file = match append_options.open(path) {
            Ok(file) => file,
            Err(error)
                if error.kind() == ErrorKind::NotFound
                    && attempt + 1 < MAX_APPEND_OPEN_ATTEMPTS =>
            {
                continue;
            }
            Err(error) => return Err(map_nofollow_open_error(error)),
        };
        let open_metadata = file.metadata()?;
        verify_opened_regular_file(&link_metadata, &open_metadata)?;
        return Ok(file);
    }

    Err(CoreError::Io(IoError::new(
        ErrorKind::NotFound,
        "Target regular file vanished during append open.",
    )))
}

/// Opens `path` read-only with platform no-follow/non-blocking flags (`O_NOFOLLOW | O_NONBLOCK`
/// on Unix, `FILE_FLAG_OPEN_REPARSE_POINT` on Windows) and verifies regular-file status and
/// Unix `(dev, ino)` identity stability against `symlink_metadata`.
///
/// # Errors
///
/// Returns [`CoreError::Io`] with [`ErrorKind::InvalidInput`] when `path` is a symlink, reparse
/// point, directory, FIFO/special file, or changed identity across open, or the underlying I/O error.
pub(crate) fn open_regular_file_nofollow(path: &Path) -> Result<(File, Metadata), CoreError> {
    match open_regular_file_nofollow_retrying_within_limit(path, usize::MAX)? {
        Ok(opened) => Ok(opened),
        Err(_) => Err(invalid_regular_file_error()),
    }
}

/// Opens `path` read-only with platform no-follow/non-blocking flags, rejecting symlinks,
/// reparse points, and special files immediately while distinguishing concurrent regular-file
/// atomic replacement ([`OpenRegularFileOutcome::IdentityChanged`]) from security rejections.
///
/// # Errors
///
/// Returns [`CoreError::Io`] with [`ErrorKind::InvalidInput`] when `path` is a symlink, reparse
/// point, directory, or FIFO/special file, or the underlying I/O error.
pub(crate) fn open_regular_file_nofollow_checked(
    path: &Path,
    expected_metadata: &Metadata,
) -> Result<OpenRegularFileOutcome, CoreError> {
    verify_link_metadata_is_regular_file(expected_metadata)?;
    let mut options = OpenOptions::new();
    options.read(true);
    apply_nofollow_open_flags(&mut options);

    let file =
        retry_windows_transient_io(|| options.open(path)).map_err(map_nofollow_open_error)?;
    let open_metadata = file.metadata()?;
    if is_symlink_or_reparse_point(&open_metadata) || !open_metadata.is_file() {
        return Err(invalid_regular_file_error());
    }
    if FileIdentity::from_metadata(expected_metadata) != FileIdentity::from_metadata(&open_metadata)
    {
        return Ok(OpenRegularFileOutcome::IdentityChanged);
    }
    Ok(OpenRegularFileOutcome::Opened(file, open_metadata))
}

/// Yields briefly for early concurrent-rename retries and sleeps 1 ms under sustained contention
/// so writers complete atomic renames without exhausting the bounded retry budget.
pub(crate) fn pause_between_concurrent_rename_retries(attempt: usize) {
    if attempt < CONCURRENT_RENAME_YIELD_ATTEMPTS {
        thread::yield_now();
    } else {
        thread::sleep(Duration::from_millis(CONCURRENT_RENAME_SLEEP_MS));
    }
}

/// Reads at most `max_bytes` from an already-opened regular file enforcing post-open size and
/// streaming `Read::take(max_bytes + 1)` bounds.
///
/// # Errors
///
/// Returns `too_large_error` when the file exceeds `max_bytes`, or [`CoreError::Io`] on read failure.
pub(crate) fn read_opened_regular_file_bounded<F>(
    file: File,
    open_metadata: &Metadata,
    max_bytes: usize,
    too_large_error: F,
) -> Result<Vec<u8>, CoreError>
where
    F: FnOnce(usize, usize) -> CoreError,
{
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

/// Reads up to `max_length` bytes starting at `start` from an already-opened regular file.
///
/// # Errors
///
/// Returns [`CoreError::Io`] when seeking or reading fails.
pub(crate) fn read_opened_regular_file_range(
    file: &mut File,
    start: u64,
    max_length: usize,
) -> Result<Vec<u8>, CoreError> {
    file.seek(SeekFrom::Start(start))?;
    let max_length_u64 = u64::try_from(max_length).unwrap_or(u64::MAX);
    let mut bytes = Vec::with_capacity(max_length.min(64 * 1024));
    file.take(max_length_u64).read_to_end(&mut bytes)?;
    Ok(bytes)
}

/// Reads at most `max_bytes` from a non-symlink regular file with no-follow/non-blocking open,
/// pre-open, post-open, and streaming `Read::take(max_bytes + 1)` enforcement against TOCTOU
/// symlink swaps, FIFOs, and size growth.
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
    let (file, open_metadata) =
        match open_regular_file_nofollow_retrying_within_limit(path, max_bytes)? {
            Ok(opened) => opened,
            Err(oversized) => return Err(too_large_error(oversized, max_bytes)),
        };
    read_opened_regular_file_bounded(file, &open_metadata, max_bytes, too_large_error)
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

/// Executes `op`, retrying brief Windows sharing or access violations (`ERROR_ACCESS_DENIED`,
/// `ERROR_SHARING_VIOLATION`) caused by concurrent atomic renames or antivirus scanners.
///
/// On non-Windows platforms this executes `op` once with zero overhead.
///
/// # Errors
///
/// Returns the underlying [`IoError`] when `op` fails with a non-retryable error or exhausts retries.
pub(crate) fn retry_windows_transient_io<T, F>(op: F) -> Result<T, IoError>
where
    F: FnMut() -> Result<T, IoError>,
{
    #[cfg(windows)]
    {
        retry_windows_transient_io_impl(WINDOWS_TRANSIENT_IO_MAX_ATTEMPTS, op, |attempt| {
            if attempt < CONCURRENT_RENAME_YIELD_ATTEMPTS {
                thread::yield_now();
            } else {
                thread::sleep(Duration::from_millis(WINDOWS_TRANSIENT_IO_SLEEP_MS));
            }
        })
    }
    #[cfg(not(windows))]
    {
        let mut op = op;
        op()
    }
}

/// Executes `work` on a capped `rayon` pool (`4` threads on Android, `2..=4` threads on desktop)
/// so parallel vault scans and indexing saturate `SQLite` without spawning dozens of idle worker
/// threads and per-thread allocator arenas on high-core hosts.
pub(crate) fn run_bounded_parallel<R: Send>(work: impl FnOnce() -> R + Send) -> R {
    static BOUNDED_POOL: OnceLock<Option<rayon::ThreadPool>> = OnceLock::new();
    let pool = BOUNDED_POOL.get_or_init(|| {
        let worker_threads = if cfg!(target_os = "android") {
            4
        } else {
            thread::available_parallelism()
                .map_or(4, NonZeroUsize::get)
                .clamp(2, 4)
        };
        rayon::ThreadPoolBuilder::new()
            .num_threads(worker_threads)
            .build()
            .ok()
    });
    match pool {
        Some(bounded) => bounded.install(work),
        None => work(),
    }
}

/// Compares two path segments case-insensitively without heap allocation, handling full Unicode
/// case folds (including BMP multi-form letters such as `ς`/`σ`/`Σ`, `ſ`/`S`, `µ`/`Μ`, and
/// length-changing folds such as `ß`/`SS`).
#[must_use]
pub(crate) fn segments_eq_case_insensitive(left: &str, right: &str) -> bool {
    if left.eq_ignore_ascii_case(right) {
        return true;
    }
    let left_folded = left
        .chars()
        .flat_map(char::to_lowercase)
        .flat_map(char::to_uppercase)
        .flat_map(char::to_lowercase);
    let right_folded = right
        .chars()
        .flat_map(char::to_lowercase)
        .flat_map(char::to_uppercase)
        .flat_map(char::to_lowercase);
    left_folded.eq(right_folded)
}

/// Strips `prefix` from `path` on path-segment boundaries, optionally folding Unicode case and
/// normalizing `/` vs `\` separators and Windows verbatim prefixes for case-insensitive filesystems.
#[must_use]
pub(crate) fn strip_path_prefix_with_case(
    path: &Path,
    prefix: &Path,
    ignore_case: bool,
) -> Option<PathBuf> {
    if !ignore_case {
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
        .all(|(expected, actual)| segments_eq_case_insensitive(expected, actual));
    if !prefix_matches {
        return None;
    }
    let mut suffix = PathBuf::new();
    for segment in &path_segments[prefix_segments.len()..] {
        suffix.push(segment);
    }
    Some(suffix)
}

/// Verifies that `path` exists on disk as a real directory and is neither a symbolic link nor
/// a Windows reparse point.
///
/// # Errors
///
/// Returns [`CoreError::Io`] with [`ErrorKind::InvalidInput`] when `path` is a symlink, reparse
/// point, or non-directory, or the underlying I/O error if `path` is missing or unreadable.
pub(crate) fn verify_existing_non_symlink_directory(
    path: &Path,
    message: &str,
) -> Result<(), CoreError> {
    let normalized = normalize_directory_inspection_path(path);
    let metadata = fs::symlink_metadata(&normalized)?;
    verify_directory_metadata(&metadata, message)
}

/// Verifies that the regular file at `target_path` still matches `expected` immediately prior to
/// committing a write, rename, or delete while enforcing `max_bytes`.
///
/// # Errors
///
/// Returns [`CoreError::RevisionConflict`] when `target_path` is missing or its current SHA-256
/// digest differs from `expected`, `too_large_error` when `target_path` exceeds `max_bytes`, or
/// [`CoreError::Io`] on symlink/special-file/read errors.
pub(crate) fn verify_expected_file_revision<F>(
    target_path: &Path,
    target_relative: &str,
    expected: &Revision,
    max_bytes: usize,
    too_large_error: F,
) -> Result<(), CoreError>
where
    F: FnOnce(usize, usize) -> CoreError,
{
    let current = hash_regular_file_bounded_revision(target_path, max_bytes, too_large_error)?;
    match current {
        Some(ref current_revision) if current_revision == expected => Ok(()),
        other => Err(CoreError::RevisionConflict {
            current_revision: other.map(Revision::into_string),
            expected_revision: expected.as_str().to_owned(),
            target: target_relative.to_owned(),
        }),
    }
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
    commit_staged_new_file_with_linker(&temp_path, target_path, cfg!(windows), |source, target| {
        fs::hard_link(source, target)
    })
}

/// Writes raw `bytes` atomically to `target_path` via an exclusively created (`create_new`)
/// sibling temporary file and atomic rename without calling `sync_all`.
///
/// Reserved strictly for disposable local caches and local version history where atomic
/// same-directory replacement (zero partial/torn reads) is required without per-save `fsync`
/// latency. Durable Single-Source-of-Truth `.nom` documents, settings, and sync stores must use
/// [`write_bytes_atomically`] or [`write_bytes_atomically_checked`].
///
/// # Errors
///
/// Returns `missing_parent_error` when `target_path` has no parent directory, or [`CoreError::Io`]
/// when creating, writing, or renaming the temporary file fails.
pub(crate) fn write_bytes_atomically_no_sync(
    target_path: &Path,
    temp_prefix: &str,
    temp_suffix: &str,
    bytes: &[u8],
    create_parent_dirs: bool,
    missing_parent_error: CoreError,
) -> Result<(), CoreError> {
    let temp_path = stage_sibling_temp_file_with_sync(
        target_path,
        temp_prefix,
        temp_suffix,
        bytes,
        create_parent_dirs,
        missing_parent_error,
        false,
    )?;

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

/// Applies platform no-follow and non-blocking flags to `options`.
fn apply_nofollow_open_flags(options: &mut OpenOptions) {
    #[cfg(unix)]
    if UNIX_OPEN_NOFOLLOW_NONBLOCK != 0 {
        options.custom_flags(UNIX_OPEN_NOFOLLOW_NONBLOCK);
    }
    #[cfg(windows)]
    options.custom_flags(WINDOWS_FILE_FLAG_OPEN_REPARSE_POINT);
}

/// Core retry loop backing [`canonicalize_contained_regular_file_retrying`].
fn canonicalize_contained_regular_file_impl<I, M, S, C, V, P>(
    path: &Path,
    max_attempts: usize,
    mut stat_path: S,
    mut canonicalize_path: C,
    mut is_contained: V,
    mut pause: P,
) -> Result<(PathBuf, M), CoreError>
where
    I: Copy + Eq,
    S: FnMut(&Path) -> Result<(RegularFileProbe<I>, M), IoError>,
    C: FnMut(&Path) -> Result<PathBuf, IoError>,
    V: FnMut(&Path) -> bool,
    P: FnMut(usize),
{
    let total_attempts = max_attempts.max(1);
    for attempt in 0..total_attempts {
        let pre_probe = probe_regular_file_for_retry(&mut stat_path, path)?;

        let canonical_target = match canonicalize_path(path) {
            Ok(canonical) => canonical,
            Err(error) if error.kind() == ErrorKind::NotFound => {
                let _ = probe_regular_file_for_retry(&mut stat_path, path)?;
                if attempt + 1 < total_attempts {
                    pause(attempt);
                    continue;
                }
                return Err(CoreError::InvalidRelativeVaultPath);
            }
            Err(error) => return Err(CoreError::Io(error)),
        };

        if !is_contained(&canonical_target) {
            let recheck_probe = probe_regular_file_for_retry(&mut stat_path, path)?;
            let concurrent_replace = recheck_probe.identity != pre_probe.identity
                || is_windows_ntfs_deleted_path(&canonical_target);
            if concurrent_replace && attempt + 1 < total_attempts {
                pause(attempt);
                continue;
            }
            return Err(CoreError::InvalidRelativeVaultPath);
        }

        match stat_path(&canonical_target) {
            Ok((post_probe, post_metadata)) => {
                if !post_probe.is_regular_non_symlink {
                    return Err(CoreError::InvalidRelativeVaultPath);
                }
                return Ok((canonical_target, post_metadata));
            }
            Err(error) if error.kind() == ErrorKind::NotFound => {
                let _ = probe_regular_file_for_retry(&mut stat_path, path)?;
                if attempt + 1 < total_attempts {
                    pause(attempt);
                    continue;
                }
                return Err(CoreError::InvalidRelativeVaultPath);
            }
            Err(error) => return Err(CoreError::Io(error)),
        }
    }
    Err(CoreError::InvalidRelativeVaultPath)
}

/// Commits an already-staged sibling temporary file to a brand-new `target_path`, falling back
/// from `link_fn` to absence verification + atomic rename when hard links are unsupported.
fn commit_staged_new_file_with_linker<L>(
    temp_path: &Path,
    target_path: &Path,
    is_windows: bool,
    link_fn: L,
) -> Result<(), CoreError>
where
    L: FnOnce(&Path, &Path) -> Result<(), IoError>,
{
    match link_fn(temp_path, target_path) {
        Ok(()) => {
            let _ = fs::remove_file(temp_path);
            return Ok(());
        }
        Err(error) if error.kind() == ErrorKind::AlreadyExists => {
            let _ = fs::remove_file(temp_path);
            return Err(CoreError::TargetPathExists);
        }
        Err(error) if is_hard_link_unsupported_error_for_platform(&error, is_windows) => {}
        Err(error) => {
            let _ = fs::remove_file(temp_path);
            return Err(CoreError::Io(error));
        }
    }

    match fs::symlink_metadata(target_path) {
        Ok(_) => {
            let _ = fs::remove_file(temp_path);
            return Err(CoreError::TargetPathExists);
        }
        Err(error) if error.kind() == ErrorKind::NotFound => {}
        Err(error) => {
            let _ = fs::remove_file(temp_path);
            return Err(CoreError::Io(error));
        }
    }

    if let Err(rename_error) = rename_with_retry(temp_path, target_path) {
        let _ = fs::remove_file(temp_path);
        return Err(CoreError::Io(rename_error));
    }
    Ok(())
}

/// Returns the standardized [`CoreError::Io`] error used when a target is not a regular non-symlink file.
fn invalid_regular_file_error() -> CoreError {
    CoreError::Io(IoError::new(
        ErrorKind::InvalidInput,
        "Target path must be a regular non-symlink file.",
    ))
}

/// Returns true when a `hard_link` error indicates the filesystem does not support hard links.
fn is_hard_link_unsupported_error_for_platform(error: &IoError, is_windows: bool) -> bool {
    if matches!(
        error.kind(),
        ErrorKind::Unsupported | ErrorKind::PermissionDenied
    ) {
        return true;
    }
    is_windows
        && matches!(
            error.raw_os_error(),
            Some(WINDOWS_ERROR_INVALID_FUNCTION | WINDOWS_ERROR_NOT_SUPPORTED)
        )
}

/// Returns true when an atomic rename I/O error reflects a transient Windows sharing or access lock.
#[cfg(any(test, windows))]
fn is_retryable_windows_rename_error(error: &IoError) -> bool {
    error.kind() == ErrorKind::PermissionDenied || matches!(error.raw_os_error(), Some(5 | 32))
}

/// Returns true when `error` indicates `open` rejected a symlink (`ELOOP`) or readerless FIFO (`ENXIO`).
fn is_symlink_or_special_open_error(error: &IoError) -> bool {
    #[cfg(any(target_os = "linux", target_os = "android", target_vendor = "apple"))]
    {
        matches!(
            error.raw_os_error(),
            Some(UNIX_ERRNO_ELOOP | UNIX_ERRNO_ENXIO)
        )
    }
    #[cfg(not(any(target_os = "linux", target_os = "android", target_vendor = "apple")))]
    {
        let _ = error;
        false
    }
}

/// Returns true when `raw` targets the Win32 device namespace (`\\.\...`, `//./...`, mixed)
/// or a bare verbatim/device prefix (`\\.`/`\\?`).
fn is_windows_device_namespace_or_bare_verbatim(raw: &str) -> bool {
    matches!(
        raw.as_bytes(),
        [b'\\' | b'/', b'\\' | b'/', b'.' | b'?']
            | [b'\\' | b'/', b'\\' | b'/', b'.', b'\\' | b'/', ..]
    )
}

/// Maps `O_NOFOLLOW`/`O_NONBLOCK` symlink and special-file errors to [`ErrorKind::InvalidInput`].
fn map_nofollow_open_error(error: IoError) -> CoreError {
    if is_symlink_or_special_open_error(&error) {
        return invalid_regular_file_error();
    }
    CoreError::Io(error)
}

/// Strips trailing separators and trailing `.` components so `symlink_metadata` inspects the
/// directory entry itself instead of dereferencing a symbolic link on POSIX platforms.
fn normalize_directory_inspection_path(path: &Path) -> PathBuf {
    let normalized: PathBuf = path.components().collect();
    if normalized.as_os_str().is_empty() {
        return path.to_path_buf();
    }
    normalized
}

/// Opens `path` read-only with platform no-follow/non-blocking flags, enforcing `max_bytes`
/// before open and retrying boundedly only when a concurrent atomic save replaces one regular
/// file with another.
fn open_regular_file_nofollow_retrying_within_limit(
    path: &Path,
    max_bytes: usize,
) -> Result<Result<(File, Metadata), usize>, CoreError> {
    for attempt in 0..MAX_CONCURRENT_RENAME_OPEN_ATTEMPTS {
        let link_metadata = retry_windows_transient_io(|| fs::symlink_metadata(path))?;
        verify_link_metadata_is_regular_file(&link_metadata)?;
        let pre_open_length = usize::try_from(link_metadata.len()).unwrap_or(usize::MAX);
        if pre_open_length > max_bytes {
            return Ok(Err(pre_open_length));
        }
        match open_regular_file_nofollow_checked(path, &link_metadata)? {
            OpenRegularFileOutcome::Opened(file, open_metadata) => {
                return Ok(Ok((file, open_metadata)));
            }
            OpenRegularFileOutcome::IdentityChanged => {
                if attempt + 1 < MAX_CONCURRENT_RENAME_OPEN_ATTEMPTS {
                    pause_between_concurrent_rename_retries(attempt);
                }
            }
        }
    }
    Err(invalid_regular_file_error())
}

/// Probes `path` via `stat_path`, mapping `NotFound` to [`CoreError::FileNotFound`] and rejecting
/// symlinks, reparse points, and non-regular files immediately with
/// [`CoreError::InvalidRelativeVaultPath`].
fn probe_regular_file_for_retry<I, M, S>(
    stat_path: &mut S,
    path: &Path,
) -> Result<RegularFileProbe<I>, CoreError>
where
    S: FnMut(&Path) -> Result<(RegularFileProbe<I>, M), IoError>,
{
    let (probe, _) = match stat_path(path) {
        Ok(result) => result,
        Err(error) if error.kind() == ErrorKind::NotFound => {
            return Err(CoreError::FileNotFound);
        }
        Err(error) => return Err(CoreError::Io(error)),
    };
    if !probe.is_regular_non_symlink {
        return Err(CoreError::InvalidRelativeVaultPath);
    }
    Ok(probe)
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

/// Executes `op` with bounded retries on retryable Windows sharing or access violations.
#[cfg(any(test, windows))]
fn retry_windows_transient_io_impl<T, F, B>(
    max_attempts: usize,
    mut op: F,
    mut backoff: B,
) -> Result<T, IoError>
where
    F: FnMut() -> Result<T, IoError>,
    B: FnMut(usize),
{
    let total_attempts = max_attempts.max(1);
    for attempt in 0..total_attempts {
        match op() {
            Ok(value) => return Ok(value),
            Err(error)
                if attempt + 1 < total_attempts && is_retryable_windows_rename_error(&error) =>
            {
                backoff(attempt);
            }
            Err(error) => return Err(error),
        }
    }
    Err(IoError::new(
        ErrorKind::PermissionDenied,
        "Transient Windows I/O retries exhausted.",
    ))
}

/// Splits `raw` into its root classification and normalized non-empty path segments.
fn split_comparable_path_segments(raw: &str) -> (PathPrefixRoot, Vec<&str>) {
    let (root, body) = if let Some(verbatim_rest) = strip_windows_verbatim_prefix(raw) {
        if let Some(unc_tail) = strip_windows_verbatim_unc_prefix(verbatim_rest) {
            (PathPrefixRoot::Unc, unc_tail)
        } else if starts_with_windows_drive_root(verbatim_rest) {
            (PathPrefixRoot::WindowsDriveRoot, verbatim_rest)
        } else {
            (PathPrefixRoot::WindowsVerbatimOther, verbatim_rest)
        }
    } else if is_windows_device_namespace_or_bare_verbatim(raw) {
        (
            PathPrefixRoot::WindowsDeviceNamespace,
            raw.get(2..).unwrap_or(""),
        )
    } else if let Some(unc_tail) = raw.strip_prefix(r"\\") {
        (PathPrefixRoot::Unc, unc_tail)
    } else if let Some(unc_tail) = raw.strip_prefix("//").filter(|tail| !tail.starts_with('/')) {
        (PathPrefixRoot::Unc, unc_tail)
    } else if starts_with_windows_drive_root(raw) {
        (PathPrefixRoot::WindowsDriveRoot, raw)
    } else if starts_with_windows_drive_relative(raw) {
        (PathPrefixRoot::WindowsDriveRelative, raw)
    } else if let Some(root_relative_tail) = raw.strip_prefix('\\') {
        (PathPrefixRoot::WindowsRootRelative, root_relative_tail)
    } else if raw.starts_with('/') {
        (PathPrefixRoot::Posix, raw)
    } else {
        (PathPrefixRoot::Relative, raw)
    };

    let segments = match root {
        PathPrefixRoot::Posix => body
            .split('/')
            .filter(|segment| !segment.is_empty() && *segment != ".")
            .collect(),
        PathPrefixRoot::Relative => {
            #[cfg(windows)]
            {
                body.split(['/', '\\'])
                    .filter(|segment| !segment.is_empty() && *segment != ".")
                    .collect()
            }
            #[cfg(not(windows))]
            {
                body.split('/')
                    .filter(|segment| !segment.is_empty() && *segment != ".")
                    .collect()
            }
        }
        PathPrefixRoot::WindowsDriveRoot | PathPrefixRoot::WindowsRootRelative => body
            .split(['/', '\\'])
            .filter(|segment| !segment.is_empty() && *segment != ".")
            .collect(),
        PathPrefixRoot::WindowsDriveRelative => {
            let mut collected = Vec::new();
            if let (Some(drive), Some(tail)) = (body.get(..2), body.get(2..)) {
                collected.push(drive);
                collected.extend(
                    tail.split(['/', '\\'])
                        .filter(|segment| !segment.is_empty() && *segment != "."),
                );
            }
            collected
        }
        PathPrefixRoot::Unc => {
            let mut collected = Vec::new();
            for segment in body.split(['/', '\\']) {
                if segment.is_empty() {
                    continue;
                }
                if collected.len() >= 2 && segment == "." {
                    continue;
                }
                collected.push(segment);
            }
            collected
        }
        PathPrefixRoot::WindowsDeviceNamespace | PathPrefixRoot::WindowsVerbatimOther => body
            .split(['/', '\\'])
            .filter(|segment| !segment.is_empty())
            .collect(),
    };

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
    stage_sibling_temp_file_with_sync(
        target_path,
        temp_prefix,
        temp_suffix,
        bytes,
        create_parent_dirs,
        missing_parent_error,
        true,
    )
}

/// Stages `bytes` into an exclusively created (`create_new`) sibling temporary file, calling
/// `sync_all` only when `sync_file` is true.
fn stage_sibling_temp_file_with_sync(
    target_path: &Path,
    temp_prefix: &str,
    temp_suffix: &str,
    bytes: &[u8],
    create_parent_dirs: bool,
    missing_parent_error: CoreError,
    sync_file: bool,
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
    let write_result = if sync_file {
        temp_file
            .write_all(bytes)
            .and_then(|()| temp_file.sync_all())
    } else {
        temp_file.write_all(bytes)
    };
    if let Err(write_error) = write_result {
        drop(temp_file);
        let _ = fs::remove_file(&temp_path);
        return Err(CoreError::Io(write_error));
    }
    drop(temp_file);
    Ok(temp_path)
}

/// Returns true when `raw` begins with a Windows drive-relative prefix (`C:` or `C:rel`).
fn starts_with_windows_drive_relative(raw: &str) -> bool {
    matches!(
        raw.as_bytes(),
        [drive, b':', ..] if drive.is_ascii_alphabetic()
    ) && !starts_with_windows_drive_root(raw)
}

/// Returns true when `raw` begins with a Windows drive-root prefix (`C:\` or `C:/`).
fn starts_with_windows_drive_root(raw: &str) -> bool {
    matches!(
        raw.as_bytes(),
        [drive, b':', b'\\' | b'/', ..] if drive.is_ascii_alphabetic()
    )
}

/// Strips a Windows verbatim prefix (`\\?\`, `//?/`, or mixed-slash equivalents).
fn strip_windows_verbatim_prefix(raw: &str) -> Option<&str> {
    match raw.as_bytes() {
        [b'\\' | b'/', b'\\' | b'/', b'?', b'\\' | b'/', ..] => raw.get(4..),
        _ => None,
    }
}

/// Strips an ASCII case-insensitive `UNC\` or `UNC/` prefix following a Windows verbatim root.
fn strip_windows_verbatim_unc_prefix(verbatim_rest: &str) -> Option<&str> {
    let bytes = verbatim_rest.as_bytes();
    if bytes.len() >= 4
        && bytes
            .get(..3)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case(b"UNC"))
        && matches!(bytes.get(3), Some(b'\\' | b'/'))
    {
        verbatim_rest.get(4..)
    } else {
        None
    }
}

/// Verifies an enclosing ancestor directory (such as `<app_local_data_dir>` or `<vault_root>`)
/// is a real non-symlink, non-reparse directory, creating it only when `allow_create` is `true`.
fn ensure_ancestor_dir_ready(
    directory: &Path,
    allow_create: bool,
    message: &str,
) -> Result<bool, CoreError> {
    let normalized = normalize_directory_inspection_path(directory);
    match retry_windows_transient_io(|| fs::symlink_metadata(&normalized)) {
        Ok(metadata) => {
            verify_directory_metadata(&metadata, message)?;
            Ok(true)
        }
        Err(error) if error.kind() == ErrorKind::NotFound => {
            if !allow_create {
                return Ok(false);
            }
            fs::create_dir_all(&normalized)?;
            let metadata = retry_windows_transient_io(|| fs::symlink_metadata(&normalized))?;
            verify_directory_metadata(&metadata, message)?;
            Ok(true)
        }
        Err(error) => Err(CoreError::Io(error)),
    }
}

/// Verifies `child` resolves to an immediate direct child of `parent` with exact single-segment
/// `Component::Normal` parity after canonicalization (rejecting escapes and sibling redirects).
fn verify_canonical_child_containment(
    parent: &Path,
    child: &Path,
    message: &str,
) -> Result<(), CoreError> {
    let expected_name = child
        .file_name()
        .ok_or_else(|| CoreError::Io(IoError::new(ErrorKind::InvalidInput, message)))?;
    let canonical_parent = retry_windows_transient_io(|| fs::canonicalize(parent))?;
    let canonical_child = retry_windows_transient_io(|| fs::canonicalize(child))?;
    let Some(relative) =
        strip_path_prefix_with_case(&canonical_child, &canonical_parent, cfg!(windows))
    else {
        return Err(CoreError::Io(IoError::new(
            ErrorKind::InvalidInput,
            message,
        )));
    };
    let mut components = relative.components();
    let matches_single_child = match (components.next(), components.next()) {
        (Some(Component::Normal(actual_name)), None) => {
            if cfg!(windows) {
                match (actual_name.to_str(), expected_name.to_str()) {
                    (Some(actual), Some(expected)) => {
                        segments_eq_case_insensitive(actual, expected)
                    }
                    _ => actual_name == expected_name,
                }
            } else {
                actual_name == expected_name
            }
        }
        _ => false,
    };
    if !matches_single_child {
        return Err(CoreError::Io(IoError::new(
            ErrorKind::InvalidInput,
            message,
        )));
    }
    Ok(())
}

/// Verifies that `metadata` belongs to a real directory and neither a symlink nor reparse point.
fn verify_directory_metadata(metadata: &Metadata, message: &str) -> Result<(), CoreError> {
    if is_symlink_or_reparse_point(metadata) || !metadata.is_dir() {
        return Err(CoreError::Io(IoError::new(
            ErrorKind::InvalidInput,
            message,
        )));
    }
    Ok(())
}

/// Verifies that pre-open `symlink_metadata` belongs to a regular non-symlink, non-reparse file.
fn verify_link_metadata_is_regular_file(link_metadata: &Metadata) -> Result<(), CoreError> {
    if is_symlink_or_reparse_point(link_metadata) || !link_metadata.file_type().is_file() {
        return Err(invalid_regular_file_error());
    }
    Ok(())
}

/// Verifies post-open handle metadata is a regular non-reparse file matching pre-open Unix identity.
fn verify_opened_regular_file(
    link_metadata: &Metadata,
    open_metadata: &Metadata,
) -> Result<(), CoreError> {
    if is_symlink_or_reparse_point(open_metadata) || !open_metadata.is_file() {
        return Err(invalid_regular_file_error());
    }
    #[cfg(unix)]
    if link_metadata.dev() != open_metadata.dev() || link_metadata.ino() != open_metadata.ino() {
        return Err(invalid_regular_file_error());
    }
    #[cfg(not(unix))]
    let _ = link_metadata;
    Ok(())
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

        let rev1 = hash_regular_file_bounded_revision(&file_path, 1024, |length, max_length| {
            CoreError::NomFileTooLarge { length, max_length }
        })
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
                verify_expected_file_revision(
                    target,
                    "doc.nom",
                    &rev1,
                    1024,
                    |length, max_length| CoreError::NomFileTooLarge { length, max_length },
                )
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

    #[cfg(unix)]
    #[test]
    fn read_regular_file_bounded_bytes_must_never_follow_concurrent_symlink_swap() {
        use std::sync::atomic::{AtomicBool, Ordering as AtomicOrdering};
        use std::sync::Arc;
        use std::thread;

        let directory = unique_temp_dir("toctou-symlink");
        let vault_directory = directory.join("vault");
        fs::create_dir_all(&vault_directory).expect("create vault dir");
        let outside_secret = directory.join("outside-secret.txt");
        fs::write(&outside_secret, b"OUTSIDE-SECRET").expect("write outside secret");

        let target = vault_directory.join("note.txt");
        let staged_regular = vault_directory.join(".stage-regular");
        let staged_link = vault_directory.join(".stage-link");
        fs::write(&target, b"VAULT-OK").expect("write initial file");

        let stop = Arc::new(AtomicBool::new(false));
        let stop_swap = Arc::clone(&stop);
        let target_swap = target.clone();
        let outside_swap = outside_secret.clone();
        let swapper = thread::spawn(move || {
            while !stop_swap.load(AtomicOrdering::Relaxed) {
                let _ = fs::remove_file(&staged_link);
                let _ = std::os::unix::fs::symlink(&outside_swap, &staged_link);
                let _ = fs::rename(&staged_link, &target_swap);

                let _ = fs::write(&staged_regular, b"VAULT-OK");
                let _ = fs::rename(&staged_regular, &target_swap);
            }
        });

        let secret_revision = Revision::from_bytes(b"OUTSIDE-SECRET");
        let mut leaked_outside = false;
        for _ in 0..10_000 {
            if let Ok(bytes) =
                read_regular_file_bounded_bytes(&target, 1024, |length, max_length| {
                    CoreError::RawTextFileTooLarge { length, max_length }
                })
            {
                if bytes == b"OUTSIDE-SECRET" {
                    leaked_outside = true;
                    break;
                }
            }
            if let Ok(Some(revision)) =
                hash_regular_file_bounded_revision(&target, 1024, |length, max_length| {
                    CoreError::RawTextFileTooLarge { length, max_length }
                })
            {
                if revision == secret_revision {
                    leaked_outside = true;
                    break;
                }
            }
            if let Ok((mut file, _)) = open_regular_file_nofollow(&target) {
                if let Ok(range_bytes) = read_opened_regular_file_range(&mut file, 0, 1024) {
                    if range_bytes == b"OUTSIDE-SECRET" {
                        leaked_outside = true;
                        break;
                    }
                }
            }
        }
        stop.store(true, AtomicOrdering::Relaxed);
        swapper.join().expect("join swapper");
        let _ = fs::remove_dir_all(&directory);

        assert!(
            !leaked_outside,
            "fs_util readers and hashers must never follow a concurrently swapped symlink outside the vault"
        );
    }

    #[test]
    fn hash_regular_file_revision_rejects_oversized_sparse_files_without_unbounded_streaming() {
        let directory = unique_temp_dir("unbounded-hash-dos");
        fs::create_dir_all(&directory).expect("create temp dir");
        let oversized_path = directory.join("oversized.bin");
        let file = File::create(&oversized_path).expect("create sparse file");
        let max_bytes = crate::storage::files::MAX_VAULT_BINARY_BYTES;
        let oversized_length = (max_bytes as u64) * 2;
        file.set_len(oversized_length).expect("set sparse length");
        drop(file);

        let dummy_revision = Revision::from_bytes(b"dummy");
        let hash_result =
            hash_regular_file_bounded_revision(&oversized_path, max_bytes, |length, max_length| {
                CoreError::BinaryFileTooLarge { length, max_length }
            });
        let verify_result = verify_expected_file_revision(
            &oversized_path,
            "oversized.bin",
            &dummy_revision,
            max_bytes,
            |length, max_length| CoreError::BinaryFileTooLarge { length, max_length },
        );
        let _ = fs::remove_dir_all(&directory);
        assert!(
            matches!(
                hash_result,
                Err(CoreError::BinaryFileTooLarge {
                    max_length,
                    ..
                }) if max_length == max_bytes
            ),
            "expected BinaryFileTooLarge instead of unbounded streaming hash of oversized sparse file"
        );
        assert!(
            matches!(
                verify_result,
                Err(CoreError::BinaryFileTooLarge {
                    max_length,
                    ..
                }) if max_length == max_bytes
            ),
            "expected BinaryFileTooLarge from verify_expected_file_revision on oversized sparse file"
        );
    }

    #[cfg(unix)]
    #[test]
    fn open_regular_file_nofollow_rejects_fifo_and_concurrent_fifo_swap_without_blocking() {
        use std::process::Command;
        use std::sync::atomic::{AtomicBool, Ordering as AtomicOrdering};
        use std::sync::Arc;
        use std::thread;

        let directory = unique_temp_dir("toctou-fifo");
        fs::create_dir_all(&directory).expect("create temp dir");
        let direct_fifo = directory.join("direct.fifo");
        let mkfifo_status = Command::new("mkfifo").arg(&direct_fifo).status();
        let Ok(status) = mkfifo_status else {
            let _ = fs::remove_dir_all(&directory);
            return;
        };
        if !status.success() {
            let _ = fs::remove_dir_all(&directory);
            return;
        }

        // Direct FIFO open must fail immediately with InvalidInput without blocking for a writer.
        assert!(matches!(
            open_regular_file_nofollow(&direct_fifo),
            Err(CoreError::Io(ref error)) if error.kind() == ErrorKind::InvalidInput
        ));
        assert!(matches!(
            read_regular_file_bounded_bytes(&direct_fifo, 1024, |length, max_length| {
                CoreError::RawTextFileTooLarge { length, max_length }
            }),
            Err(CoreError::Io(ref error)) if error.kind() == ErrorKind::InvalidInput
        ));
        assert!(matches!(
            hash_regular_file_bounded_revision(&direct_fifo, 1024, |length, max_length| {
                CoreError::RawTextFileTooLarge { length, max_length }
            }),
            Err(CoreError::Io(ref error)) if error.kind() == ErrorKind::InvalidInput
        ));
        assert!(matches!(
            open_regular_file_nofollow(&direct_fifo)
                .and_then(|(mut file, _)| read_opened_regular_file_range(&mut file, 0, 1024)),
            Err(CoreError::Io(ref error)) if error.kind() == ErrorKind::InvalidInput
        ));

        // Concurrent regular-file <-> FIFO swap must never hang in open(2).
        let target = directory.join("race-target");
        let staged_regular = directory.join(".stage-regular");
        let staged_fifo = directory.join(".stage-fifo");
        fs::write(&target, b"VAULT-OK").expect("write initial target");

        let stop = Arc::new(AtomicBool::new(false));
        let stop_swap = Arc::clone(&stop);
        let target_swap = target.clone();
        let swapper = thread::spawn(move || {
            while !stop_swap.load(AtomicOrdering::Relaxed) {
                let _ = fs::remove_file(&staged_fifo);
                if Command::new("mkfifo")
                    .arg(&staged_fifo)
                    .status()
                    .is_ok_and(|exit| exit.success())
                {
                    let _ = fs::rename(&staged_fifo, &target_swap);
                }
                let _ = fs::write(&staged_regular, b"VAULT-OK");
                let _ = fs::rename(&staged_regular, &target_swap);
            }
        });

        for _ in 0..500 {
            let _ = read_regular_file_bounded_bytes(&target, 1024, |length, max_length| {
                CoreError::RawTextFileTooLarge { length, max_length }
            });
            let _ = hash_regular_file_bounded_revision(&target, 1024, |length, max_length| {
                CoreError::RawTextFileTooLarge { length, max_length }
            });
            let _ = open_regular_file_nofollow(&target)
                .and_then(|(mut file, _)| read_opened_regular_file_range(&mut file, 0, 1024));
        }
        stop.store(true, AtomicOrdering::Relaxed);
        swapper.join().expect("join fifo swapper");
        let _ = fs::remove_dir_all(&directory);
    }

    #[cfg(unix)]
    #[test]
    fn open_regular_file_nofollow_and_eloop_mapping_reject_symlinks_and_directories() {
        let directory = unique_temp_dir("nofollow-direct");
        fs::create_dir_all(&directory).expect("create temp dir");
        let regular_path = directory.join("regular.txt");
        fs::write(&regular_path, b"payload").expect("write regular file");

        let (file, metadata) =
            open_regular_file_nofollow(&regular_path).expect("regular file open must succeed");
        assert!(metadata.is_file());
        assert_eq!(metadata.len(), 7);
        drop(file);

        let symlink_path = directory.join("link.txt");
        std::os::unix::fs::symlink(&regular_path, &symlink_path).expect("create symlink");
        assert!(matches!(
            open_regular_file_nofollow(&symlink_path),
            Err(CoreError::Io(ref error)) if error.kind() == ErrorKind::InvalidInput
        ));
        assert!(matches!(
            open_regular_file_nofollow(&directory),
            Err(CoreError::Io(ref error)) if error.kind() == ErrorKind::InvalidInput
        ));

        #[cfg(any(target_os = "linux", target_os = "android", target_vendor = "apple"))]
        {
            let eloop_error = IoError::from_raw_os_error(UNIX_ERRNO_ELOOP);
            assert!(matches!(
                map_nofollow_open_error(eloop_error),
                CoreError::Io(ref error) if error.kind() == ErrorKind::InvalidInput
            ));
            let enxio_error = IoError::from_raw_os_error(UNIX_ERRNO_ENXIO);
            assert!(matches!(
                map_nofollow_open_error(enxio_error),
                CoreError::Io(ref error) if error.kind() == ErrorKind::InvalidInput
            ));
        }

        let _ = fs::remove_dir_all(&directory);
    }

    #[cfg(unix)]
    #[test]
    fn open_regular_file_append_nofollow_creates_appends_and_rejects_symlinks_dirs_and_fifos() {
        use std::process::Command;

        let directory = unique_temp_dir("append-nofollow");
        fs::create_dir_all(&directory).expect("create temp dir");

        let fresh_path = directory.join("fresh.log");
        let mut created =
            open_regular_file_append_nofollow(&fresh_path).expect("create fresh file");
        created.write_all(b"first\n").expect("write first line");
        drop(created);

        let mut reopened =
            open_regular_file_append_nofollow(&fresh_path).expect("reopen existing file");
        reopened.write_all(b"second\n").expect("write second line");
        drop(reopened);
        assert_eq!(
            fs::read_to_string(&fresh_path).expect("read appended file"),
            "first\nsecond\n"
        );

        let symlink_path = directory.join("link.log");
        std::os::unix::fs::symlink(&fresh_path, &symlink_path).expect("create symlink");
        assert!(matches!(
            open_regular_file_append_nofollow(&symlink_path),
            Err(CoreError::Io(ref error)) if error.kind() == ErrorKind::InvalidInput
        ));

        let dangling_link = directory.join("dangling.log");
        std::os::unix::fs::symlink(directory.join("missing.target"), &dangling_link)
            .expect("create dangling symlink");
        assert!(matches!(
            open_regular_file_append_nofollow(&dangling_link),
            Err(CoreError::Io(ref error)) if error.kind() == ErrorKind::InvalidInput
        ));

        assert!(matches!(
            open_regular_file_append_nofollow(&directory),
            Err(CoreError::Io(ref error)) if error.kind() == ErrorKind::InvalidInput
        ));

        let fifo_path = directory.join("append.fifo");
        if Command::new("mkfifo")
            .arg(&fifo_path)
            .status()
            .is_ok_and(|exit| exit.success())
        {
            assert!(matches!(
                open_regular_file_append_nofollow(&fifo_path),
                Err(CoreError::Io(ref error)) if error.kind() == ErrorKind::InvalidInput
            ));
        }

        let _ = fs::remove_dir_all(&directory);
    }

    #[test]
    fn ensure_non_symlink_directory_creates_dirs_and_rejects_files_and_symlinks() {
        let directory = unique_temp_dir("non-symlink-dir");
        fs::create_dir_all(&directory).expect("create root temp dir");

        let child_dir = directory.join("child");
        ensure_dir_not_symlinked(&child_dir, "must be non-symlink dir")
            .expect("missing directory is allowed by ensure_dir_not_symlinked");
        ensure_non_symlink_directory(&child_dir, "must be non-symlink dir")
            .expect("ensure_non_symlink_directory must create missing dir");
        assert!(child_dir.is_dir());
        ensure_non_symlink_directory(&child_dir, "must be non-symlink dir")
            .expect("idempotent on existing real directory");

        let regular_file = directory.join("not-a-dir");
        fs::write(&regular_file, b"data").expect("write regular file");
        assert!(matches!(
            ensure_dir_not_symlinked(&regular_file, "must be non-symlink dir"),
            Err(CoreError::Io(ref error)) if error.kind() == ErrorKind::InvalidInput
        ));
        assert!(matches!(
            ensure_non_symlink_directory(&regular_file, "must be non-symlink dir"),
            Err(CoreError::Io(ref error)) if error.kind() == ErrorKind::InvalidInput
        ));

        #[cfg(unix)]
        {
            let link_dir = directory.join("link-dir");
            std::os::unix::fs::symlink(&child_dir, &link_dir).expect("create dir symlink");
            assert!(matches!(
                ensure_dir_not_symlinked(&link_dir, "must be non-symlink dir"),
                Err(CoreError::Io(ref error)) if error.kind() == ErrorKind::InvalidInput
            ));
            assert!(matches!(
                ensure_non_symlink_directory(&link_dir, "must be non-symlink dir"),
                Err(CoreError::Io(ref error)) if error.kind() == ErrorKind::InvalidInput
            ));
        }

        let _ = fs::remove_dir_all(&directory);
    }

    #[cfg(unix)]
    #[test]
    fn ensure_non_symlink_directory_must_not_accept_concurrently_created_symlink() {
        use std::sync::atomic::{AtomicBool, Ordering as AtomicOrdering};
        use std::sync::Arc;
        use std::thread;

        let directory = unique_temp_dir("ensure-dir-toctou");
        let outside_directory = directory.join("outside");
        fs::create_dir_all(&outside_directory).expect("create outside directory");
        let target = directory.join("child");

        let stop = Arc::new(AtomicBool::new(false));
        let stop_swap = Arc::clone(&stop);
        let target_swap = target.clone();
        let outside_swap = outside_directory.clone();
        // Only toggles symlink creation/removal; `remove_file` returns EISDIR on a real directory
        // and cannot delete or alter a real directory created by `ensure_non_symlink_directory`.
        let swapper = thread::spawn(move || {
            while !stop_swap.load(AtomicOrdering::Relaxed) {
                let _ = fs::remove_file(&target_swap);
                let _ = std::os::unix::fs::symlink(&outside_swap, &target_swap);
            }
        });

        let mut bypassed = false;
        for _ in 0..20_000 {
            if ensure_non_symlink_directory(&target, "must be non-symlink dir").is_ok() {
                let valid_real_directory = fs::symlink_metadata(&target)
                    .is_ok_and(|metadata| !metadata.file_type().is_symlink() && metadata.is_dir());
                if !valid_real_directory {
                    bypassed = true;
                    break;
                }
                let _ = fs::remove_dir(&target);
            }
        }
        stop.store(true, AtomicOrdering::Relaxed);
        swapper.join().expect("join swapper");
        let _ = fs::remove_dir_all(&directory);

        assert!(
            !bypassed,
            "ensure_non_symlink_directory returned Ok(()) when target was a symlink or absent"
        );
    }

    #[cfg(unix)]
    #[test]
    fn ensure_dir_not_symlinked_and_non_symlink_dir_reject_trailing_slash_and_dot() {
        let directory = unique_temp_dir("trailing-slash-symlink");
        let outside_directory = directory.join("outside");
        fs::create_dir_all(&outside_directory).expect("create outside directory");
        let link_directory = directory.join("link-dir");
        std::os::unix::fs::symlink(&outside_directory, &link_directory)
            .expect("create symlink directory");

        let trailing_slash = PathBuf::from(format!("{}/", link_directory.display()));
        let trailing_dot = link_directory.join(".");
        let trailing_dot_slash = PathBuf::from(format!("{}/./", link_directory.display()));

        for candidate in [&trailing_slash, &trailing_dot, &trailing_dot_slash] {
            assert!(
                matches!(
                    ensure_dir_not_symlinked(candidate, "must be non-symlink dir"),
                    Err(CoreError::Io(ref error)) if error.kind() == ErrorKind::InvalidInput
                ),
                "ensure_dir_not_symlinked must reject symlink path `{}`",
                candidate.display()
            );
            assert!(
                matches!(
                    ensure_non_symlink_directory(candidate, "must be non-symlink dir"),
                    Err(CoreError::Io(ref error)) if error.kind() == ErrorKind::InvalidInput
                ),
                "ensure_non_symlink_directory must reject symlink path `{}`",
                candidate.display()
            );
        }

        let dangling_link = directory.join("dangling-link");
        std::os::unix::fs::symlink(directory.join("missing-target"), &dangling_link)
            .expect("create dangling symlink");
        let dangling_trailing_slash = PathBuf::from(format!("{}/", dangling_link.display()));
        assert!(
            matches!(
                ensure_dir_not_symlinked(&dangling_trailing_slash, "must be non-symlink dir"),
                Err(CoreError::Io(ref error)) if error.kind() == ErrorKind::InvalidInput
            ),
            "ensure_dir_not_symlinked must reject dangling symlink with trailing slash"
        );

        let _ = fs::remove_dir_all(&directory);
    }

    #[cfg(unix)]
    #[test]
    fn strip_path_prefix_with_case_must_not_split_posix_paths_on_backslash() {
        let root_directory = unique_temp_dir("posix-backslash");
        let vault_directory = root_directory.join("vault");
        let outside_sibling_directory = root_directory.join(r"vault\outside");
        let notes_directory = vault_directory.join("notes");
        fs::create_dir_all(&notes_directory).expect("create vault notes directory");
        fs::create_dir_all(&outside_sibling_directory).expect("create outside sibling directory");

        let outside_file = outside_sibling_directory.join("secret.nom");
        fs::write(&outside_file, b"outside").expect("write outside file");
        let hidden_file = vault_directory.join(r".\hidden.nom");
        fs::write(&hidden_file, b"hidden").expect("write hidden file");
        let literal_backslash_file = notes_directory.join(r"a\b.nom");
        fs::write(&literal_backslash_file, b"inside").expect("write literal backslash file");

        let store = crate::storage::files::FileStore::open(
            vault_directory.to_str().expect("utf8 vault path"),
            &[],
        )
        .expect("open vault");
        let canonical_outside = fs::canonicalize(&outside_file).expect("canonical outside");
        let canonical_hidden = fs::canonicalize(&hidden_file).expect("canonical hidden");
        let canonical_inside =
            fs::canonicalize(&literal_backslash_file).expect("canonical inside file");

        assert_eq!(
            strip_path_prefix_with_case(&canonical_outside, store.canonical_root(), true),
            None,
            "POSIX sibling directory containing literal backslash must not match vault prefix"
        );
        assert_eq!(
            store.canonical_relative_path(&canonical_outside),
            None,
            "canonical_relative_path must reject outside POSIX sibling directory containing backslash"
        );
        assert_eq!(
            store.canonical_relative_path(&canonical_hidden),
            None,
            "canonical_relative_path must not strip leading dot via backslash splitting on POSIX"
        );
        assert_eq!(
            strip_path_prefix_with_case(&canonical_inside, store.canonical_root(), true),
            Some(PathBuf::from("notes").join(r"a\b.nom")),
            "POSIX filename containing literal backslash must remain a single segment"
        );
        assert_eq!(
            strip_path_prefix_with_case(
                Path::new(r"vault\outside/secret.nom"),
                Path::new("vault"),
                true,
            ),
            None,
            "POSIX relative path containing literal backslash must not match prefix"
        );

        let _ = fs::remove_dir_all(&root_directory);
    }

    #[test]
    fn strip_path_prefix_with_case_rejects_mismatched_windows_root_namespaces() {
        assert_eq!(
            strip_path_prefix_with_case(
                Path::new(r"\\.\FileServer\Share\Vault\config.nom"),
                Path::new(r"\\FileServer\Share\Vault"),
                true,
            ),
            None,
            "Win32 device namespace must never match UNC prefix"
        );
        assert_eq!(
            strip_path_prefix_with_case(
                Path::new("//./FileServer/Share/Vault/config.nom"),
                Path::new("//FileServer/Share/Vault"),
                true,
            ),
            None,
            "Forward-slash Win32 device namespace must never match UNC prefix"
        );
        assert_eq!(
            strip_path_prefix_with_case(
                Path::new(r"\\?\UNC\.\FileServer\Share\Vault\config.nom"),
                Path::new(r"\\FileServer\Share\Vault"),
                true,
            ),
            None,
            "UNC path with leading dot host must never match distinct UNC server"
        );
        assert_eq!(
            strip_path_prefix_with_case(
                Path::new(r"\\?\Volume{1234}\Vault\config.nom"),
                Path::new(r"?\Volume{1234}\Vault"),
                true,
            ),
            None,
            "Windows verbatim volume path must never match relative prefix"
        );
        assert_eq!(
            strip_path_prefix_with_case(
                Path::new(r"\/?\Volume{1234}\Vault\config.nom"),
                Path::new(r"?\Volume{1234}\Vault"),
                true,
            ),
            None,
            "Mixed-slash Windows verbatim volume path must never match relative prefix"
        );
        assert_eq!(
            strip_path_prefix_with_case(
                Path::new(r"\\?\Volume{1234}\Vault\config.nom"),
                Path::new(r"\\?\Volume{1234}\vault"),
                true,
            ),
            Some(PathBuf::from("config.nom")),
            "Matching Windows verbatim volume paths must strip cleanly"
        );
        assert_eq!(
            strip_path_prefix_with_case(Path::new(r"\Vault\config.nom"), Path::new("Vault"), true,),
            None,
            "Windows current-drive root-relative path must never match relative prefix"
        );
        assert_eq!(
            strip_path_prefix_with_case(Path::new(r"C:\Vault\config.nom"), Path::new("C:"), true,),
            None,
            "Drive-relative C: prefix must not match drive-root C:\\ path"
        );
        assert_eq!(
            strip_path_prefix_with_case(Path::new(r"C:Vault\config.nom"), Path::new(r"C:\"), true,),
            None,
            "Drive-root C:\\ prefix must not match drive-relative C: path"
        );
        assert_eq!(
            strip_path_prefix_with_case(Path::new(r"\\?\C:"), Path::new(r"C:\"), true),
            None,
            "Raw volume device \\\\?\\C: must not match drive root C:\\"
        );
        assert_eq!(
            strip_path_prefix_with_case(Path::new(r"\\.\pipe\test"), Path::new(r"\\?"), true),
            None,
            "Bare \\\\? must never match Win32 device namespace paths"
        );
    }

    #[test]
    fn strip_path_prefix_with_case_folds_unicode_segments_on_case_insensitive_paths() {
        assert_eq!(
            strip_path_prefix_with_case(
                Path::new(r"C:\Vaults\BÜRO\.stratomicon\config.nom"),
                Path::new(r"C:\Vaults\Büro"),
                true,
            ),
            Some(PathBuf::from(".stratomicon").join("config.nom")),
            "case-insensitive prefix stripping must fold Unicode letters like ü/Ü"
        );
        assert_eq!(
            strip_path_prefix_with_case(
                Path::new(r"\\?\C:\büro\Notes\Alpha.nom"),
                Path::new(r"C:\Büro"),
                true,
            ),
            Some(PathBuf::from("Notes").join("Alpha.nom")),
            "verbatim Windows prefix stripping must fold Unicode segments"
        );
        assert_eq!(
            strip_path_prefix_with_case(
                Path::new(r"C:\Vaults\Σ\notes.nom"),
                Path::new(r"C:\Vaults\ς"),
                true,
            ),
            Some(PathBuf::from("notes.nom")),
            "case-insensitive prefix stripping must fold BMP multi-form letters like ς/Σ"
        );
    }

    #[test]
    fn write_bytes_atomically_new_falls_back_on_windows_unsupported_hard_link_os_errors() {
        let directory = unique_temp_dir("windows-hardlink-fallback");
        fs::create_dir_all(&directory).expect("create temp dir");

        for raw_code in [1_i32, 50_i32] {
            let target_path = directory.join(format!("fresh-{raw_code}.nom"));
            let temp_path = stage_sibling_temp_file(
                &target_path,
                "stratomicon-test",
                ".tmp",
                b"fresh-bytes",
                false,
                CoreError::InvalidVaultPathSegment,
            )
            .expect("stage temp file");

            commit_staged_new_file_with_linker(&temp_path, &target_path, true, |_, _| {
                Err(IoError::from_raw_os_error(raw_code))
            })
            .expect("Windows FAT32/exFAT/network hard-link error must fall back to rename");

            assert_eq!(
                fs::read(&target_path).expect("read committed file"),
                b"fresh-bytes"
            );
            assert!(!temp_path.exists(), "staged temp file must be consumed");

            // Fallback must still refuse to overwrite an existing target.
            let conflict_temp = stage_sibling_temp_file(
                &target_path,
                "stratomicon-test",
                ".tmp",
                b"overwrite-attempt",
                false,
                CoreError::InvalidVaultPathSegment,
            )
            .expect("stage conflict temp file");
            let conflict_result =
                commit_staged_new_file_with_linker(&conflict_temp, &target_path, true, |_, _| {
                    Err(IoError::from_raw_os_error(raw_code))
                });
            assert!(
                matches!(conflict_result, Err(CoreError::TargetPathExists)),
                "fallback must refuse to overwrite existing target for Win32 error {raw_code}"
            );
            assert!(
                !conflict_temp.exists(),
                "staged temp file must be cleaned up on conflict"
            );
            assert_eq!(
                fs::read(&target_path).expect("existing file must remain intact"),
                b"fresh-bytes"
            );
        }

        // Non-Windows platforms must not treat raw OS error 50 as unsupported hard link.
        let non_windows_target = directory.join("non-windows-50.nom");
        let non_windows_temp = stage_sibling_temp_file(
            &non_windows_target,
            "stratomicon-test",
            ".tmp",
            b"payload",
            false,
            CoreError::InvalidVaultPathSegment,
        )
        .expect("stage non-windows temp");
        let non_windows_result = commit_staged_new_file_with_linker(
            &non_windows_temp,
            &non_windows_target,
            false,
            |_, _| Err(IoError::from_raw_os_error(50)),
        );
        assert!(
            matches!(non_windows_result, Err(CoreError::Io(_))),
            "non-Windows platform must propagate unrelated raw OS error 50"
        );
        assert!(!non_windows_temp.exists());
        assert!(!non_windows_target.exists());

        let _ = fs::remove_dir_all(&directory);
    }

    #[test]
    fn retry_windows_transient_io_retries_sharing_locks_and_stops_on_not_found() {
        let mut attempts = 0_usize;
        let mut backoffs = Vec::new();
        let value = retry_windows_transient_io_impl(
            WINDOWS_TRANSIENT_IO_MAX_ATTEMPTS,
            || {
                attempts += 1;
                match attempts {
                    1 => Err(IoError::new(ErrorKind::PermissionDenied, "access denied")),
                    2 => Err(IoError::from_raw_os_error(32)),
                    _ => Ok(42_u32),
                }
            },
            |attempt| backoffs.push(attempt),
        )
        .expect("transient sharing errors must recover");
        assert_eq!(value, 42);
        assert_eq!(attempts, 3);
        assert_eq!(backoffs, vec![0, 1]);

        let mut not_found_attempts = 0_usize;
        let mut not_found_backoffs = 0_usize;
        let missing = retry_windows_transient_io_impl(
            WINDOWS_TRANSIENT_IO_MAX_ATTEMPTS,
            || -> Result<(), IoError> {
                not_found_attempts += 1;
                Err(IoError::new(ErrorKind::NotFound, "missing"))
            },
            |_| not_found_backoffs += 1,
        );
        assert_eq!(not_found_attempts, 1);
        assert_eq!(not_found_backoffs, 0);
        assert_eq!(missing.expect_err("NotFound").kind(), ErrorKind::NotFound);
    }

    #[test]
    fn windows_ntfs_deleted_path_classifier_matches_only_volume_extend_deleted_paths() {
        for expected_deleted in [
            r"\\?\C:\$Extend\$Deleted\001E000000012345",
            r"\\?\d:\$extend\$deleted\abc",
            r"C:\$Extend\$Deleted\001E000000012345",
            r"\\?\Volume{12345678-1234-1234-1234-1234567890ab}\$Extend\$Deleted\deadbeef",
        ] {
            assert!(
                is_windows_ntfs_deleted_path(Path::new(expected_deleted)),
                "must classify Windows NTFS deleted path `{expected_deleted}`"
            );
        }

        for expected_normal in [
            r"\\?\C:\Users\runneradmin\vault\note.nom",
            r"\\?\C:\vault\$Extend\$Deleted\fake",
            r"\\?\C:\$Extend\$Deleted",
            r"\\?\C:\$Extend\Other\entry",
            r"Volume{12345678-1234-1234-1234-1234567890ab}\$Extend\$Deleted\deadbeef",
            r"/C:/$Extend/$Deleted/entry",
            r"/$Extend/$Deleted/entry",
            "",
        ] {
            assert!(
                !is_windows_ntfs_deleted_path(Path::new(expected_normal)),
                "must not classify `{expected_normal}` as a Windows NTFS deleted path"
            );
        }
    }

    #[test]
    fn canonicalize_contained_regular_file_retries_concurrent_ntfs_replace_and_rejects_escapes() {
        let leaf = Path::new("/vault/sample.txt");

        // 1. Displaced Windows NTFS `$Extend\$Deleted` path retries even if FileIdentity collides
        // within a coarse timestamp tick, then succeeds on the next attempt.
        let mut deleted_calls = 0_usize;
        let mut deleted_pauses = Vec::new();
        let (resolved_deleted, ()) = canonicalize_contained_regular_file_impl(
            leaf,
            MAX_CONCURRENT_RENAME_OPEN_ATTEMPTS,
            |_| {
                Ok((
                    RegularFileProbe {
                        identity: 1_u64,
                        is_regular_non_symlink: true,
                    },
                    (),
                ))
            },
            |_| {
                deleted_calls += 1;
                if deleted_calls == 1 {
                    Ok(PathBuf::from(r"\\?\C:\$Extend\$Deleted\001E000000012345"))
                } else {
                    Ok(PathBuf::from("/vault/sample.txt"))
                }
            },
            |candidate| candidate == Path::new("/vault/sample.txt"),
            |attempt| deleted_pauses.push(attempt),
        )
        .expect("Windows NTFS deleted-path race must retry and recover");
        assert_eq!(resolved_deleted, Path::new("/vault/sample.txt"));
        assert_eq!(deleted_calls, 2);
        assert_eq!(deleted_pauses, vec![0]);

        // 2. Transient `NotFound` from canonicalize while `path` remains a regular file retries.
        let mut transient_calls = 0_usize;
        let mut transient_pauses = Vec::new();
        let (resolved_transient, ()) = canonicalize_contained_regular_file_impl(
            leaf,
            MAX_CONCURRENT_RENAME_OPEN_ATTEMPTS,
            |_| {
                Ok((
                    RegularFileProbe {
                        identity: 2_u64,
                        is_regular_non_symlink: true,
                    },
                    (),
                ))
            },
            |_| {
                transient_calls += 1;
                if transient_calls == 1 {
                    Err(IoError::new(ErrorKind::NotFound, "unlinked handle"))
                } else {
                    Ok(PathBuf::from("/vault/sample.txt"))
                }
            },
            |candidate| candidate == Path::new("/vault/sample.txt"),
            |attempt| transient_pauses.push(attempt),
        )
        .expect("transient canonicalize NotFound during concurrent replace must recover");
        assert_eq!(resolved_transient, Path::new("/vault/sample.txt"));
        assert_eq!(transient_calls, 2);
        assert_eq!(transient_pauses, vec![0]);

        // 3. Genuine containment escape with unchanged identity fails closed on attempt 0.
        let mut escape_calls = 0_usize;
        let mut escape_pauses = 0_usize;
        let escape_err = canonicalize_contained_regular_file_impl(
            leaf,
            MAX_CONCURRENT_RENAME_OPEN_ATTEMPTS,
            |_| {
                Ok((
                    RegularFileProbe {
                        identity: 3_u64,
                        is_regular_non_symlink: true,
                    },
                    (),
                ))
            },
            |_| {
                escape_calls += 1;
                Ok(PathBuf::from("/outside/secret.txt"))
            },
            |candidate| candidate.starts_with("/vault"),
            |_| escape_pauses += 1,
        )
        .expect_err("genuine escape must fail closed immediately");
        assert!(matches!(escape_err, CoreError::InvalidRelativeVaultPath));
        assert_eq!(escape_calls, 1);
        assert_eq!(escape_pauses, 0);

        // 4. Genuine deletion returns FileNotFound immediately without retrying.
        let mut missing_stat_calls = 0_usize;
        let mut missing_pauses = 0_usize;
        let missing_err = canonicalize_contained_regular_file_impl(
            leaf,
            MAX_CONCURRENT_RENAME_OPEN_ATTEMPTS,
            |_| {
                missing_stat_calls += 1;
                if missing_stat_calls == 1 {
                    Ok((
                        RegularFileProbe {
                            identity: 4_u64,
                            is_regular_non_symlink: true,
                        },
                        (),
                    ))
                } else {
                    Err(IoError::new(ErrorKind::NotFound, "deleted"))
                }
            },
            |_| Err(IoError::new(ErrorKind::NotFound, "deleted")),
            |_| true,
            |_| missing_pauses += 1,
        )
        .expect_err("genuine deletion must return FileNotFound");
        assert!(matches!(missing_err, CoreError::FileNotFound));
        assert_eq!(missing_pauses, 0);

        // 5. Symlink swap during canonicalize fails closed immediately without retrying.
        let mut swap_stat_calls = 0_usize;
        let mut swap_pauses = 0_usize;
        let swap_err = canonicalize_contained_regular_file_impl(
            leaf,
            MAX_CONCURRENT_RENAME_OPEN_ATTEMPTS,
            |_| {
                swap_stat_calls += 1;
                Ok((
                    RegularFileProbe {
                        identity: swap_stat_calls as u64,
                        is_regular_non_symlink: swap_stat_calls == 1,
                    },
                    (),
                ))
            },
            |_| Ok(PathBuf::from(r"\\?\C:\$Extend\$Deleted\001E000000012345")),
            |_| false,
            |_| swap_pauses += 1,
        )
        .expect_err("symlink swap must fail closed immediately");
        assert!(matches!(swap_err, CoreError::InvalidRelativeVaultPath));
        assert_eq!(swap_pauses, 0);
    }

    #[cfg(unix)]
    #[test]
    fn ensure_vault_state_dir_safe_rejects_sibling_vault_symlink_and_symlinked_grandparent() {
        use std::os::unix::fs::symlink;

        let root = unique_temp_dir("state-dir-containment");
        let app_data = root.join("app-data");
        let vaults_dir = app_data.join("vaults");
        let sibling_vault = vaults_dir.join("2bCdEfGhIj");
        fs::create_dir_all(&sibling_vault).expect("create sibling vault dir");

        // Intra-vaults sibling symlink redirect must fail containment parity even though it stays inside vaults/.
        let linked_vault = vaults_dir.join("1aBcDeFgHi");
        symlink(&sibling_vault, &linked_vault).expect("create intra-vaults symlink");
        assert!(matches!(
            verify_canonical_child_containment(&vaults_dir, &linked_vault, "rejected"),
            Err(CoreError::Io(ref error)) if error.kind() == ErrorKind::InvalidInput
        ));
        assert!(matches!(
            ensure_vault_state_dir_safe(&linked_vault, false, "rejected"),
            Err(CoreError::Io(ref error)) if error.kind() == ErrorKind::InvalidInput
        ));

        // Symlinked <app_local_data_dir> grandparent must fail closed for both allow_create=false and true.
        let victim = root.join("victim-app-data");
        fs::create_dir_all(&victim).expect("create victim app data");
        let linked_app_data = root.join("linked-app-data");
        symlink(&victim, &linked_app_data).expect("symlink app data");
        let under_linked = linked_app_data.join("vaults").join("3cDeFgHiJk");
        assert!(matches!(
            ensure_vault_state_dir_safe(&under_linked, false, "rejected"),
            Err(CoreError::Io(ref error)) if error.kind() == ErrorKind::InvalidInput
        ));
        assert!(matches!(
            ensure_vault_state_dir_safe(&under_linked, true, "rejected"),
            Err(CoreError::Io(ref error)) if error.kind() == ErrorKind::InvalidInput
        ));
        assert!(
            !victim.join("vaults").exists(),
            "rejected symlinked grandparent must never create vaults/ inside victim target"
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn write_bytes_atomically_no_sync_replaces_atomically_creates_parents_and_cleans_temp_files() {
        let directory = unique_temp_dir("atomic-no-sync");
        let nested_file = directory.join("nested").join("manifest.json");

        // Missing parent fails when create_parent_dirs is false.
        let missing_parent_io = write_bytes_atomically_no_sync(
            &nested_file,
            "history-manifest",
            ".tmp",
            b"initial",
            false,
            CoreError::InvalidVaultPathSegment,
        );
        assert!(
            matches!(missing_parent_io, Err(CoreError::Io(ref error)) if error.kind() == ErrorKind::NotFound),
            "create_parent_dirs=false must fail with NotFound when parent is absent"
        );

        // Path without parent component returns caller missing_parent_error.
        let empty_path_err = write_bytes_atomically_no_sync(
            Path::new(""),
            "history-manifest",
            ".tmp",
            b"initial",
            true,
            CoreError::InvalidVaultPathSegment,
        );
        assert!(matches!(
            empty_path_err,
            Err(CoreError::InvalidVaultPathSegment)
        ));

        // Initial write with create_parent_dirs=true creates parent and writes exact bytes.
        write_bytes_atomically_no_sync(
            &nested_file,
            "history-manifest",
            ".tmp",
            b"{\"version\":1}",
            true,
            CoreError::InvalidVaultPathSegment,
        )
        .expect("initial no-sync atomic write must succeed");
        assert_eq!(
            fs::read(&nested_file).expect("read initial payload"),
            b"{\"version\":1}"
        );

        // Atomic replacement overwrites target cleanly with zero leftover sibling temp files.
        write_bytes_atomically_no_sync(
            &nested_file,
            "history-manifest",
            ".tmp",
            b"{\"version\":2,\"updated\":true}",
            false,
            CoreError::InvalidVaultPathSegment,
        )
        .expect("atomic replacement must succeed");
        assert_eq!(
            fs::read(&nested_file).expect("read replaced payload"),
            b"{\"version\":2,\"updated\":true}"
        );
        let remaining_entries: Vec<_> = fs::read_dir(nested_file.parent().expect("parent"))
            .expect("list target parent")
            .filter_map(Result::ok)
            .collect();
        assert_eq!(
            remaining_entries.len(),
            1,
            "atomic no-sync write must leave zero sibling temporary files behind"
        );

        let _ = fs::remove_dir_all(&directory);
    }

    #[cfg(windows)]
    #[test]
    fn windows_hard_link_unsupported_os_errors_decode_outside_unsupported_kind() {
        for raw_code in [WINDOWS_ERROR_INVALID_FUNCTION, WINDOWS_ERROR_NOT_SUPPORTED] {
            let error = IoError::from_raw_os_error(raw_code);
            assert!(
                is_hard_link_unsupported_error_for_platform(&error, true),
                "Win32 error {raw_code} must trigger hard-link fallback on Windows"
            );
        }
    }
}
