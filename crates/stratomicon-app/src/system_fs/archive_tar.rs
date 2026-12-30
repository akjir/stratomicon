// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Gzipped POSIX USTAR `.tar.gz` archive writer for `context.systemFs.compressEntries`.

use std::fs::File;
use std::io::{BufWriter, Read, Write};
use std::path::Path;
use std::sync::atomic::AtomicBool;

use flate2::write::GzEncoder;
use flate2::Compression;
use stratomicon_library::truncate_utf8;

use crate::error::IpcError;

use super::jobs::JobProgress;
use super::shared::{
    check_not_cancelled, open_verified_regular_file, CollectedArchiveEntry, CollectedEntryKind,
    MapSystemFsIo, STREAM_BUFFER_BYTES,
};

/// Maximum USTAR `name` field byte length.
const USTAR_NAME_MAX_BYTES: usize = 100;

/// Maximum USTAR `prefix` field byte length.
const USTAR_PREFIX_MAX_BYTES: usize = 155;

/// Splits an archive path into USTAR `(prefix <= 155, name <= 100)` components when longer than 100 bytes.
///
/// Excludes any trailing `'/'` on directory entries from the split search so valid directory paths
/// of length `101..=156` split cleanly into `prefix <= 155` and `name <= 100` while retaining the
/// trailing `'/'`.
///
/// # Errors
///
/// Returns [`IpcError::SystemFsInvalidPath`] when the path cannot fit inside USTAR header bounds.
pub(super) fn split_ustar_path(path: &str) -> Result<(&str, &str), IpcError> {
    if path.len() <= USTAR_NAME_MAX_BYTES {
        return Ok(("", path));
    }
    let max_search_bytes = if path.ends_with('/') {
        path.len().saturating_sub(1).min(USTAR_PREFIX_MAX_BYTES + 1)
    } else {
        USTAR_PREFIX_MAX_BYTES + 1
    };
    let prefix_candidate = truncate_utf8(path, max_search_bytes);
    let split_index = prefix_candidate
        .rfind('/')
        .ok_or(IpcError::SystemFsInvalidPath)?;
    let prefix = path
        .get(..split_index)
        .ok_or(IpcError::SystemFsInvalidPath)?;
    let name = path
        .get(split_index + 1..)
        .ok_or(IpcError::SystemFsInvalidPath)?;
    if prefix.is_empty()
        || prefix.len() > USTAR_PREFIX_MAX_BYTES
        || name.is_empty()
        || name.len() > USTAR_NAME_MAX_BYTES
    {
        return Err(IpcError::SystemFsInvalidPath);
    }
    Ok((prefix, name))
}

/// Writes a gzipped POSIX USTAR `.tar.gz` archive streaming regular files with one shared scratch buffer.
///
/// # Errors
///
/// Returns [`IpcError`] when validating headers, streaming payloads, flushing, or cancelling fails.
pub(super) fn write_tar_gz_archive(
    output_file: File,
    entries: &[CollectedArchiveEntry],
    cancel_flag: &AtomicBool,
    progress: &mut JobProgress,
) -> Result<(), IpcError> {
    let mut encoder = GzEncoder::new(BufWriter::new(output_file), Compression::default());
    let mut scratch_buffer = vec![0_u8; STREAM_BUFFER_BYTES].into_boxed_slice();

    for entry in entries {
        check_not_cancelled(cancel_flag)?;
        write_tar_entry(
            &mut encoder,
            entry,
            cancel_flag,
            &mut scratch_buffer,
            progress,
        )?;
        progress.advance_items_with_label(1, Some(&entry.archive_name));
    }
    let zero_trailer = [0_u8; 1024];
    encoder.write_all(&zero_trailer).map_sysfs_io()?;
    let mut buffered = encoder.finish().map_sysfs_io()?;
    buffered.flush().map_sysfs_io()?;
    Ok(())
}

/// Builds a 512-byte POSIX USTAR header block with split `prefix`/`name` fields and checksum.
fn build_ustar_header(
    archive_name: &str,
    typeflag: u8,
    mode: u32,
    size_bytes: u64,
    link_target: Option<&str>,
) -> Result<[u8; 512], IpcError> {
    let (prefix, name) = split_ustar_path(archive_name)?;
    let mut header = [0_u8; 512];
    copy_slice_bounded(&mut header[0..100], name.as_bytes())?;
    write_octal_field(&mut header[100..108], u64::from(mode));
    write_octal_field(&mut header[108..116], 0);
    write_octal_field(&mut header[116..124], 0);
    write_octal_field(&mut header[124..136], size_bytes);
    write_octal_field(&mut header[136..148], 0);
    header[148..156].fill(b' ');
    header[156] = typeflag;
    if let Some(target) = link_target {
        copy_slice_bounded(&mut header[157..257], target.as_bytes())?;
    }
    header[257..263].copy_from_slice(b"ustar\0");
    header[263..265].copy_from_slice(b"00");
    if !prefix.is_empty() {
        copy_slice_bounded(&mut header[345..500], prefix.as_bytes())?;
    }

    let checksum: u64 = header.iter().map(|&byte| u64::from(byte)).sum();
    write_octal_field(&mut header[148..155], checksum);
    header[155] = b' ';
    Ok(header)
}

