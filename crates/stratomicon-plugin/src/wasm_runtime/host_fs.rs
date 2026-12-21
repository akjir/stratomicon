// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Invocation-scoped read-only file slicing (`stratomicon_host::{file_size, read_file_slice}`)
//! and sandbox `wasmi::Linker` bindings.

use std::fs::{self, File};
use std::io::{ErrorKind as IoErrorKind, Read, Seek, SeekFrom};
use std::sync::Arc;

use wasmi::{Caller, Engine, Extern, Linker, Memory, StoreLimits};

use crate::error::PluginError;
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
    /// Opens `input` safely without following symlinks on disk.
    pub(crate) fn open(input: &WasmFileInput) -> Result<Self, PluginError> {
        match input {
            WasmFileInput::None => Ok(Self::None),
            WasmFileInput::Bytes(bytes) => Ok(Self::Bytes(Arc::clone(bytes))),
            WasmFileInput::File(path) => {
                let link_metadata = fs::symlink_metadata(path)?;
                if link_metadata.file_type().is_symlink() || !link_metadata.is_file() {
                    return Err(PluginError::InvalidRelativePath);
                }
                let file = File::open(path)?;
                let open_metadata = file.metadata()?;
                if !open_metadata.is_file() {
                    return Err(PluginError::InvalidRelativePath);
                }
                Ok(Self::File {
                    file,
                    length: open_metadata.len(),
                })
            }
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

#[cfg(test)]
mod tests {
    use std::io::{self, Cursor};

    use super::*;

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
}
