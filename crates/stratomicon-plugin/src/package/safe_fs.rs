// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Cross-OS regular-file open helpers defending against symlink-swap and FIFO-blocking TOCTOU,
//! plus canonical package hash summaries shared across directory and `.nomp` archive backends.

use std::collections::BTreeMap;
use std::fs::{self, File, Metadata, OpenOptions};
use std::io::{Error as IoError, ErrorKind};
#[cfg(any(target_os = "linux", target_os = "android"))]
use std::os::fd::AsRawFd;
#[cfg(unix)]
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
#[cfg(windows)]
use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Component, Path, PathBuf};
use std::thread;
use std::time::Duration;

use stratomicon_library::{constant_time_eq_bytes, sha256_bytes, SHA256_DIGEST_BYTES};

use crate::error::PluginError;
use crate::manifest::paths;
use crate::manifest::types::PluginOrigin;

/// Maximum bounded retries when a concurrent atomic rename swaps a contained regular file
/// between path verification and no-follow opening.
pub(crate) const MAX_CONCURRENT_RENAME_OPEN_ATTEMPTS: usize = 64;

/// Sleep duration in milliseconds after early yields during sustained concurrent rename contention.
const CONCURRENT_RENAME_SLEEP_MS: u64 = 1;

/// Initial yield-only retry count before switching to 1 ms sleep under concurrent rename contention.
const CONCURRENT_RENAME_YIELD_ATTEMPTS: usize = 8;

/// Linux/Android `ELOOP` errno returned when `O_NOFOLLOW` encounters a symbolic link.
#[cfg(any(target_os = "linux", target_os = "android"))]
const UNIX_ERRNO_ELOOP: i32 = 40;

/// Apple (`iOS`/`macOS`) `ELOOP` errno returned when `O_NOFOLLOW` encounters a symbolic link.
#[cfg(target_vendor = "apple")]
const UNIX_ERRNO_ELOOP: i32 = 62;

#[cfg(all(
    unix,
    not(any(target_os = "linux", target_os = "android", target_vendor = "apple"))
))]
compile_error!(
    "Unsupported Unix target: define verified UNIX_ERRNO_ELOOP and UNIX_OPEN_NOFOLLOW_NONBLOCK constants."
);

/// Linux/Android `O_NOFOLLOW | O_NONBLOCK` flags for `arm`, `aarch64`, `powerpc`, and `powerpc64`.
#[cfg(all(
    any(target_os = "linux", target_os = "android"),
    any(
        target_arch = "arm",
        target_arch = "aarch64",
        target_arch = "powerpc",
        target_arch = "powerpc64"
    )
))]
const UNIX_OPEN_NOFOLLOW_NONBLOCK: i32 = 0x8000 | 0x800;

/// Linux/Android `O_NOFOLLOW | O_NONBLOCK` flags for `x86`, `x86_64`, and `asm-generic` architectures.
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

#[cfg(all(
    unix,
    not(target_vendor = "apple"),
    not(all(
        any(target_os = "linux", target_os = "android"),
        any(
            target_arch = "arm",
            target_arch = "aarch64",
            target_arch = "powerpc",
            target_arch = "powerpc64",
            target_arch = "x86",
            target_arch = "x86_64",
            target_arch = "riscv32",
            target_arch = "riscv64",
            target_arch = "s390x",
            target_arch = "loongarch64"
        )
    ))
))]
compile_error!(
    "Unsupported Unix architecture: define verified UNIX_OPEN_NOFOLLOW_NONBLOCK flags instead of falling back to 0."
);

/// Windows `FILE_ATTRIBUTE_REPARSE_POINT` bit identifying symlinks and junctions.
#[cfg(windows)]
const WINDOWS_FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;

/// Windows `FILE_FLAG_OPEN_REPARSE_POINT` flag opening reparse points without dereferencing.
#[cfg(windows)]
const WINDOWS_FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;

/// Maximum attempts for transient Windows sharing or access violations during metadata/open reads.
#[cfg(any(test, windows))]
const WINDOWS_TRANSIENT_IO_MAX_ATTEMPTS: usize = 24;

/// Sleep duration in milliseconds after early yields on transient Windows sharing errors.
#[cfg(windows)]
const WINDOWS_TRANSIENT_IO_SLEEP_MS: u64 = 1;

