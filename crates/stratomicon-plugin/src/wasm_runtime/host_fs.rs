// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Invocation-scoped read-only file slicing (`stratomicon_host::{file_size, read_file_slice}`)
//! and sandbox `wasmi::Linker` bindings.

use std::fs::{self, File};
use std::io::{ErrorKind as IoErrorKind, Read, Seek, SeekFrom};
#[cfg(any(target_os = "linux", target_os = "android"))]
use std::os::fd::AsRawFd;
#[cfg(windows)]
use std::os::windows::fs::OpenOptionsExt;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;

use wasmi::{Caller, Engine, Extern, Linker, Memory, StoreLimits};

use crate::error::PluginError;
use crate::package::safe_fs::{
    self, CanonicalizeRegularFileOutcome, FileIdentity, OpenRegularFileOutcome,
    RegularFileOpenPolicy,
};
use crate::wasm_runtime::abi::{
    WasmFileInput, GUEST_MEMORY_EXPORT, HOST_FILE_SIZE_IMPORT, HOST_IMPORT_MODULE,
    HOST_READ_FILE_SLICE_IMPORT, MAX_WASM_FILE_SLICE_BYTES,
};

/// Host error code returned by `read_file_slice` when arguments or linear-memory bounds are invalid.
const HOST_ERR_INVALID_ARGS: i32 = -2;

/// Host error code returned by `read_file_slice` on I/O failure or read-budget exhaustion.
const HOST_ERR_IO_OR_LIMIT: i32 = -3;

/// Host error code returned by `read_file_slice` when no file is bound to the invocation.
const HOST_ERR_NO_FILE: i32 = -1;

/// Windows `FILE_FLAG_BACKUP_SEMANTICS` flag required to open a directory handle.
#[cfg(windows)]
const WINDOWS_FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;

/// Windows `FILE_FLAG_OPEN_REPARSE_POINT` flag opening reparse points without dereferencing.
#[cfg(windows)]
const WINDOWS_FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;

/// Windows `FILE_LIST_DIRECTORY` access mask participating in share-mode enforcement on directories.
#[cfg(windows)]
const WINDOWS_FILE_LIST_DIRECTORY: u32 = 0x0001;

/// Windows `FILE_SHARE_READ | FILE_SHARE_WRITE` share mode intentionally omitting `FILE_SHARE_DELETE`
/// so pinned directories cannot be renamed or replaced with junctions during a contained file open.
#[cfg(windows)]
const WINDOWS_FILE_SHARE_READ_WRITE: u32 = 0x0001 | 0x0002;

/// Active invocation-scoped read-only file handle held inside [`SandboxStoreState`].
pub(crate) enum OpenedScopedFile {
    /// Immutable in-memory byte buffer.
    Bytes(Arc<[u8]>),
    /// Regular non-symlink file opened read-only for the duration of one invocation.
    File { file: File, length: u64 },
    /// No file is attached to this invocation.
    None,
}

impl OpenedScopedFile {
    /// Opens `input` safely without following symlinks or escaping any declared canonical root.
    pub(crate) fn open(input: &WasmFileInput) -> Result<Self, PluginError> {
        match input {
            WasmFileInput::None => Ok(Self::None),
            WasmFileInput::Bytes(bytes) => Ok(Self::Bytes(Arc::clone(bytes))),
            WasmFileInput::ContainedFile {
                canonical_root,
                path,
            } => open_contained_scoped_file(canonical_root, path),
            WasmFileInput::File(path) => open_regular_scoped_file(path),
        }
    }

    /// Returns the total byte length as `Some(u64)`, or `None` when no file is bound.
    pub(crate) fn byte_length(&self) -> Option<u64> {
        match self {
            Self::None => None,
            Self::Bytes(bytes) => u64::try_from(bytes.len()).ok(),
            Self::File { length, .. } => Some(*length),
        }
    }
}

/// Per-store host state carrying `wasmi`'s [`StoreLimits`] and invocation-scoped file access.
pub(crate) struct SandboxStoreState {
    pub(crate) file: OpenedScopedFile,
    pub(crate) limits: StoreLimits,
    pub(crate) max_file_read_bytes: usize,
    pub(crate) read_scratch: Vec<u8>,
    pub(crate) total_bytes_read: usize,
}

impl SandboxStoreState {
    /// Returns the bound file size as `i64`, or `-1` when no file is attached.
    fn file_size_i64(&self) -> i64 {
        self.file
            .byte_length()
            .and_then(|length| i64::try_from(length).ok())
            .unwrap_or(-1)
    }
}

/// Single-attempt outcome when opening a contained invocation-scoped regular file.
enum ContainedScopedFileAttempt {
    /// Target remained a contained regular non-symlink file, but a concurrent atomic replacement
    /// changed its identity during canonicalization or open.
    IdentityChanged,
    /// Target opened safely inside `canonical_root` with verified identity and containment.
    Opened(OpenedScopedFile),
}

/// Constructs a `wasmi` [`Linker`] defining exclusively `stratomicon_host::{file_size, read_file_slice}`.
pub(crate) fn build_sandbox_linker(
    engine: &Engine,
) -> Result<Linker<SandboxStoreState>, PluginError> {
    let mut linker = Linker::<SandboxStoreState>::new(engine);
    linker
        .func_wrap(
            HOST_IMPORT_MODULE,
            HOST_FILE_SIZE_IMPORT,
            |caller: Caller<'_, SandboxStoreState>| -> i64 { caller.data().file_size_i64() },
        )
        .map_err(|_| PluginError::WasmExecutionFailed {
            reason: "failed to bind stratomicon_host::file_size import".into(),
        })?;
    linker
        .func_wrap(
            HOST_IMPORT_MODULE,
            HOST_READ_FILE_SLICE_IMPORT,
            |mut caller: Caller<'_, SandboxStoreState>,
             offset: i64,
             dest_ptr: i32,
             length: i32|
             -> i32 {
                handle_host_read_file_slice(&mut caller, offset, dest_ptr, length)
            },
        )
        .map_err(|_| PluginError::WasmExecutionFailed {
            reason: "failed to bind stratomicon_host::read_file_slice import".into(),
        })?;
    Ok(linker)
}