/// Copies `source` into `destination`, returning [`IpcError::SystemFsInvalidPath`] if it overflows.
fn copy_slice_bounded(destination: &mut [u8], source: &[u8]) -> Result<(), IpcError> {
    if source.len() > destination.len() {
        return Err(IpcError::SystemFsInvalidPath);
    }
    destination[..source.len()].copy_from_slice(source);
    Ok(())
}

/// Streams exactly `expected_size` bytes from `source_path` into `writer` plus 512-byte tar padding.
fn stream_file_to_tar<W: Write>(
    writer: &mut W,
    source_path: &Path,
    archive_name: &str,
    expected_size: u64,
    cancel_flag: &AtomicBool,
    scratch_buffer: &mut [u8],
    progress: &mut JobProgress,
) -> Result<(), IpcError> {
    let mut input = open_verified_regular_file(source_path)?;
    let buffer_capacity =
        u64::try_from(scratch_buffer.len()).map_err(|_| IpcError::SystemFsOperationFailed)?;
    let mut remaining = expected_size;

    while remaining > 0 {
        check_not_cancelled(cancel_flag)?;
        let chunk_limit = usize::try_from(remaining.min(buffer_capacity)).unwrap_or(0);
        let read_count = input
            .read(&mut scratch_buffer[..chunk_limit])
            .map_sysfs_io()?;
        if read_count == 0 {
            return Err(IpcError::SystemFsOperationFailed);
        }
        writer
            .write_all(&scratch_buffer[..read_count])
            .map_sysfs_io()?;
        let read_bytes_u64 =
            u64::try_from(read_count).map_err(|_| IpcError::SystemFsOperationFailed)?;
        remaining = remaining.saturating_sub(read_bytes_u64);
        progress.advance_bytes_with_label(read_bytes_u64, Some(archive_name));
    }
    let remainder = usize::try_from(expected_size % 512).unwrap_or(0);
    if remainder != 0 {
        let padding = [0_u8; 512];
        writer
            .write_all(&padding[..512 - remainder])
            .map_sysfs_io()?;
    }
    Ok(())
}

/// Formats `value` as NUL-terminated zero-padded octal inside `field`.
fn write_octal_field(field: &mut [u8], value: u64) {
    if field.is_empty() {
        return;
    }
    let width = field.len().saturating_sub(1);
    let formatted = format!("{value:0width$o}");
    let bytes = formatted.as_bytes();
    let start = bytes.len().saturating_sub(width);
    let slice = &bytes[start..];
    field[..slice.len()].copy_from_slice(slice);
    field[slice.len()] = 0;
}

/// Writes one USTAR header and optional padded file payload into `writer`.
fn write_tar_entry<W: Write>(
    writer: &mut W,
    entry: &CollectedArchiveEntry,
    cancel_flag: &AtomicBool,
    scratch_buffer: &mut [u8],
    progress: &mut JobProgress,
) -> Result<(), IpcError> {
    match &entry.kind {
        CollectedEntryKind::Directory => {
            let header = build_ustar_header(&entry.archive_name, b'5', 0o755, 0, None)?;
            writer.write_all(&header).map_sysfs_io()?;
        }
        CollectedEntryKind::Symlink { target_text } => {
            let header =
                build_ustar_header(&entry.archive_name, b'2', 0o777, 0, Some(target_text))?;
            writer.write_all(&header).map_sysfs_io()?;
        }
        CollectedEntryKind::File {
            size_bytes,
            source_path,
        } => {
            let header = build_ustar_header(&entry.archive_name, b'0', 0o644, *size_bytes, None)?;
            writer.write_all(&header).map_sysfs_io()?;
            stream_file_to_tar(
                writer,
                source_path,
                &entry.archive_name,
                *size_bytes,
                cancel_flag,
                scratch_buffer,
                progress,
            )?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn split_ustar_path_handles_directory_entries_of_length_101_through_156() {
        for total_len in 101_usize..=156_usize {
            let tail = "nested/";
            let prefix_len = total_len - 1 - tail.len();
            let directory_path = format!("{}/{tail}", "a".repeat(prefix_len));
            assert_eq!(directory_path.len(), total_len);

            let (prefix, name) = split_ustar_path(&directory_path)
                .expect("directory path of length 101..=156 must split cleanly");
            assert!(prefix.len() <= USTAR_PREFIX_MAX_BYTES);
            assert!(name.len() <= USTAR_NAME_MAX_BYTES);
            assert!(
                name.ends_with('/'),
                "directory name must preserve trailing slash"
            );
            assert_eq!(format!("{prefix}/{name}"), directory_path);
        }

        // Exact maximum USTAR directory path (155 + '/' + 99 + '/' = 256 bytes).
        let max_dir = format!("{}/{}/", "p".repeat(155), "n".repeat(99));
        assert_eq!(max_dir.len(), 256);
        let (max_prefix, max_name) =
            split_ustar_path(&max_dir).expect("256-byte directory path must split cleanly");
        assert_eq!(max_prefix.len(), 155);
        assert_eq!(max_name.len(), 100);
        assert!(max_name.ends_with('/'));

        // Single directory segment exceeding 100 bytes with no parent slash cannot fit USTAR.
        let unsplit_dir = format!("{}/", "x".repeat(100));
        assert!(matches!(
            split_ustar_path(&unsplit_dir),
            Err(IpcError::SystemFsInvalidPath)
        ));
    }
}