/// Integrity verification policy applied when reading a plugin asset or declared package file.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum AssetIntegrityCheck {
    /// Enforce load-time SHA-256 and byte-length pinning for a verified Core or packaged External
    /// plugin. When `expected` is `None`, missing files still report [`PluginError::AssetNotFound`],
    /// while any existing post-verification dropped file fails closed with an integrity error.
    Pinned {
        expected: Option<VerifiedPackageFile>,
        origin: PluginOrigin,
    },
    /// Unverified dev-mode load: serve live package bytes without load-time digest pinning.
    Unpinned,
}

/// Outcome of canonicalizing a regular plugin directory asset while distinguishing concurrent
/// regular-file atomic replacements from genuine containment or symlink rejections.
pub(crate) enum CanonicalizeRegularFileOutcome<M = Metadata> {
    /// Target remained a regular non-symlink file, but a concurrent atomic replacement changed
    /// its identity or displaced its Windows NTFS handle during `fs::canonicalize`.
    IdentityChanged,
    /// Target canonicalized cleanly to a contained regular non-symlink file with unchanged identity.
    Resolved(PathBuf, M),
}

/// Platform file identity pinning `(dev, ino)` on Unix and `(creation_time, file_size, is_dir,
/// last_write_time)` on Windows across `symlink_metadata` and `open`.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub(crate) struct FileIdentity {
    #[cfg(unix)]
    dev: u64,
    #[cfg(unix)]
    ino: u64,
    #[cfg(windows)]
    creation_time: u64,
    #[cfg(windows)]
    file_size: u64,
    #[cfg(windows)]
    is_dir: bool,
    #[cfg(windows)]
    last_write_time: u64,
}

impl FileIdentity {
    /// Captures the file identity from verified filesystem [`Metadata`].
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
            let is_dir = metadata.is_dir();
            Self {
                creation_time: metadata.creation_time(),
                file_size: if is_dir { 0 } else { metadata.file_size() },
                is_dir,
                last_write_time: if is_dir {
                    0
                } else {
                    metadata.last_write_time()
                },
            }
        }
        #[cfg(not(any(unix, windows)))]
        {
            let _ = metadata;
            Self {}
        }
    }
}

/// Outcome of opening a regular file with platform no-follow/non-blocking flags and identity pinning.
pub(crate) enum OpenRegularFileOutcome {
    /// Target remained a regular non-symlink file, but its Unix `(dev, ino)` changed across open
    /// (for example due to a concurrent atomic temp-file rename).
    IdentityChanged,
    /// Target opened safely as a regular non-symlink file matching the pinned identity.
    Opened(File, Metadata, FileIdentity),
}

/// Canonical package SHA-256 hex digest paired with the bounded per-file digest map captured
/// during the exact same single-pass hash walk (at most `MAX_ARCHIVE_ENTRIES = 512` files).
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct PackageHashSummary {
    pub(crate) file_digests: BTreeMap<String, VerifiedPackageFile>,
    pub(crate) package_sha256: String,
}

/// Selects the domain [`PluginError`] mapping when opening a regular plugin package file fails.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum RegularFileOpenPolicy {
    /// Packaged `.nomp` archive file open.
    Archive,
    /// Contained regular file inside an unpacked plugin directory.
    DirectoryAsset,
    /// Invocation-scoped file opened for sandboxed WASM execution.
    #[cfg(feature = "wasm-runtime")]
    ScopedWasmFile,
}

impl RegularFileOpenPolicy {
    /// Returns the fail-closed domain error used when symlink, special-file, or identity checks fail.
    fn rejection_error(self) -> PluginError {
        match self {
            Self::Archive => PluginError::InvalidArchive {
                reason: "archive path must be a regular non-symlink file".into(),
            },
            Self::DirectoryAsset => PluginError::InvalidRelativePath,
            #[cfg(feature = "wasm-runtime")]
            Self::ScopedWasmFile => PluginError::InvalidRelativePath,
        }
    }
}

/// Load-time verified SHA-256 digest and exact byte length of one runtime file inside a plugin package.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct VerifiedPackageFile {
    pub(crate) byte_len: u64,
    pub(crate) sha256: [u8; SHA256_DIGEST_BYTES],
}

impl VerifiedPackageFile {
    /// Computes the verified byte length and SHA-256 digest of `bytes`.
    #[must_use]
    pub(crate) fn from_bytes(bytes: &[u8]) -> Self {
        Self {
            byte_len: u64::try_from(bytes.len()).unwrap_or(u64::MAX),
            sha256: sha256_bytes(bytes),
        }
    }

    /// Returns true when `other` matches this verified length and digest in constant time.
    #[must_use]
    pub(crate) fn matches(self, other: Self) -> bool {
        self.byte_len == other.byte_len && constant_time_eq_bytes(&self.sha256, &other.sha256)
    }