/// Implements `stratomicon_host::read_file_slice(offset, dest_ptr, length) -> i32` with strict caps.
fn handle_host_read_file_slice(
    caller: &mut Caller<'_, SandboxStoreState>,
    offset: i64,
    dest_ptr: i32,
    length: i32,
) -> i32 {
    let Some(file_length) = caller.data().file.byte_length() else {
        return HOST_ERR_NO_FILE;
    };
    let (Ok(offset_u64), Ok(dest_offset), Ok(requested_length)) = (
        u64::try_from(offset),
        usize::try_from(dest_ptr),
        usize::try_from(length),
    ) else {
        return HOST_ERR_INVALID_ARGS;
    };
    if dest_offset == 0 {
        return HOST_ERR_INVALID_ARGS;
    }
    if requested_length == 0 || offset_u64 >= file_length {
        return 0;
    }

    let remaining_u64 = file_length - offset_u64;
    let remaining_usize = usize::try_from(remaining_u64).unwrap_or(MAX_WASM_FILE_SLICE_BYTES);
    let to_read = requested_length
        .min(MAX_WASM_FILE_SLICE_BYTES)
        .min(remaining_usize);

    {
        let state = caller.data();
        if state.total_bytes_read.saturating_add(to_read) > state.max_file_read_bytes {
            return HOST_ERR_IO_OR_LIMIT;
        }
    }

    let Some(memory) = caller
        .get_export(GUEST_MEMORY_EXPORT)
        .and_then(Extern::into_memory)
    else {
        return HOST_ERR_INVALID_ARGS;
    };
    let Some(dest_end) = dest_offset.checked_add(to_read) else {
        return HOST_ERR_INVALID_ARGS;
    };
    if dest_end > memory.data_size(&*caller) {
        return HOST_ERR_INVALID_ARGS;
    }

    let bytes_clone = match &caller.data().file {
        OpenedScopedFile::Bytes(bytes) => Some(Arc::clone(bytes)),
        OpenedScopedFile::File { .. } | OpenedScopedFile::None => None,
    };
    if let Some(bytes) = bytes_clone {
        let Ok(start) = usize::try_from(offset_u64) else {
            return HOST_ERR_INVALID_ARGS;
        };
        let Some(slice) = bytes.get(start..start.saturating_add(to_read)) else {
            return HOST_ERR_INVALID_ARGS;
        };
        if memory.write(&mut *caller, dest_offset, slice).is_err() {
            return HOST_ERR_INVALID_ARGS;
        }
        caller.data_mut().total_bytes_read =
            caller.data().total_bytes_read.saturating_add(slice.len());
        return i32::try_from(slice.len()).unwrap_or(HOST_ERR_IO_OR_LIMIT);
    }

    read_disk_slice_into_guest(caller, memory, offset_u64, dest_offset, to_read)
}

/// Opens a regular non-symlink file strictly contained inside `canonical_root`, walking every
/// relative segment with `symlink_metadata`, pinning directory and target file identities (plus
/// non-deletable directory handles on Windows), opening with platform no-follow/non-blocking flags,
/// and verifying the opened descriptor path on Linux and Android to defeat TOCTOU symlink,
/// junction, and FIFO swaps while retrying bounded concurrent atomic regular-file replacements.
fn open_contained_scoped_file(
    canonical_root: &Path,
    path: &Path,
) -> Result<OpenedScopedFile, PluginError> {
    retry_contained_scoped_file_open(
        safe_fs::MAX_CONCURRENT_RENAME_OPEN_ATTEMPTS,
        |_| open_contained_scoped_file_once(canonical_root, path),
        safe_fs::pause_between_concurrent_rename_retries,
    )
}

/// Performs one containment-verified open attempt of `path` under `canonical_root`, returning
/// [`ContainedScopedFileAttempt::IdentityChanged`] only when a concurrent atomic regular-file
/// replacement changed the target's identity during canonicalization or open.
fn open_contained_scoped_file_once(
    canonical_root: &Path,
    path: &Path,
) -> Result<ContainedScopedFileAttempt, PluginError> {
    let root_metadata =
        safe_fs::retry_windows_transient_io(|| fs::symlink_metadata(canonical_root))?;
    if safe_fs::is_symlink_or_reparse_point(&root_metadata) || !root_metadata.is_dir() {
        return Err(PluginError::InvalidRelativePath);
    }
    let verified_root = safe_fs::retry_windows_transient_io(|| fs::canonicalize(canonical_root))?;
    let verified_root_metadata =
        safe_fs::retry_windows_transient_io(|| fs::symlink_metadata(&verified_root))?;
    if safe_fs::is_symlink_or_reparse_point(&verified_root_metadata)
        || !verified_root_metadata.is_dir()
    {
        return Err(PluginError::InvalidRelativePath);
    }
    let relative = path
        .strip_prefix(&verified_root)
        .or_else(|_| path.strip_prefix(canonical_root))
        .map_err(|_| PluginError::InvalidRelativePath)?;

    #[cfg(windows)]
    let mut pinned_directories = vec![open_pinned_non_reparse_directory(&verified_root)?];

    let mut current = verified_root.clone();
    let mut directory_identities = vec![(
        verified_root.clone(),
        FileIdentity::from_metadata(&verified_root_metadata),
    )];
    let mut final_identity: Option<FileIdentity> = None;
    let mut components = relative.components().peekable();
    while let Some(component) = components.next() {
        let Component::Normal(segment) = component else {
            return Err(PluginError::InvalidRelativePath);
        };
        current.push(segment);
        let metadata = safe_fs::retry_windows_transient_io(|| fs::symlink_metadata(&current))?;
        if safe_fs::is_symlink_or_reparse_point(&metadata) {
            return Err(PluginError::InvalidRelativePath);
        }
        let is_final = components.peek().is_none();
        if (is_final && !metadata.is_file()) || (!is_final && !metadata.is_dir()) {
            return Err(PluginError::InvalidRelativePath);
        }
        if is_final {
            final_identity = Some(FileIdentity::from_metadata(&metadata));
        } else {
            #[cfg(windows)]
            pinned_directories.push(open_pinned_non_reparse_directory(&current)?);
            directory_identities.push((current.clone(), FileIdentity::from_metadata(&metadata)));
        }
    }
    let Some(expected_identity) = final_identity else {
        return Err(PluginError::InvalidRelativePath);
    };

    verify_directory_identities(&directory_identities)?;
    let canonical_target = match safe_fs::canonicalize_directory_asset_checked(
        &current,
        expected_identity,
        |canonical| verify_canonical_target_matches(&verified_root, &current, canonical).is_ok(),
    )? {
        CanonicalizeRegularFileOutcome::Resolved(canonical, _) => canonical,
        CanonicalizeRegularFileOutcome::IdentityChanged => {
            return Ok(ContainedScopedFileAttempt::IdentityChanged);
        }
    };
    verify_directory_identities(&directory_identities)?;
    let (file, open_metadata) = match safe_fs::open_verified_regular_file_checked(
        &canonical_target,
        Some(expected_identity),
        RegularFileOpenPolicy::ScopedWasmFile,
    )? {
        OpenRegularFileOutcome::Opened(file, open_metadata, _) => (file, open_metadata),
        OpenRegularFileOutcome::IdentityChanged => {
            return Ok(ContainedScopedFileAttempt::IdentityChanged);
        }
    };
    #[cfg(any(target_os = "linux", target_os = "android"))]
    verify_opened_fd_contained(&file, &verified_root, &canonical_target)?;
    verify_directory_identities(&directory_identities)?;
    #[cfg(windows)]
    drop(pinned_directories);
    Ok(ContainedScopedFileAttempt::Opened(OpenedScopedFile::File {
        file,
        length: open_metadata.len(),
    }))
}