    /// Returns true when `bytes` match this verified length and SHA-256 digest in constant time.
    #[must_use]
    pub(crate) fn matches_bytes(self, bytes: &[u8]) -> bool {
        let actual_len = u64::try_from(bytes.len()).unwrap_or(u64::MAX);
        actual_len == self.byte_len && constant_time_eq_bytes(&sha256_bytes(bytes), &self.sha256)
    }
}

/// Minimal regular-file probe extracted from filesystem metadata so concurrent-rename recovery
/// during `fs::canonicalize` is unit-testable across all OSes.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct RegularFileProbe<I> {
    identity: I,
    is_regular_non_symlink: bool,
}

/// Canonicalizes a regular plugin directory asset at `path` whose canonical path must satisfy
/// `is_valid_canonical`, distinguishing concurrent atomic regular-file replacement (including
/// Windows NTFS `FILE_RENAME_FLAG_POSIX_SEMANTICS` returning `\$Extend\$Deleted\...` or transient
/// `NotFound`) from genuine symlinks, 8.3 aliases, or escapes.
pub(crate) fn canonicalize_directory_asset_checked<F>(
    path: &Path,
    expected_identity: FileIdentity,
    is_valid_canonical: F,
) -> Result<CanonicalizeRegularFileOutcome, PluginError>
where
    F: FnMut(&Path) -> bool,
{
    canonicalize_directory_asset_checked_impl(
        path,
        expected_identity,
        |target| {
            let metadata = retry_windows_transient_io(|| fs::symlink_metadata(target))?;
            let probe = RegularFileProbe {
                identity: FileIdentity::from_metadata(&metadata),
                is_regular_non_symlink: !is_symlink_or_reparse_point(&metadata)
                    && metadata.is_file(),
            };
            Ok((probe, metadata))
        },
        |target| retry_windows_transient_io(|| fs::canonicalize(target)),
        is_valid_canonical,
    )
}

/// Verifies `path` is a real non-symlink directory and returns its canonicalized [`PathBuf`].
pub(crate) fn canonicalize_verified_directory(path: &Path) -> Result<PathBuf, PluginError> {
    let metadata = retry_windows_transient_io(|| fs::symlink_metadata(path))?;
    if is_symlink_or_reparse_point(&metadata) || !metadata.is_dir() {
        return Err(PluginError::InvalidRelativePath);
    }
    let canonical = retry_windows_transient_io(|| fs::canonicalize(path))?;
    let canonical_meta = retry_windows_transient_io(|| fs::symlink_metadata(&canonical))?;
    if is_symlink_or_reparse_point(&canonical_meta) || !canonical_meta.is_dir() {
        return Err(PluginError::InvalidRelativePath);
    }
    Ok(canonical)
}

/// Verifies `path` is a real non-symlink regular file matching `expected_identity` across
/// canonicalization and returns `(canonical_path, canonical_metadata)`.
pub(crate) fn canonicalize_verified_regular_file(
    path: &Path,
    expected_identity: FileIdentity,
) -> Result<(PathBuf, Metadata), PluginError> {
    let canonical = retry_windows_transient_io(|| fs::canonicalize(path))?;
    let canonical_meta = retry_windows_transient_io(|| fs::symlink_metadata(&canonical))?;
    if is_symlink_or_reparse_point(&canonical_meta)
        || !canonical_meta.is_file()
        || FileIdentity::from_metadata(&canonical_meta) != expected_identity
    {
        return Err(PluginError::InvalidRelativePath);
    }
    Ok((canonical, canonical_meta))
}

/// Returns the origin-appropriate fail-closed integrity error when a verified package file
/// diverges from its load-time SHA-256 digest.
#[must_use]
pub(crate) fn integrity_mismatch_error(origin: PluginOrigin) -> PluginError {
    match origin {
        PluginOrigin::Core => PluginError::CorePluginHashMismatch,
        PluginOrigin::External => PluginError::InvalidArchive {
            reason: "plugin file digest does not match verified package".into(),
        },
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

/// Maps [`PluginError::AssetTooLarge`] to an integrity error when a pinned file's verified
/// load-time size fit within `max_bytes` (or when a post-verification dropped file exceeded
/// `max_bytes`), while preserving legitimate [`PluginError::AssetTooLarge`] and
/// [`PluginError::AssetNotFound`] errors.
#[must_use]
pub(crate) fn map_pinned_size_error(
    error: PluginError,
    max_bytes: usize,
    integrity: AssetIntegrityCheck,
) -> PluginError {
    let PluginError::AssetTooLarge { .. } = &error else {
        return error;
    };
    match integrity {
        AssetIntegrityCheck::Pinned {
            expected: None,
            origin,
        } => integrity_mismatch_error(origin),
        AssetIntegrityCheck::Pinned {
            expected: Some(expected_file),
            origin,
        } => {
            let max_bytes_u64 = u64::try_from(max_bytes).unwrap_or(u64::MAX);
            if expected_file.byte_len <= max_bytes_u64 {
                integrity_mismatch_error(origin)
            } else {
                error
            }
        }
        AssetIntegrityCheck::Unpinned => error,
    }
}

/// Opens `path` read-only with platform no-follow/non-blocking flags and verifies regular-file
/// status plus Unix `(dev, ino)` stability against `symlink_metadata` and `expected_identity`.
pub(crate) fn open_verified_regular_file(
    path: &Path,
    expected_identity: Option<FileIdentity>,
    policy: RegularFileOpenPolicy,
) -> Result<(File, Metadata, FileIdentity), PluginError> {
    match open_verified_regular_file_checked(path, expected_identity, policy)? {
        OpenRegularFileOutcome::Opened(file, open_metadata, open_identity) => {
            Ok((file, open_metadata, open_identity))
        }
        OpenRegularFileOutcome::IdentityChanged => Err(policy.rejection_error()),
    }
}

/// Opens `path` read-only with platform no-follow/non-blocking flags, rejecting symlinks,
/// reparse points, and special files immediately while distinguishing concurrent regular-file
/// atomic replacement ([`OpenRegularFileOutcome::IdentityChanged`]) from security rejections.
pub(crate) fn open_verified_regular_file_checked(
    path: &Path,
    expected_identity: Option<FileIdentity>,
    policy: RegularFileOpenPolicy,
) -> Result<OpenRegularFileOutcome, PluginError> {
    let link_metadata = retry_windows_transient_io(|| fs::symlink_metadata(path))
        .map_err(|error| map_open_io_error(error, policy))?;
    if is_symlink_or_reparse_point(&link_metadata) || !link_metadata.is_file() {
        return Err(policy.rejection_error());
    }
    let link_identity = FileIdentity::from_metadata(&link_metadata);
    if expected_identity.is_some_and(|expected| expected != link_identity) {
        return Ok(OpenRegularFileOutcome::IdentityChanged);
    }

    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    options.custom_flags(UNIX_OPEN_NOFOLLOW_NONBLOCK);
    #[cfg(windows)]
    options.custom_flags(WINDOWS_FILE_FLAG_OPEN_REPARSE_POINT);

    let file = retry_windows_transient_io(|| options.open(path))
        .map_err(|error| map_open_io_error(error, policy))?;
    let open_metadata = file
        .metadata()
        .map_err(|error| map_open_io_error(error, policy))?;
    if is_symlink_or_reparse_point(&open_metadata) || !open_metadata.is_file() {
        return Err(policy.rejection_error());
    }
    let open_identity = FileIdentity::from_metadata(&open_metadata);
    if open_identity != link_identity
        || expected_identity.is_some_and(|expected| expected != open_identity)
    {
        return Ok(OpenRegularFileOutcome::IdentityChanged);
    }
    Ok(OpenRegularFileOutcome::Opened(
        file,
        open_metadata,
        open_identity,
    ))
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

/// Executes `op`, retrying brief Windows sharing or access violations (`ERROR_ACCESS_DENIED`,
/// `ERROR_SHARING_VIOLATION`) caused by concurrent atomic renames or antivirus scanners.
///
/// On non-Windows platforms this executes `op` once with zero overhead.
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

/// Verifies that `canonical_path` resides strictly inside `canonical_root`, passes runtime plugin
/// path rules after canonical expansion (blocking Windows 8.3 short-name aliases for excluded dev
/// directories, hidden entries, and `.nomp` archives), and matches `expected_relative`.
pub(crate) fn verify_canonical_runtime_relative_path(
    canonical_root: &Path,
    canonical_path: &Path,
    expected_relative: &str,
    is_directory: bool,
) -> Result<(), PluginError> {
    let relative = canonical_path
        .strip_prefix(canonical_root)
        .map_err(|_| PluginError::InvalidRelativePath)?;
    let canonical_relative = collect_canonical_relative_segments(relative)?;
    if is_directory {
        let _ = paths::validate_plugin_relative_path(&canonical_relative)?;
        let top_segment = canonical_relative.split('/').next().unwrap_or("");
        if paths::is_excluded_top_dir(top_segment) {
            return Err(PluginError::InvalidRelativePath);
        }
    } else {
        let _ = paths::validate_runtime_asset_path_str(&canonical_relative)?;
    }

    let matches_expected = {
        #[cfg(windows)]
        {
            canonical_relative.eq_ignore_ascii_case(expected_relative)
        }
        #[cfg(not(windows))]
        {
            canonical_relative == expected_relative
        }
    };
    if !matches_expected {
        return Err(PluginError::InvalidRelativePath);
    }
    Ok(())
}

/// On Linux and Android, queries `/proc/self/fd/<fd>` for an already-opened descriptor and verifies
/// its kernel-resolved path remains strictly inside `canonical_root`, passes runtime asset path
/// validation (ignoring a trailing `" (deleted)"` suffix from benign atomic renames), and matches
/// `expected_relative`.
pub(crate) fn verify_opened_fd_contained(
    file: &File,
    canonical_root: &Path,
    expected_relative: &str,
) -> Result<(), PluginError> {
    #[cfg(any(target_os = "linux", target_os = "android"))]
    {
        let fd_link = PathBuf::from(format!("/proc/self/fd/{}", file.as_raw_fd()));
        let fd_path = fs::read_link(&fd_link).map_err(|_| PluginError::InvalidRelativePath)?;
        let relative = fd_path
            .strip_prefix(canonical_root)
            .map_err(|_| PluginError::InvalidRelativePath)?;
        let raw_relative = collect_canonical_relative_segments(relative)?;
        let effective_relative = if raw_relative == expected_relative {
            raw_relative.as_str()
        } else {
            raw_relative
                .strip_suffix(" (deleted)")
                .unwrap_or(raw_relative.as_str())
        };
        let _ = paths::validate_runtime_asset_path_str(effective_relative)?;
        if effective_relative != expected_relative {
            return Err(PluginError::InvalidRelativePath);
        }
    }
    #[cfg(not(any(target_os = "linux", target_os = "android")))]
    {
        if !canonical_root.is_absolute() {
            return Err(PluginError::InvalidRelativePath);
        }
        let _ = paths::validate_runtime_asset_path_str(expected_relative)?;
        let metadata = file.metadata().map_err(map_fd_lookup_io_error)?;
        if is_symlink_or_reparse_point(&metadata) || !metadata.is_file() {
            return Err(PluginError::InvalidRelativePath);
        }
    }
    Ok(())
}

/// Verifies that `path` is an existing real non-symlink directory and returns its canonical path.
///
/// Rejects symlinks, reparse points, and non-directory paths both before and after canonicalization
/// so explicit desktop `--dev-plugin` roots fail closed without following symlinked roots.
///
/// # Errors
///
/// Returns [`PluginError::Io`] when metadata or canonicalization fails, or
/// [`PluginError::InvalidRelativePath`] when the path is a symlink, reparse point, or non-directory.
pub fn verify_dev_plugin_root(path: &Path) -> Result<PathBuf, PluginError> {
    let metadata = retry_windows_transient_io(|| fs::symlink_metadata(path))?;
    if is_symlink_or_reparse_point(&metadata) || !metadata.is_dir() {
        return Err(PluginError::InvalidRelativePath);
    }
    let canonical = retry_windows_transient_io(|| fs::canonicalize(path))?;
    let canonical_meta = retry_windows_transient_io(|| fs::symlink_metadata(&canonical))?;
    if is_symlink_or_reparse_point(&canonical_meta) || !canonical_meta.is_dir() {
        return Err(PluginError::InvalidRelativePath);
    }
    Ok(canonical)
}

/// Verifies `bytes` against `integrity` in constant time when pinning is enforced.
pub(crate) fn verify_pinned_bytes(
    bytes: &[u8],
    integrity: AssetIntegrityCheck,
) -> Result<(), PluginError> {
    let AssetIntegrityCheck::Pinned { expected, origin } = integrity else {
        return Ok(());
    };
    let Some(expected_file) = expected else {
        return Err(integrity_mismatch_error(origin));
    };
    if !expected_file.matches_bytes(bytes) {
        return Err(integrity_mismatch_error(origin));
    }
    Ok(())
}

/// Verifies an existing file's `actual_size` against `max_bytes` and `integrity` before reading
/// bytes, preserving [`PluginError::AssetTooLarge`] when the genuine file exceeds `max_bytes`
/// while failing closed with an integrity error on tampered sizes or post-verification dropped files.
pub(crate) fn verify_pinned_size_for_read(
    actual_size: u64,
    max_bytes: usize,
    integrity: AssetIntegrityCheck,
) -> Result<(), PluginError> {
    match integrity {
        AssetIntegrityCheck::Pinned {
            expected: None,
            origin,
        } => Err(integrity_mismatch_error(origin)),
        AssetIntegrityCheck::Pinned {
            expected: Some(expected_file),
            origin,
        } => {
            let pinned_length = usize::try_from(expected_file.byte_len).unwrap_or(usize::MAX);
            if pinned_length > max_bytes {
                return Err(PluginError::AssetTooLarge {
                    length: pinned_length,
                    max_length: max_bytes,
                });
            }
            if actual_size != expected_file.byte_len {
                return Err(integrity_mismatch_error(origin));
            }
            Ok(())
        }
        AssetIntegrityCheck::Unpinned => {
            let measured_length = usize::try_from(actual_size).unwrap_or(usize::MAX);
            if measured_length > max_bytes {
                return Err(PluginError::AssetTooLarge {
                    length: measured_length,
                    max_length: max_bytes,
                });
            }
            Ok(())
        }
    }
}

/// Core classification logic backing [`canonicalize_directory_asset_checked`].
fn canonicalize_directory_asset_checked_impl<I, M, S, C, V>(
    path: &Path,
    expected_identity: I,
    mut stat_path: S,
    mut canonicalize_path: C,
    mut is_valid_canonical: V,
) -> Result<CanonicalizeRegularFileOutcome<M>, PluginError>
where
    I: Copy + Eq,
    S: FnMut(&Path) -> Result<(RegularFileProbe<I>, M), IoError>,
    C: FnMut(&Path) -> Result<PathBuf, IoError>,
    V: FnMut(&Path) -> bool,
{
    let canonical_target = match canonicalize_path(path) {
        Ok(canonical) => canonical,
        Err(error) if error.kind() == ErrorKind::NotFound => {
            let _ = probe_directory_asset_for_retry(&mut stat_path, path)?;
            return Ok(CanonicalizeRegularFileOutcome::IdentityChanged);
        }
        Err(error) => return Err(PluginError::Io(error)),
    };

    if !is_valid_canonical(&canonical_target) {
        let recheck_probe = probe_directory_asset_for_retry(&mut stat_path, path)?;
        if recheck_probe.identity != expected_identity
            || is_windows_ntfs_deleted_path(&canonical_target)
        {
            return Ok(CanonicalizeRegularFileOutcome::IdentityChanged);
        }
        return Err(PluginError::InvalidRelativePath);
    }

    match stat_path(&canonical_target) {
        Ok((post_probe, post_metadata)) => {
            if !post_probe.is_regular_non_symlink {
                return Err(PluginError::InvalidRelativePath);
            }
            if post_probe.identity != expected_identity {
                return Ok(CanonicalizeRegularFileOutcome::IdentityChanged);
            }
            Ok(CanonicalizeRegularFileOutcome::Resolved(
                canonical_target,
                post_metadata,
            ))
        }
        Err(error) if error.kind() == ErrorKind::NotFound => {
            let _ = probe_directory_asset_for_retry(&mut stat_path, path)?;
            Ok(CanonicalizeRegularFileOutcome::IdentityChanged)
        }
        Err(error) => Err(PluginError::Io(error)),
    }
}

/// Converts a stripped canonical relative [`Path`] into a `/`-delimited UTF-8 relative path string,
/// rejecting empty paths, non-normal components, and non-UTF-8 segments.
fn collect_canonical_relative_segments(relative: &Path) -> Result<String, PluginError> {
    let mut joined = String::new();
    for component in relative.components() {
        let Component::Normal(segment) = component else {
            return Err(PluginError::InvalidRelativePath);
        };
        let Some(segment_text) = segment.to_str() else {
            return Err(PluginError::InvalidRelativePath);
        };
        if !joined.is_empty() {
            joined.push('/');
        }
        joined.push_str(segment_text);
    }
    if joined.is_empty() {
        return Err(PluginError::InvalidRelativePath);
    }
    Ok(joined)
}

/// Maps low-level descriptor metadata errors so missing paths produce [`PluginError::AssetNotFound`].
#[cfg(not(any(target_os = "linux", target_os = "android")))]
fn map_fd_lookup_io_error(error: IoError) -> PluginError {
    if error.kind() == ErrorKind::NotFound {
        return PluginError::AssetNotFound;
    }
    PluginError::Io(error)
}

/// Returns true when an I/O error reflects a transient Windows sharing or access lock.
#[cfg(any(test, windows))]
fn is_retryable_windows_io_error(error: &IoError) -> bool {
    error.kind() == ErrorKind::PermissionDenied || matches!(error.raw_os_error(), Some(5 | 32))
}

/// Returns true when `error` indicates `open` rejected a symbolic link via `O_NOFOLLOW`.
fn is_symlink_open_error(error: &IoError) -> bool {
    #[cfg(any(target_os = "linux", target_os = "android", target_vendor = "apple"))]
    {
        error.raw_os_error() == Some(UNIX_ERRNO_ELOOP)
    }
    #[cfg(not(any(target_os = "linux", target_os = "android", target_vendor = "apple")))]
    {
        let _ = error;
        false
    }
}

/// Maps low-level open/stat I/O errors to the appropriate domain error for `policy`.
fn map_open_io_error(error: IoError, policy: RegularFileOpenPolicy) -> PluginError {
    if error.kind() == ErrorKind::NotFound && policy == RegularFileOpenPolicy::DirectoryAsset {
        return PluginError::AssetNotFound;
    }
    if is_symlink_open_error(&error) {
        return policy.rejection_error();
    }
    PluginError::Io(error)
}

/// Probes `path` via `stat_path`, mapping `NotFound` to [`PluginError::AssetNotFound`] and
/// rejecting symlinks, reparse points, and non-regular files immediately with
/// [`PluginError::InvalidRelativePath`].
fn probe_directory_asset_for_retry<I, M, S>(
    stat_path: &mut S,
    path: &Path,
) -> Result<RegularFileProbe<I>, PluginError>
where
    S: FnMut(&Path) -> Result<(RegularFileProbe<I>, M), IoError>,
{
    let (probe, _) = match stat_path(path) {
        Ok(result) => result,
        Err(error) if error.kind() == ErrorKind::NotFound => {
            return Err(PluginError::AssetNotFound);
        }
        Err(error) => return Err(PluginError::Io(error)),
    };
    if !probe.is_regular_non_symlink {
        return Err(PluginError::InvalidRelativePath);
    }
    Ok(probe)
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
            Err(error) if attempt + 1 < total_attempts && is_retryable_windows_io_error(&error) => {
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

/// Strips a Windows verbatim prefix (`\\?\`, `//?/`, or mixed-slash equivalents).
fn strip_windows_verbatim_prefix(raw: &str) -> Option<&str> {
    match raw.as_bytes() {
        [b'\\' | b'/', b'\\' | b'/', b'?', b'\\' | b'/', ..] => raw.get(4..),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicU64, Ordering};

    use super::*;

    static TEST_FILE_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    #[test]
    fn file_identity_distinguishes_distinct_regular_files_and_matches_same_file() {
        let sequence = TEST_FILE_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let root = std::env::temp_dir().join(format!(
            "stratomicon-safe-fs-identity-{}-{sequence}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).expect("create temp root");

        let first_path = root.join("first.bin");
        let second_path = root.join("second.bin");
        fs::write(&first_path, b"short").expect("write first file");
        fs::write(&second_path, b"longer-distinct-payload").expect("write second file");

        let first_link_meta = fs::symlink_metadata(&first_path).expect("first link metadata");
        let second_link_meta = fs::symlink_metadata(&second_path).expect("second link metadata");
        let first_identity = FileIdentity::from_metadata(&first_link_meta);
        let second_identity = FileIdentity::from_metadata(&second_link_meta);
        assert_ne!(
            first_identity, second_identity,
            "distinct regular files must produce distinct FileIdentity values"
        );

        let (_, _, open_identity) = open_verified_regular_file(
            &first_path,
            Some(first_identity),
            RegularFileOpenPolicy::DirectoryAsset,
        )
        .expect("opening first file with matching FileIdentity must succeed");
        assert_eq!(open_identity, first_identity);

        let mismatched = open_verified_regular_file(
            &first_path,
            Some(second_identity),
            RegularFileOpenPolicy::DirectoryAsset,
        );
        assert!(
            matches!(mismatched, Err(PluginError::InvalidRelativePath)),
            "opening first file with second file's FileIdentity must fail closed"
        );

        let _ = fs::remove_dir_all(&root);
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
                    _ => Ok(99_u32),
                }
            },
            |attempt| backoffs.push(attempt),
        )
        .expect("transient sharing errors must recover");
        assert_eq!(value, 99);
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
            r"\\?\C:\plugin\ui\alphabet.js",
            r"\\?\C:\plugin\$Extend\$Deleted\fake",
            r"\\?\C:\$Extend\$Deleted",
            r"Volume{12345678-1234-1234-1234-1234567890ab}\$Extend\$Deleted\deadbeef",
            r"/C:/$Extend/$Deleted/entry",
            "",
        ] {
            assert!(
                !is_windows_ntfs_deleted_path(Path::new(expected_normal)),
                "must not classify `{expected_normal}` as a Windows NTFS deleted path"
            );
        }
    }

    #[test]
    fn canonicalize_directory_asset_checked_distinguishes_concurrent_rename_from_escapes() {
        let leaf = Path::new("/plugin/ui/alphabet.js");

        // 1. Displaced Windows NTFS `$Extend\$Deleted` path signals IdentityChanged even on same identity.
        let displaced = canonicalize_directory_asset_checked_impl(
            leaf,
            1_u64,
            |_| {
                Ok((
                    RegularFileProbe {
                        identity: 1_u64,
                        is_regular_non_symlink: true,
                    },
                    (),
                ))
            },
            |_| Ok(PathBuf::from(r"\\?\C:\$Extend\$Deleted\001E000000012345")),
            |candidate| candidate == leaf,
        )
        .expect("Windows NTFS deleted-path race must report IdentityChanged");
        assert!(matches!(
            displaced,
            CanonicalizeRegularFileOutcome::IdentityChanged
        ));

        // 2. Transient canonicalize NotFound while leaf stays regular reports IdentityChanged.
        let transient_missing = canonicalize_directory_asset_checked_impl(
            leaf,
            1_u64,
            |_| {
                Ok((
                    RegularFileProbe {
                        identity: 2_u64,
                        is_regular_non_symlink: true,
                    },
                    (),
                ))
            },
            |_| Err(IoError::new(ErrorKind::NotFound, "unlinked handle")),
            |_| true,
        )
        .expect("transient NotFound during concurrent replace must report IdentityChanged");
        assert!(matches!(
            transient_missing,
            CanonicalizeRegularFileOutcome::IdentityChanged
        ));

        // 3. Genuine escape or Windows 8.3 alias with unchanged identity fails closed immediately.
        let escaped = canonicalize_directory_asset_checked_impl(
            leaf,
            1_u64,
            |_| {
                Ok((
                    RegularFileProbe {
                        identity: 1_u64,
                        is_regular_non_symlink: true,
                    },
                    (),
                ))
            },
            |_| Ok(PathBuf::from("/plugin/wasm/secret.rs")),
            |candidate| candidate == leaf,
        );
        assert!(matches!(escaped, Err(PluginError::InvalidRelativePath)));

        // 4. Genuine deletion reports AssetNotFound.
        let deleted = canonicalize_directory_asset_checked_impl(
            leaf,
            1_u64,
            |_| -> Result<(RegularFileProbe<u64>, ()), IoError> {
                Err(IoError::new(ErrorKind::NotFound, "missing"))
            },
            |_| Err(IoError::new(ErrorKind::NotFound, "missing")),
            |_| true,
        );
        assert!(matches!(deleted, Err(PluginError::AssetNotFound)));

        // 5. Symlink swap during canonicalize fails closed with InvalidRelativePath.
        let symlink_swap = canonicalize_directory_asset_checked_impl(
            leaf,
            1_u64,
            |_| {
                Ok((
                    RegularFileProbe {
                        identity: 99_u64,
                        is_regular_non_symlink: false,
                    },
                    (),
                ))
            },
            |_| Ok(PathBuf::from(r"\\?\C:\$Extend\$Deleted\001E000000012345")),
            |_| false,
        );
        assert!(matches!(
            symlink_swap,
            Err(PluginError::InvalidRelativePath)
        ));
    }

    #[cfg(unix)]
    #[test]
    fn unix_open_nofollow_nonblock_and_eloop_constants_are_nonzero() {
        assert_ne!(
            std::hint::black_box(UNIX_OPEN_NOFOLLOW_NONBLOCK),
            0,
            "UNIX_OPEN_NOFOLLOW_NONBLOCK must be non-zero on supported Unix targets"
        );
        assert_ne!(
            std::hint::black_box(UNIX_ERRNO_ELOOP),
            0,
            "UNIX_ERRNO_ELOOP must be non-zero on supported Unix targets"
        );
        assert!(
            is_symlink_open_error(&IoError::from_raw_os_error(UNIX_ERRNO_ELOOP)),
            "ELOOP raw OS error must be recognized as an O_NOFOLLOW symlink rejection"
        );
    }
}