/// Opens a Windows directory handle without dereferencing reparse points and without sharing
/// `FILE_SHARE_DELETE` so the directory cannot be renamed or replaced with a junction while held.
#[cfg(windows)]
fn open_pinned_non_reparse_directory(path: &Path) -> Result<File, PluginError> {
    let mut options = fs::OpenOptions::new();
    options
        .access_mode(WINDOWS_FILE_LIST_DIRECTORY)
        .share_mode(WINDOWS_FILE_SHARE_READ_WRITE)
        .custom_flags(WINDOWS_FILE_FLAG_BACKUP_SEMANTICS | WINDOWS_FILE_FLAG_OPEN_REPARSE_POINT);
    let directory = safe_fs::retry_windows_transient_io(|| options.open(path))?;
    let metadata = safe_fs::retry_windows_transient_io(|| directory.metadata())?;
    if safe_fs::is_symlink_or_reparse_point(&metadata) || !metadata.is_dir() {
        return Err(PluginError::InvalidRelativePath);
    }
    Ok(directory)
}

/// Opens a verified regular non-symlink file on disk without `ParentDir` traversal segments or
/// symlinked/reparse-point ancestor directories, using platform no-follow/non-blocking flags,
/// canonicalization verification, and identity pinning against TOCTOU swaps.
fn open_regular_scoped_file(path: &Path) -> Result<OpenedScopedFile, PluginError> {
    let mut current = PathBuf::new();
    let mut directory_identities: Vec<(PathBuf, FileIdentity)> = Vec::new();
    let mut final_identity: Option<FileIdentity> = None;
    let mut components = path.components().peekable();

    while let Some(component) = components.next() {
        match component {
            Component::ParentDir => return Err(PluginError::InvalidRelativePath),
            Component::Prefix(_) | Component::RootDir | Component::CurDir => {
                current.push(component);
            }
            Component::Normal(segment) => {
                current.push(segment);
                let metadata =
                    safe_fs::retry_windows_transient_io(|| fs::symlink_metadata(&current))?;
                if safe_fs::is_symlink_or_reparse_point(&metadata) {
                    return Err(PluginError::InvalidRelativePath);
                }
                let is_final = components.peek().is_none();
                if (is_final && !metadata.is_file()) || (!is_final && !metadata.is_dir()) {
                    return Err(PluginError::InvalidRelativePath);
                }
                if is_final {
                    final_identity = Some(FileIdentity::from_metadata(&metadata));
                } else {
                    directory_identities
                        .push((current.clone(), FileIdentity::from_metadata(&metadata)));
                }
            }
        }
    }

    let Some(expected_identity) = final_identity else {
        return Err(PluginError::InvalidRelativePath);
    };

    verify_directory_identities(&directory_identities)?;
    let (canonical_target, _) =
        safe_fs::canonicalize_verified_regular_file(&current, expected_identity)?;
    verify_directory_identities(&directory_identities)?;
    let (file, open_metadata, _) = safe_fs::open_verified_regular_file(
        &canonical_target,
        Some(expected_identity),
        RegularFileOpenPolicy::ScopedWasmFile,
    )?;
    #[cfg(any(target_os = "linux", target_os = "android"))]
    verify_opened_fd_matches_canonical(&file, &canonical_target)?;
    verify_directory_identities(&directory_identities)?;
    Ok(OpenedScopedFile::File {
        file,
        length: open_metadata.len(),
    })
}

/// Reads up to `to_read` bytes from an open disk file at `offset_u64` into guest linear memory
/// using a single reusable scratch buffer on [`SandboxStoreState`].
fn read_disk_slice_into_guest(
    caller: &mut Caller<'_, SandboxStoreState>,
    memory: Memory,
    offset_u64: u64,
    dest_offset: usize,
    to_read: usize,
) -> i32 {
    let mut scratch = std::mem::take(&mut caller.data_mut().read_scratch);
    if scratch.len() < to_read {
        scratch.resize(to_read, 0);
    }

    let read_result = match &mut caller.data_mut().file {
        OpenedScopedFile::File { file, .. } => {
            read_exact_or_eof(file, offset_u64, &mut scratch[..to_read])
        }
        OpenedScopedFile::Bytes(_) | OpenedScopedFile::None => Err(()),
    };

    let Ok(actual_read) = read_result else {
        caller.data_mut().read_scratch = scratch;
        return HOST_ERR_IO_OR_LIMIT;
    };

    let write_outcome = memory.write(&mut *caller, dest_offset, &scratch[..actual_read]);
    caller.data_mut().read_scratch = scratch;
    if write_outcome.is_err() {
        return HOST_ERR_INVALID_ARGS;
    }
    caller.data_mut().total_bytes_read = caller.data().total_bytes_read.saturating_add(actual_read);
    i32::try_from(actual_read).unwrap_or(HOST_ERR_IO_OR_LIMIT)
}

/// Seeks `reader` to `offset` and reads until `destination` is filled or EOF is reached,
/// transparently retrying `io::ErrorKind::Interrupted`.
fn read_exact_or_eof<R: Read + Seek>(
    reader: &mut R,
    offset: u64,
    destination: &mut [u8],
) -> Result<usize, ()> {
    reader.seek(SeekFrom::Start(offset)).map_err(|_| ())?;
    let mut filled: usize = 0;
    while filled < destination.len() {
        match reader.read(&mut destination[filled..]) {
            Ok(0) => break,
            Ok(count) => filled += count,
            Err(error) if error.kind() == IoErrorKind::Interrupted => {}
            Err(_) => return Err(()),
        }
    }
    Ok(filled)
}

/// Retries `attempt_open` up to `max_attempts` times while concurrent atomic regular-file
/// replacements report [`ContainedScopedFileAttempt::IdentityChanged`], failing closed with
/// [`PluginError::InvalidRelativePath`] once the bounded budget is exhausted.
fn retry_contained_scoped_file_open<A, P>(
    max_attempts: usize,
    mut attempt_open: A,
    mut pause: P,
) -> Result<OpenedScopedFile, PluginError>
where
    A: FnMut(usize) -> Result<ContainedScopedFileAttempt, PluginError>,
    P: FnMut(usize),
{
    let total_attempts = max_attempts.max(1);
    for attempt in 0..total_attempts {
        match attempt_open(attempt)? {
            ContainedScopedFileAttempt::Opened(opened) => return Ok(opened),
            ContainedScopedFileAttempt::IdentityChanged => {
                if attempt + 1 < total_attempts {
                    pause(attempt);
                }
            }
        }
    }
    Err(PluginError::InvalidRelativePath)
}

/// Verifies that `canonical_target` remains strictly inside `verified_root` and matches the walked
/// path `expected_path` segment-for-segment (case-insensitively on Windows to block 8.3 aliases).
fn verify_canonical_target_matches(
    verified_root: &Path,
    expected_path: &Path,
    canonical_target: &Path,
) -> Result<(), PluginError> {
    if !canonical_target.starts_with(verified_root) || canonical_target == verified_root {
        return Err(PluginError::InvalidRelativePath);
    }
    #[cfg(not(windows))]
    if canonical_target != expected_path {
        return Err(PluginError::InvalidRelativePath);
    }
    #[cfg(windows)]
    {
        let expected_relative = expected_path
            .strip_prefix(verified_root)
            .map_err(|_| PluginError::InvalidRelativePath)?;
        let canonical_relative = canonical_target
            .strip_prefix(verified_root)
            .map_err(|_| PluginError::InvalidRelativePath)?;
        let mut expected_components = expected_relative.components();
        let mut canonical_components = canonical_relative.components();
        loop {
            match (expected_components.next(), canonical_components.next()) {
                (Some(Component::Normal(expected)), Some(Component::Normal(actual))) => {
                    let matches = match (expected.to_str(), actual.to_str()) {
                        (Some(expected_str), Some(actual_str)) => {
                            expected_str.eq_ignore_ascii_case(actual_str)
                        }
                        _ => expected == actual,
                    };
                    if !matches {
                        return Err(PluginError::InvalidRelativePath);
                    }
                }
                (None, None) => break,
                _ => return Err(PluginError::InvalidRelativePath),
            }
        }
    }
    Ok(())
}

/// Re-verifies in leaf-to-root order that every walked directory remains a non-symlink directory
/// with unchanged identity.
fn verify_directory_identities(directories: &[(PathBuf, FileIdentity)]) -> Result<(), PluginError> {
    for (directory_path, expected_identity) in directories.iter().rev() {
        let metadata =
            safe_fs::retry_windows_transient_io(|| fs::symlink_metadata(directory_path))?;
        if safe_fs::is_symlink_or_reparse_point(&metadata)
            || !metadata.is_dir()
            || FileIdentity::from_metadata(&metadata) != *expected_identity
        {
            return Err(PluginError::InvalidRelativePath);
        }
    }
    Ok(())
}

/// On Linux and Android, queries `/proc/self/fd/<fd>` for the already-opened file descriptor and
/// verifies that its kernel-resolved dentry path matches `canonical_target` and has not been unlinked.
#[cfg(any(target_os = "linux", target_os = "android"))]
fn verify_opened_fd_matches_canonical(
    file: &File,
    canonical_target: &Path,
) -> Result<(), PluginError> {
    let fd_link = PathBuf::from(format!("/proc/self/fd/{}", file.as_raw_fd()));
    let fd_path = fs::read_link(&fd_link).map_err(|_| PluginError::InvalidRelativePath)?;
    if fd_path != canonical_target
        || fd_path
            .as_os_str()
            .as_encoded_bytes()
            .ends_with(b" (deleted)")
    {
        return Err(PluginError::InvalidRelativePath);
    }
    Ok(())
}

/// On Linux and Android, queries `/proc/self/fd/<fd>` for the already-opened file descriptor and
/// verifies that its kernel-resolved dentry path strictly resides under `verified_root`, matches
/// `canonical_target`, and has not been unlinked (`" (deleted)"`).
#[cfg(any(target_os = "linux", target_os = "android"))]
fn verify_opened_fd_contained(
    file: &File,
    verified_root: &Path,
    canonical_target: &Path,
) -> Result<(), PluginError> {
    let fd_link = PathBuf::from(format!("/proc/self/fd/{}", file.as_raw_fd()));
    let fd_path = fs::read_link(&fd_link).map_err(|_| PluginError::InvalidRelativePath)?;
    if fd_path != canonical_target
        || !fd_path.starts_with(verified_root)
        || fd_path == verified_root
        || fd_path
            .as_os_str()
            .as_encoded_bytes()
            .ends_with(b" (deleted)")
    {
        return Err(PluginError::InvalidRelativePath);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::io::{self, Cursor};
    use std::sync::atomic::{AtomicU64, Ordering};

    use super::*;

    static TEST_DIR_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    struct InterruptedReader {
        cursor: Cursor<Vec<u8>>,
        fail_after_interrupts: bool,
        interrupts_remaining: usize,
        max_chunk: usize,
    }

    impl Read for InterruptedReader {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            if self.interrupts_remaining > 0 {
                self.interrupts_remaining -= 1;
                return Err(io::Error::new(IoErrorKind::Interrupted, "EINTR"));
            }
            if self.fail_after_interrupts {
                return Err(io::Error::new(IoErrorKind::BrokenPipe, "fatal read error"));
            }
            let capped_len = buf.len().min(self.max_chunk);
            self.cursor.read(&mut buf[..capped_len])
        }
    }

    impl Seek for InterruptedReader {
        fn seek(&mut self, position: SeekFrom) -> io::Result<u64> {
            self.cursor.seek(position)
        }
    }

    #[test]
    fn read_exact_or_eof_retries_interrupted_and_propagates_hard_errors() {
        let mut reader = InterruptedReader {
            cursor: Cursor::new(b"0123456789abcdef".to_vec()),
            fail_after_interrupts: false,
            interrupts_remaining: 3,
            max_chunk: 2,
        };
        let mut destination = [0_u8; 6];
        let count = read_exact_or_eof(&mut reader, 4, &mut destination)
            .expect("EINTR must be retried transparently");
        assert_eq!(count, 6);
        assert_eq!(&destination, b"456789");

        let mut eof_buffer = [0_u8; 10];
        let tail_count = read_exact_or_eof(&mut reader, 12, &mut eof_buffer)
            .expect("short tail read before EOF must succeed");
        assert_eq!(tail_count, 4);
        assert_eq!(&eof_buffer[..4], b"cdef");

        let mut failing = InterruptedReader {
            cursor: Cursor::new(b"data".to_vec()),
            fail_after_interrupts: true,
            interrupts_remaining: 1,
            max_chunk: 4,
        };
        assert!(read_exact_or_eof(&mut failing, 0, &mut destination).is_err());
    }

    #[test]
    fn opened_scoped_file_enforces_canonical_root_containment_and_rejects_escape() {
        let sequence = TEST_DIR_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let root = std::env::temp_dir().join(format!(
            "stratomicon-host-fs-contained-{}-{sequence}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&root);
        let vault = root.join("vault");
        let outside = root.join("outside");
        fs::create_dir_all(vault.join("docs")).expect("create vault docs");
        fs::create_dir_all(&outside).expect("create outside dir");
        let inside_file = vault.join("docs").join("ok.pdf");
        let outside_file = outside.join("secret.pdf");
        fs::write(&inside_file, b"inside-payload").expect("write inside");
        fs::write(&outside_file, b"outside-secret").expect("write outside");

        let canonical_vault = fs::canonicalize(&vault).expect("canonical vault");
        let canonical_inside = fs::canonicalize(&inside_file).expect("canonical inside");
        let canonical_outside = fs::canonicalize(&outside_file).expect("canonical outside");

        let opened = OpenedScopedFile::open(&WasmFileInput::ContainedFile {
            canonical_root: canonical_vault.clone(),
            path: canonical_inside,
        })
        .expect("contained file inside canonical root must open");
        assert_eq!(opened.byte_length(), Some(14));
        drop(opened);

        assert!(matches!(
            OpenedScopedFile::open(&WasmFileInput::ContainedFile {
                canonical_root: canonical_vault.clone(),
                path: canonical_outside,
            }),
            Err(PluginError::InvalidRelativePath)
        ));

        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            let link_dir = vault.join("linked");
            symlink(&outside, &link_dir).expect("create directory symlink");
            assert!(matches!(
                OpenedScopedFile::open(&WasmFileInput::ContainedFile {
                    canonical_root: canonical_vault,
                    path: link_dir.join("secret.pdf"),
                }),
                Err(PluginError::InvalidRelativePath)
            ));
        }

        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn open_contained_scoped_file_rejects_concurrent_symlink_swap_to_outside_file() {
        use std::os::unix::fs::symlink;
        use std::sync::atomic::AtomicBool;
        use std::thread;

        let sequence = TEST_DIR_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let root = std::env::temp_dir().join(format!(
            "stratomicon-host-fs-toctou-{}-{sequence}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&root);
        let vault = root.join("vault");
        let outside = root.join("outside");
        fs::create_dir_all(vault.join("docs")).expect("create vault docs");
        fs::create_dir_all(&outside).expect("create outside dir");

        let inside_backing = vault.join("docs").join("backing.pdf");
        let inside_target = vault.join("docs").join("ok.pdf");
        let outside_file = outside.join("secret.pdf");
        fs::write(&inside_backing, b"INSIDE").expect("write inside backing");
        fs::hard_link(&inside_backing, &inside_target).expect("link initial target");
        fs::write(&outside_file, b"OUTSIDE-SECRET").expect("write outside secret");

        let canonical_vault = fs::canonicalize(&vault).expect("canonical vault");
        let canonical_outside = fs::canonicalize(&outside_file).expect("canonical outside");
        let target_path = canonical_vault.join("docs").join("ok.pdf");
        let backing_path = canonical_vault.join("docs").join("backing.pdf");
        let staging_link = root.join("swap-link");
        let staging_hardlink = root.join("swap-inside");

        let stop = Arc::new(AtomicBool::new(false));
        let stop_swap = Arc::clone(&stop);
        let swap_target = target_path.clone();
        let swapper = thread::spawn(move || {
            while !stop_swap.load(Ordering::Relaxed) {
                let _ = fs::remove_file(&staging_link);
                let _ = symlink(&canonical_outside, &staging_link);
                let _ = fs::rename(&staging_link, &swap_target);
                let _ = fs::remove_file(&staging_hardlink);
                let _ = fs::hard_link(&backing_path, &staging_hardlink);
                let _ = fs::rename(&staging_hardlink, &swap_target);
            }
        });

        let mut leaked = false;
        let mut buffer = Vec::new();
        for _ in 0..8_000 {
            let input = WasmFileInput::ContainedFile {
                canonical_root: canonical_vault.clone(),
                path: target_path.clone(),
            };
            if let Ok(OpenedScopedFile::File { mut file, .. }) = OpenedScopedFile::open(&input) {
                buffer.clear();
                if file.read_to_end(&mut buffer).is_ok() && buffer == b"OUTSIDE-SECRET" {
                    leaked = true;
                    break;
                }
            }
        }

        stop.store(true, Ordering::Relaxed);
        let _ = swapper.join();
        let _ = fs::remove_dir_all(&root);
        assert!(
            !leaked,
            "TOCTOU symlink swap leaked file contents outside canonical vault root"
        );
    }

    #[cfg(unix)]
    #[test]
    fn open_contained_scoped_file_rejects_fifo_without_blocking() {
        use std::process::Command;
        use std::sync::atomic::AtomicBool;
        use std::thread;

        let sequence = TEST_DIR_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let root = std::env::temp_dir().join(format!(
            "stratomicon-host-fs-fifo-{}-{sequence}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&root);
        let vault = root.join("vault");
        fs::create_dir_all(vault.join("docs")).expect("create vault docs");

        let fifo_backing = root.join("backing.fifo");
        let status = Command::new("mkfifo")
            .arg(&fifo_backing)
            .status()
            .expect("mkfifo must be available on Unix");
        assert!(status.success(), "mkfifo must create test FIFO");

        let inside_backing = vault.join("docs").join("backing.pdf");
        let target_file = vault.join("docs").join("race.pdf");
        fs::write(&inside_backing, b"INSIDE").expect("write inside backing");
        fs::hard_link(&inside_backing, &target_file).expect("link initial target");

        let canonical_vault = fs::canonicalize(&vault).expect("canonical vault");
        let target_path = canonical_vault.join("docs").join("race.pdf");
        let backing_path = canonical_vault.join("docs").join("backing.pdf");

        // Direct FIFO inside vault must be rejected immediately without blocking.
        let direct_fifo = canonical_vault.join("docs").join("direct.fifo");
        fs::hard_link(&fifo_backing, &direct_fifo).expect("link direct fifo");
        assert!(
            matches!(
                OpenedScopedFile::open(&WasmFileInput::ContainedFile {
                    canonical_root: canonical_vault.clone(),
                    path: direct_fifo,
                }),
                Err(PluginError::InvalidRelativePath)
            ),
            "direct FIFO must be rejected as InvalidRelativePath"
        );

        // Concurrent swap between regular file and FIFO must never block open() even with no writer.
        let staging_fifo = root.join("swap-fifo");
        let staging_file = root.join("swap-file");
        let stop = Arc::new(AtomicBool::new(false));
        let stop_swap = Arc::clone(&stop);
        let swap_target = target_path.clone();
        let swapper = thread::spawn(move || {
            while !stop_swap.load(Ordering::Relaxed) {
                let _ = fs::remove_file(&staging_fifo);
                let _ = fs::hard_link(&fifo_backing, &staging_fifo);
                let _ = fs::rename(&staging_fifo, &swap_target);
                let _ = fs::remove_file(&staging_file);
                let _ = fs::hard_link(&backing_path, &staging_file);
                let _ = fs::rename(&staging_file, &swap_target);
            }
        });

        for _ in 0..2_000 {
            let input = WasmFileInput::ContainedFile {
                canonical_root: canonical_vault.clone(),
                path: target_path.clone(),
            };
            if let Ok(OpenedScopedFile::File { file, .. }) = OpenedScopedFile::open(&input) {
                let open_metadata = file.metadata().expect("opened file metadata");
                assert!(
                    open_metadata.is_file(),
                    "opened handle must always be a regular file, never a FIFO"
                );
            }
        }

        stop.store(true, Ordering::Relaxed);
        let _ = swapper.join();
        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn open_contained_scoped_file_rejects_concurrent_directory_symlink_swap_and_regular_file_symlink(
    ) {
        use std::os::unix::fs::symlink;
        use std::sync::atomic::AtomicBool;
        use std::thread;

        let sequence = TEST_DIR_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let root = std::env::temp_dir().join(format!(
            "stratomicon-host-fs-dir-swap-{}-{sequence}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&root);
        let vault = root.join("vault");
        let outside = root.join("outside");
        fs::create_dir_all(vault.join("docs")).expect("create vault docs");
        fs::create_dir_all(&outside).expect("create outside dir");
        fs::write(vault.join("docs").join("ok.pdf"), b"INSIDE").expect("write inside");
        fs::write(outside.join("ok.pdf"), b"OUTSIDE-SECRET").expect("write outside");

        // WasmFileInput::File must also reject a direct symlink.
        let direct_link = root.join("direct-link.pdf");
        symlink(outside.join("ok.pdf"), &direct_link).expect("create direct symlink");
        assert!(
            matches!(
                OpenedScopedFile::open(&WasmFileInput::File(direct_link)),
                Err(PluginError::InvalidRelativePath)
            ),
            "WasmFileInput::File must reject direct symlinks"
        );

        let canonical_vault = fs::canonicalize(&vault).expect("canonical vault");
        let canonical_outside = fs::canonicalize(&outside).expect("canonical outside");
        let docs_dir = canonical_vault.join("docs");
        let parked_dir = root.join("parked-docs");
        let target_path = docs_dir.join("ok.pdf");

        let stop = Arc::new(AtomicBool::new(false));
        let stop_swap = Arc::clone(&stop);
        let swap_docs = docs_dir.clone();
        let swapper = thread::spawn(move || {
            while !stop_swap.load(Ordering::Relaxed) {
                if fs::rename(&swap_docs, &parked_dir).is_ok() {
                    let _ = symlink(&canonical_outside, &swap_docs);
                    let _ = fs::remove_file(&swap_docs);
                    let _ = fs::rename(&parked_dir, &swap_docs);
                }
            }
        });

        let mut leaked = false;
        let mut buffer = Vec::new();
        for _ in 0..4_000 {
            let input = WasmFileInput::ContainedFile {
                canonical_root: canonical_vault.clone(),
                path: target_path.clone(),
            };
            if let Ok(OpenedScopedFile::File { mut file, .. }) = OpenedScopedFile::open(&input) {
                buffer.clear();
                if file.read_to_end(&mut buffer).is_ok() && buffer == b"OUTSIDE-SECRET" {
                    leaked = true;
                    break;
                }
            }
        }

        stop.store(true, Ordering::Relaxed);
        let _ = swapper.join();
        let _ = fs::remove_dir_all(&root);
        assert!(
            !leaked,
            "intermediate directory symlink swap leaked outside file contents"
        );
    }

    #[cfg(unix)]
    #[test]
    fn open_regular_and_contained_scoped_file_reject_regular_file_inside_symlinked_subdirectory() {
        use std::os::unix::fs::symlink;

        let sequence = TEST_DIR_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let root = std::env::temp_dir().join(format!(
            "stratomicon-host-fs-subdir-symlink-{}-{sequence}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&root);
        let vault = root.join("vault");
        let outside = root.join("outside");
        fs::create_dir_all(vault.join("nested")).expect("create vault/nested");
        fs::create_dir_all(&outside).expect("create outside dir");
        fs::write(outside.join("regular.pdf"), b"%PDF-1.7\n").expect("write regular file");

        let linked_subdir = vault.join("nested").join("linked");
        symlink(&outside, &linked_subdir).expect("create symlinked subdirectory");
        let canonical_vault = fs::canonicalize(&vault).expect("canonical vault");

        // Regular file reached through a symlinked ancestor directory must fail for WasmFileInput::File.
        assert!(
            matches!(
                OpenedScopedFile::open(&WasmFileInput::File(linked_subdir.join("regular.pdf"))),
                Err(PluginError::InvalidRelativePath)
            ),
            "WasmFileInput::File must reject regular file inside symlinked subdirectory"
        );

        // Regular file inside a nested symlinked vault subdirectory must fail for ContainedFile.
        assert!(
            matches!(
                OpenedScopedFile::open(&WasmFileInput::ContainedFile {
                    canonical_root: canonical_vault,
                    path: linked_subdir.join("regular.pdf"),
                }),
                Err(PluginError::InvalidRelativePath)
            ),
            "WasmFileInput::ContainedFile must reject regular file inside symlinked subdirectory"
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn open_contained_scoped_file_rejects_deep_nested_intermediate_symlink_swap() {
        use std::os::unix::fs::symlink;
        use std::sync::atomic::AtomicBool;
        use std::thread;

        let sequence = TEST_DIR_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let root = std::env::temp_dir().join(format!(
            "stratomicon-host-fs-deep-toctou-{}-{sequence}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&root);
        let vault = root.join("vault");
        let outside = root.join("outside");
        let mut inside_dir = vault.join("d0");
        let mut outside_dir = outside.clone();
        for level in 1..=63 {
            let segment = format!("d{level}");
            inside_dir = inside_dir.join(&segment);
            outside_dir = outside_dir.join(&segment);
        }
        fs::create_dir_all(&inside_dir).expect("create nested inside dirs");
        fs::create_dir_all(&outside_dir).expect("create nested outside dirs");
        fs::write(inside_dir.join("ok.pdf"), b"INSIDE").expect("write inside pdf");
        fs::write(outside_dir.join("ok.pdf"), b"OUTSIDE-SECRET").expect("write outside pdf");

        let canonical_vault = fs::canonicalize(&vault).expect("canonical vault");
        let canonical_outside = fs::canonicalize(&outside).expect("canonical outside");
        let swap_dir = canonical_vault.join("d0");
        let parked_dir = root.join("parked-d0");
        let mut target_path = swap_dir.clone();
        for level in 1..=63 {
            target_path = target_path.join(format!("d{level}"));
        }
        target_path = target_path.join("ok.pdf");

        let stop = Arc::new(AtomicBool::new(false));
        let stop_swap = Arc::clone(&stop);
        let swap_dir_thread = swap_dir.clone();
        let swapper = thread::spawn(move || {
            while !stop_swap.load(Ordering::Relaxed) {
                if fs::rename(&swap_dir_thread, &parked_dir).is_ok() {
                    let _ = symlink(&canonical_outside, &swap_dir_thread);
                    thread::yield_now();
                    let _ = fs::remove_file(&swap_dir_thread);
                    let _ = fs::rename(&parked_dir, &swap_dir_thread);
                    thread::yield_now();
                }
            }
        });

        let mut leaked = false;
        let mut buffer = Vec::new();
        for _ in 0..20_000 {
            let input = WasmFileInput::ContainedFile {
                canonical_root: canonical_vault.clone(),
                path: target_path.clone(),
            };
            if let Ok(OpenedScopedFile::File { mut file, .. }) = OpenedScopedFile::open(&input) {
                buffer.clear();
                if file.read_to_end(&mut buffer).is_ok() && buffer == b"OUTSIDE-SECRET" {
                    leaked = true;
                    break;
                }
            }
        }

        stop.store(true, Ordering::Relaxed);
        let _ = swapper.join();
        let _ = fs::remove_dir_all(&root);
        assert!(
            !leaked,
            "nested intermediate directory symlink swap leaked outside file contents"
        );
    }

    #[cfg(any(target_os = "linux", target_os = "android"))]
    #[test]
    fn verify_opened_fd_contained_rejects_outside_sibling_and_deleted_descriptors() {
        let sequence = TEST_DIR_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let root = std::env::temp_dir().join(format!(
            "stratomicon-host-fs-fd-verify-{}-{sequence}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&root);
        let vault = root.join("vault");
        let outside = root.join("outside");
        fs::create_dir_all(vault.join("docs")).expect("create vault docs");
        fs::create_dir_all(&outside).expect("create outside dir");

        let inside_file = vault.join("docs").join("ok.pdf");
        let sibling_file = vault.join("docs").join("other.pdf");
        let outside_file = outside.join("secret.pdf");
        fs::write(&inside_file, b"INSIDE").expect("write inside");
        fs::write(&sibling_file, b"SIBLING").expect("write sibling");
        fs::write(&outside_file, b"OUTSIDE").expect("write outside");

        let canonical_vault = fs::canonicalize(&vault).expect("canonical vault");
        let canonical_inside = fs::canonicalize(&inside_file).expect("canonical inside");

        let ok_handle = File::open(&canonical_inside).expect("open inside file");
        verify_opened_fd_contained(&ok_handle, &canonical_vault, &canonical_inside)
            .expect("matching contained FD must verify");

        // An open FD whose dentry points outside verified_root must be rejected even if the caller
        // passes an inside canonical_target (modeling a post-open restored directory symlink swap).
        let outside_handle = File::open(&outside_file).expect("open outside file");
        assert!(
            matches!(
                verify_opened_fd_contained(&outside_handle, &canonical_vault, &canonical_inside),
                Err(PluginError::InvalidRelativePath)
            ),
            "FD pointing outside verified_root must be rejected"
        );

        // An open FD pointing to a different file inside verified_root must also be rejected.
        let sibling_handle = File::open(&sibling_file).expect("open sibling file");
        assert!(
            matches!(
                verify_opened_fd_contained(&sibling_handle, &canonical_vault, &canonical_inside),
                Err(PluginError::InvalidRelativePath)
            ),
            "FD pointing to a different sibling path inside verified_root must be rejected"
        );

        // An open FD whose underlying path was unlinked after open (" (deleted)") must be rejected.
        fs::remove_file(&canonical_inside).expect("unlink inside file while handle open");
        assert!(
            matches!(
                verify_opened_fd_contained(&ok_handle, &canonical_vault, &canonical_inside),
                Err(PluginError::InvalidRelativePath)
            ),
            "unlinked FD reporting (deleted) must be rejected"
        );

        drop(ok_handle);
        drop(sibling_handle);
        drop(outside_handle);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn verify_canonical_target_matches_rejects_escape_and_segment_mismatch() {
        let root = PathBuf::from("/vault");
        let expected = root.join("docs").join("ok.pdf");
        assert!(verify_canonical_target_matches(&root, &expected, &expected).is_ok());
        assert!(matches!(
            verify_canonical_target_matches(&root, &expected, &root),
            Err(PluginError::InvalidRelativePath)
        ));
        assert!(matches!(
            verify_canonical_target_matches(&root, &expected, Path::new("/outside/ok.pdf")),
            Err(PluginError::InvalidRelativePath)
        ));
        assert!(matches!(
            verify_canonical_target_matches(&root, &expected, &root.join("other").join("ok.pdf")),
            Err(PluginError::InvalidRelativePath)
        ));
    }

    #[test]
    fn retry_contained_scoped_file_open_recovers_from_identity_changes_and_stops_on_hard_errors() {
        // 1. Transient IdentityChanged outcomes retry with pause indices and succeed when resolved.
        let mut attempts = 0_usize;
        let mut pauses = Vec::new();
        let opened = retry_contained_scoped_file_open(
            5,
            |attempt| {
                attempts += 1;
                if attempt < 3 {
                    Ok(ContainedScopedFileAttempt::IdentityChanged)
                } else {
                    Ok(ContainedScopedFileAttempt::Opened(OpenedScopedFile::Bytes(
                        Arc::from(b"recovered".as_slice()),
                    )))
                }
            },
            |attempt| pauses.push(attempt),
        )
        .expect("transient IdentityChanged must recover");
        assert_eq!(attempts, 4);
        assert_eq!(pauses, vec![0, 1, 2]);
        assert_eq!(opened.byte_length(), Some(9));

        // 2. Hard security or missing-file errors abort immediately with zero retries or pauses.
        let mut hard_attempts = 0_usize;
        let mut hard_pauses = 0_usize;
        let security_error = retry_contained_scoped_file_open(
            5,
            |_| {
                hard_attempts += 1;
                Err(PluginError::InvalidRelativePath)
            },
            |_| hard_pauses += 1,
        );
        assert!(matches!(
            security_error,
            Err(PluginError::InvalidRelativePath)
        ));
        assert_eq!(hard_attempts, 1);
        assert_eq!(hard_pauses, 0);

        // 3. Exhausting all attempts on sustained IdentityChanged fails closed.
        let mut exhaust_attempts = 0_usize;
        let mut exhaust_pauses = Vec::new();
        let exhausted = retry_contained_scoped_file_open(
            4,
            |_| {
                exhaust_attempts += 1;
                Ok(ContainedScopedFileAttempt::IdentityChanged)
            },
            |attempt| exhaust_pauses.push(attempt),
        );
        assert!(matches!(exhausted, Err(PluginError::InvalidRelativePath)));
        assert_eq!(exhaust_attempts, 4);
        assert_eq!(exhaust_pauses, vec![0, 1, 2]);
    }
}
