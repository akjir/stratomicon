// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure-Rust streaming PKWARE `.zip` extractor enforcing EOCD, Central Directory, non-overlapping
//! local spans, Local File Header agreement, Stored/Deflate bounded streaming, and IEEE CRC-32.

use std::fs::File;
use std::io::{Read, Seek, SeekFrom, Write};

use flate2::read::DeflateDecoder;
use flate2::Crc;

use crate::error::IpcError;

use super::archive_staging::ExtractionStagingSink;
use super::shared::{check_not_cancelled, MapSystemFsIo, MAX_ARCHIVE_ENTRY_PATH_BYTES};

/// Fixed byte length of a PKWARE ZIP Central Directory file header.
const CENTRAL_DIRECTORY_HEADER_LENGTH: usize = 46;

/// Little-endian signature of a ZIP Central Directory file header (`PK\x01\x02`).
const CENTRAL_DIRECTORY_SIGNATURE: u32 = 0x0201_4B50;

/// ZIP compression method `8` (RFC 1951 raw DEFLATE).
const COMPRESSION_DEFLATE: u16 = 8;

/// ZIP compression method `0` (uncompressed Stored bytes).
const COMPRESSION_STORED: u16 = 0;

/// ZIP `version_made_by` upper byte identifying Darwin / OS X POSIX external file attributes.
const DARWIN_HOST_SYSTEM: u16 = 19;

/// MS-DOS external attribute directory flag bit (`FILE_ATTRIBUTE_DIRECTORY`).
const DOS_DIRECTORY_ATTRIBUTE: u32 = 0x10;

/// Minimum byte length of a ZIP End of Central Directory record.
const EOCD_MIN_LENGTH: usize = 22;

/// Little-endian signature of a ZIP End of Central Directory record (`PK\x05\x06`).
const EOCD_SIGNATURE: u32 = 0x0605_4B50;

/// General purpose bit flag indicating a trailing data descriptor (`crc32`/sizes in LFH may be 0).
const FLAG_DATA_DESCRIPTOR: u16 = 0x0008;

/// General purpose bit flag indicating ZIP entry encryption.
const FLAG_ENCRYPTED: u16 = 0x0001;

/// General purpose bit flag indicating masked Local File Header values.
const FLAG_MASKED_LOCAL_HEADER: u16 = 0x2000;

/// General purpose bit flag indicating strong encryption.
const FLAG_STRONG_ENCRYPTED: u16 = 0x0040;

/// Bitmask of unsupported ZIP encryption and masked-header general-purpose flags.
const FORBIDDEN_ENCRYPTION_FLAGS: u16 =
    FLAG_ENCRYPTED | FLAG_STRONG_ENCRYPTED | FLAG_MASKED_LOCAL_HEADER;

/// Fixed byte length of a PKWARE ZIP Local File Header.
const LOCAL_FILE_HEADER_LENGTH: usize = 30;

/// Little-endian signature of a ZIP Local File Header (`PK\x03\x04`).
const LOCAL_FILE_HEADER_SIGNATURE: u32 = 0x0403_4B50;

/// Maximum Central Directory byte length buffered in memory during extraction (32 MiB).
const MAX_CENTRAL_DIRECTORY_BYTES: usize = 32 * 1024 * 1024;

/// Maximum trailing window scanned when locating a ZIP End of Central Directory record.
const MAX_EOCD_SEARCH_BYTES: usize = EOCD_MIN_LENGTH + 65_535;

/// POSIX `S_IFDIR` mode bits inside ZIP external file attributes.
const POSIX_DIR_MODE: u32 = 0x4000;

/// POSIX file type mask inside the upper 16 bits of ZIP external file attributes.
const POSIX_FILE_TYPE_MASK: u32 = 0xF000;

/// POSIX `S_IFREG` mode bits inside ZIP external file attributes.
const POSIX_REGULAR_FILE_MODE: u32 = 0x8000;

/// ZIP `version_made_by` upper byte identifying Unix external file attributes.
const UNIX_HOST_SYSTEM: u16 = 3;

/// Sentinel value marking ZIP64 extended 16-bit counts.
const ZIP64_SENTINEL_U16: u16 = 0xFFFF;

/// Sentinel value marking ZIP64 extended 32-bit offsets or sizes.
const ZIP64_SENTINEL_U32: u32 = 0xFFFF_FFFF;

/// Parsed bounds of the ZIP Central Directory located via the EOCD record.
#[derive(Clone, Copy, Debug)]
struct EndOfCentralDirectory {
    central_directory_offset: u64,
    central_directory_size: usize,
    entry_count: usize,
}

/// Verified half-open byte span `[start, end)` occupied by one local entry header and payload.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct LocalEntrySpan {
    end: u64,
    start: u64,
}

/// Validated metadata for one ZIP Central Directory record scheduled for extraction.
struct ZipCentralEntry {
    compressed_size: u32,
    compression_method: u16,
    crc32: u32,
    flags: u16,
    kind: ZipEntryKind,
    local_header_offset: u32,
    raw_name: String,
    uncompressed_size: u32,
}

/// Classification of one ZIP Central Directory record.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum ZipEntryKind {
    /// Directory record to materialize inside staging.
    Directory,
    /// Regular file record to stream and CRC-verify into staging.
    File,
    /// Symlink or POSIX special device/FIFO/socket safely skipped without materializing on disk.
    Skipped,
}

/// Streams a PKWARE `.zip` archive from `file` into `sink` with constant memory overhead.
///
/// # Errors
///
/// Returns [`IpcError`] on corrupt headers, unsupported encryption/ZIP64/codecs, overlapping spans,
/// Zip-Slip paths, CRC/size mismatches, budget overflow, cancellation, or I/O failure.
pub(super) fn extract_zip_to_staging(
    file: &mut File,
    file_length: u64,
    sink: &mut ExtractionStagingSink<'_>,
) -> Result<(), IpcError> {
    let eocd = locate_end_of_central_directory(file, file_length, sink.max_entries())?;
    let entries = read_central_directory_entries(file, &eocd, file_length, sink)?;
    let mut verified_spans = Vec::with_capacity(entries.len());

    for entry in &entries {
        check_not_cancelled(sink.cancel_flag())?;
        let span =
            seek_and_verify_local_header(file, entry, eocd.central_directory_offset, file_length)?;
        verified_spans.push(span);

        match entry.kind {
            ZipEntryKind::Skipped => sink.record_skipped_entry(&entry.raw_name)?,
            ZipEntryKind::Directory => sink.record_directory(&entry.raw_name)?,
            ZipEntryKind::File => stream_zip_file_entry(file, entry, sink)?,
        }
    }

    verify_non_overlapping_spans(&mut verified_spans)
}

/// Classifies a ZIP Central Directory record using host-system POSIX attributes and trailing `/`.
fn classify_zip_entry(
    raw_name: &str,
    version_made_by: u16,
    external_attributes: u32,
    compressed_size: u32,
    uncompressed_size: u32,
) -> ZipEntryKind {
    let host_system = version_made_by >> 8;
    if host_system == UNIX_HOST_SYSTEM || host_system == DARWIN_HOST_SYSTEM {
        let posix_type = (external_attributes >> 16) & POSIX_FILE_TYPE_MASK;
        if posix_type != 0 {
            return match posix_type {
                POSIX_DIR_MODE => ZipEntryKind::Directory,
                POSIX_REGULAR_FILE_MODE => {
                    if raw_name.ends_with('/') {
                        ZipEntryKind::Directory
                    } else {
                        ZipEntryKind::File
                    }
                }
                _ => ZipEntryKind::Skipped,
            };
        }
    }
    if raw_name.ends_with('/')
        || ((external_attributes & DOS_DIRECTORY_ATTRIBUTE) != 0
            && compressed_size == 0
            && uncompressed_size == 0)
    {
        ZipEntryKind::Directory
    } else {
        ZipEntryKind::File
    }
}

/// Computes the minimum local span `[offset, offset + 30 + name_len + compressed_size)` and checks bounds.
fn compute_minimum_local_span(
    local_header_offset: u32,
    name_length: u16,
    compressed_size: u32,
    central_directory_offset: u64,
) -> Result<LocalEntrySpan, IpcError> {
    let start = u64::from(local_header_offset);
    let header_len_u64 = u64::try_from(LOCAL_FILE_HEADER_LENGTH).unwrap_or(30);
    let end = start
        .checked_add(header_len_u64)
        .and_then(|value| value.checked_add(u64::from(name_length)))
        .and_then(|value| value.checked_add(u64::from(compressed_size)))
        .ok_or(IpcError::SystemFsOperationFailed)?;
    if end > central_directory_offset {
        return Err(IpcError::SystemFsOperationFailed);
    }
    Ok(LocalEntrySpan { end, start })
}

/// Locates and validates the ZIP End of Central Directory record at the tail of `file`.
fn locate_end_of_central_directory(
    file: &mut File,
    file_length: u64,
    max_entries: usize,
) -> Result<EndOfCentralDirectory, IpcError> {
    let min_length = u64::try_from(EOCD_MIN_LENGTH).unwrap_or(22);
    if file_length < min_length {
        return Err(IpcError::SystemFsOperationFailed);
    }

    let max_window = u64::try_from(MAX_EOCD_SEARCH_BYTES).unwrap_or(u64::MAX);
    let search_length =
        usize::try_from(file_length.min(max_window)).unwrap_or(MAX_EOCD_SEARCH_BYTES);
    let search_start = file_length.saturating_sub(u64::try_from(search_length).unwrap_or(0));
    file.seek(SeekFrom::Start(search_start)).map_sysfs_io()?;

    let mut buffer = vec![0_u8; search_length];
    file.read_exact(&mut buffer).map_sysfs_io()?;

    let last_candidate = search_length.saturating_sub(EOCD_MIN_LENGTH);
    for offset in (0..=last_candidate).rev() {
        if read_u32_le(&buffer, offset)? != EOCD_SIGNATURE {
            continue;
        }
        let comment_length = usize::from(read_u16_le(&buffer, offset + 20)?);
        if offset + EOCD_MIN_LENGTH + comment_length != search_length {
            continue;
        }
        let eocd_offset = search_start.saturating_add(u64::try_from(offset).unwrap_or(0));
        return parse_eocd_record(
            &buffer[offset..offset + EOCD_MIN_LENGTH],
            eocd_offset,
            max_entries,
        );
    }
    Err(IpcError::SystemFsOperationFailed)
}

/// Parses one 46-byte Central Directory header at `*cursor` and validates flags, codec, and bounds.
fn parse_central_directory_record(
    buffer: &[u8],
    cursor: &mut usize,
    central_directory_offset: u64,
) -> Result<(ZipCentralEntry, LocalEntrySpan), IpcError> {
    if cursor.saturating_add(CENTRAL_DIRECTORY_HEADER_LENGTH) > buffer.len() {
        return Err(IpcError::SystemFsOperationFailed);
    }
    let start = *cursor;
    if read_u32_le(buffer, start)? != CENTRAL_DIRECTORY_SIGNATURE {
        return Err(IpcError::SystemFsOperationFailed);
    }

    let version_made_by = read_u16_le(buffer, start + 4)?;
    let flags = read_u16_le(buffer, start + 8)?;
    let compression_method = read_u16_le(buffer, start + 10)?;
    let crc32 = read_u32_le(buffer, start + 16)?;
    let compressed_size = read_u32_le(buffer, start + 20)?;
    let uncompressed_size = read_u32_le(buffer, start + 24)?;
    let raw_name_length = read_u16_le(buffer, start + 28)?;
    let name_length = usize::from(raw_name_length);
    let extra_length = usize::from(read_u16_le(buffer, start + 30)?);
    let comment_length = usize::from(read_u16_le(buffer, start + 32)?);
    let disk_number_start = read_u16_le(buffer, start + 34)?;
    let external_attributes = read_u32_le(buffer, start + 38)?;
    let local_header_offset = read_u32_le(buffer, start + 42)?;

    if disk_number_start != 0 || (flags & FORBIDDEN_ENCRYPTION_FLAGS) != 0 {
        return Err(IpcError::SystemFsUnsupported);
    }
    if compressed_size == ZIP64_SENTINEL_U32
        || uncompressed_size == ZIP64_SENTINEL_U32
        || local_header_offset == ZIP64_SENTINEL_U32
    {
        return Err(IpcError::SystemFsUnsupported);
    }
    if compression_method != COMPRESSION_STORED && compression_method != COMPRESSION_DEFLATE {
        return Err(IpcError::SystemFsUnsupported);
    }
    if compression_method == COMPRESSION_STORED && compressed_size != uncompressed_size {
        return Err(IpcError::SystemFsOperationFailed);
    }

    let name_start = start + CENTRAL_DIRECTORY_HEADER_LENGTH;
    let name_end = name_start.saturating_add(name_length);
    let next_cursor = name_end
        .saturating_add(extra_length)
        .saturating_add(comment_length);
    if next_cursor > buffer.len() {
        return Err(IpcError::SystemFsOperationFailed);
    }
    *cursor = next_cursor;

    if name_length == 0 || name_length > MAX_ARCHIVE_ENTRY_PATH_BYTES {
        return Err(IpcError::SystemFsInvalidPath);
    }
    let raw_name = std::str::from_utf8(&buffer[name_start..name_end])
        .map_err(|_| IpcError::SystemFsInvalidPath)?
        .to_owned();

    let kind = classify_zip_entry(
        &raw_name,
        version_made_by,
        external_attributes,
        compressed_size,
        uncompressed_size,
    );
    if kind == ZipEntryKind::Directory && (compressed_size != 0 || uncompressed_size != 0) {
        return Err(IpcError::SystemFsOperationFailed);
    }
    let span = compute_minimum_local_span(
        local_header_offset,
        raw_name_length,
        compressed_size,
        central_directory_offset,
    )?;

    Ok((
        ZipCentralEntry {
            compressed_size,
            compression_method,
            crc32,
            flags,
            kind,
            local_header_offset,
            raw_name,
            uncompressed_size,
        },
        span,
    ))
}

/// Validates and extracts Central Directory bounds from a 22-byte EOCD slice.
fn parse_eocd_record(
    record: &[u8],
    eocd_offset: u64,
    max_entries: usize,
) -> Result<EndOfCentralDirectory, IpcError> {
    let disk_number = read_u16_le(record, 4)?;
    let central_start_disk = read_u16_le(record, 6)?;
    let disk_entries = read_u16_le(record, 8)?;
    let total_entries = read_u16_le(record, 10)?;
    let central_size_u32 = read_u32_le(record, 12)?;
    let central_offset_u32 = read_u32_le(record, 16)?;

    if disk_number != 0
        || central_start_disk != 0
        || disk_entries != total_entries
        || total_entries == ZIP64_SENTINEL_U16
        || central_size_u32 == ZIP64_SENTINEL_U32
        || central_offset_u32 == ZIP64_SENTINEL_U32
    {
        return Err(IpcError::SystemFsUnsupported);
    }

    let entry_count = usize::from(total_entries);
    if entry_count > max_entries {
        return Err(IpcError::SystemFsOperationFailed);
    }

    let central_directory_offset = u64::from(central_offset_u32);
    let central_size_u64 = u64::from(central_size_u32);
    if central_directory_offset.saturating_add(central_size_u64) > eocd_offset {
        return Err(IpcError::SystemFsOperationFailed);
    }
    let central_directory_size =
        usize::try_from(central_size_u32).map_err(|_| IpcError::SystemFsOperationFailed)?;
    if central_directory_size > MAX_CENTRAL_DIRECTORY_BYTES {
        return Err(IpcError::SystemFsOperationFailed);
    }

    Ok(EndOfCentralDirectory {
        central_directory_offset,
        central_directory_size,
        entry_count,
    })
}

/// Reads all Central Directory records, verifying non-overlapping minimum spans and total caps.
fn read_central_directory_entries(
    file: &mut File,
    eocd: &EndOfCentralDirectory,
    file_length: u64,
    sink: &ExtractionStagingSink<'_>,
) -> Result<Vec<ZipCentralEntry>, IpcError> {
    let cd_end = eocd
        .central_directory_offset
        .checked_add(u64::try_from(eocd.central_directory_size).unwrap_or(u64::MAX))
        .ok_or(IpcError::SystemFsOperationFailed)?;
    if cd_end > file_length {
        return Err(IpcError::SystemFsOperationFailed);
    }

    file.seek(SeekFrom::Start(eocd.central_directory_offset))
        .map_sysfs_io()?;
    let mut buffer = vec![0_u8; eocd.central_directory_size];
    file.read_exact(&mut buffer).map_sysfs_io()?;

    let mut entries = Vec::with_capacity(eocd.entry_count);
    let mut spans = Vec::with_capacity(eocd.entry_count);
    let mut total_local_bytes = 0_u64;
    let mut total_declared_uncompressed = 0_u64;
    let mut cursor = 0_usize;

    for _ in 0..eocd.entry_count {
        check_not_cancelled(sink.cancel_flag())?;
        let (entry, span) =
            parse_central_directory_record(&buffer, &mut cursor, eocd.central_directory_offset)?;
        total_local_bytes = total_local_bytes
            .checked_add(span.end.saturating_sub(span.start))
            .ok_or(IpcError::SystemFsOperationFailed)?;
        if total_local_bytes > eocd.central_directory_offset {
            return Err(IpcError::SystemFsOperationFailed);
        }
        if entry.kind == ZipEntryKind::File {
            total_declared_uncompressed = total_declared_uncompressed
                .checked_add(u64::from(entry.uncompressed_size))
                .ok_or(IpcError::SystemFsOperationFailed)?;
            if total_declared_uncompressed > sink.max_bytes() {
                return Err(IpcError::SystemFsOperationFailed);
            }
        }
        spans.push(span);
        entries.push(entry);
    }
    if cursor != buffer.len() {
        return Err(IpcError::SystemFsOperationFailed);
    }
    verify_non_overlapping_spans(&mut spans)?;
    Ok(entries)
}

/// Reads a little-endian `u16` at `offset` from `buffer`.
fn read_u16_le(buffer: &[u8], offset: usize) -> Result<u16, IpcError> {
    let slice = buffer
        .get(offset..offset + 2)
        .ok_or(IpcError::SystemFsOperationFailed)?;
    Ok(u16::from_le_bytes([slice[0], slice[1]]))
}

/// Reads a little-endian `u32` at `offset` from `buffer`.
fn read_u32_le(buffer: &[u8], offset: usize) -> Result<u32, IpcError> {
    let slice = buffer
        .get(offset..offset + 4)
        .ok_or(IpcError::SystemFsOperationFailed)?;
    Ok(u32::from_le_bytes([slice[0], slice[1], slice[2], slice[3]]))
}

/// Seeks to `entry`'s Local File Header, verifies agreement with the Central Directory, and
/// positions `file` at the start of the compressed payload.
fn seek_and_verify_local_header(
    file: &mut File,
    entry: &ZipCentralEntry,
    central_directory_offset: u64,
    file_length: u64,
) -> Result<LocalEntrySpan, IpcError> {
    if central_directory_offset > file_length {
        return Err(IpcError::SystemFsOperationFailed);
    }
    let header_offset = u64::from(entry.local_header_offset);
    let header_len_u64 = u64::try_from(LOCAL_FILE_HEADER_LENGTH).unwrap_or(30);
    if header_offset.saturating_add(header_len_u64) > central_directory_offset {
        return Err(IpcError::SystemFsOperationFailed);
    }

    file.seek(SeekFrom::Start(header_offset)).map_sysfs_io()?;
    let mut local_header = [0_u8; LOCAL_FILE_HEADER_LENGTH];
    file.read_exact(&mut local_header).map_sysfs_io()?;
    if read_u32_le(&local_header, 0)? != LOCAL_FILE_HEADER_SIGNATURE {
        return Err(IpcError::SystemFsOperationFailed);
    }

    let local_flags = read_u16_le(&local_header, 6)?;
    let local_method = read_u16_le(&local_header, 8)?;
    let local_crc32 = read_u32_le(&local_header, 14)?;
    let local_compressed = read_u32_le(&local_header, 18)?;
    let local_uncompressed = read_u32_le(&local_header, 22)?;
    if (local_flags & FORBIDDEN_ENCRYPTION_FLAGS) != 0 {
        return Err(IpcError::SystemFsUnsupported);
    }
    if (local_flags & FLAG_DATA_DESCRIPTOR) != (entry.flags & FLAG_DATA_DESCRIPTOR)
        || local_method != entry.compression_method
    {
        return Err(IpcError::SystemFsOperationFailed);
    }

    let uses_descriptor = (local_flags & FLAG_DATA_DESCRIPTOR) != 0;
    let sizes_match = if uses_descriptor {
        (local_crc32 == 0 || local_crc32 == entry.crc32)
            && (local_compressed == 0 || local_compressed == entry.compressed_size)
            && (local_uncompressed == 0 || local_uncompressed == entry.uncompressed_size)
    } else {
        local_crc32 == entry.crc32
            && local_compressed == entry.compressed_size
            && local_uncompressed == entry.uncompressed_size
    };
    if !sizes_match {
        return Err(IpcError::SystemFsOperationFailed);
    }

    let raw_name_length = read_u16_le(&local_header, 26)?;
    let name_length = usize::from(raw_name_length);
    let extra_length = u64::from(read_u16_le(&local_header, 28)?);
    if name_length != entry.raw_name.len() || name_length > MAX_ARCHIVE_ENTRY_PATH_BYTES {
        return Err(IpcError::SystemFsOperationFailed);
    }

    let payload_offset = header_offset
        .checked_add(header_len_u64)
        .and_then(|value| value.checked_add(u64::from(raw_name_length)))
        .and_then(|value| value.checked_add(extra_length))
        .ok_or(IpcError::SystemFsOperationFailed)?;
    let payload_end = payload_offset
        .checked_add(u64::from(entry.compressed_size))
        .ok_or(IpcError::SystemFsOperationFailed)?;
    if payload_end > central_directory_offset {
        return Err(IpcError::SystemFsOperationFailed);
    }

    let mut name_buffer = [0_u8; MAX_ARCHIVE_ENTRY_PATH_BYTES];
    file.read_exact(&mut name_buffer[..name_length])
        .map_sysfs_io()?;
    if &name_buffer[..name_length] != entry.raw_name.as_bytes() {
        return Err(IpcError::SystemFsOperationFailed);
    }

    if extra_length > 0 {
        file.seek(SeekFrom::Start(payload_offset)).map_sysfs_io()?;
    }
    Ok(LocalEntrySpan {
        end: payload_end,
        start: header_offset,
    })
}

/// Streams a single Stored or Deflate ZIP regular-file payload into `sink`, enforcing byte caps
/// and verifying exact uncompressed length and IEEE CRC-32 checksum.
fn stream_zip_file_entry(
    file: &mut File,
    entry: &ZipCentralEntry,
    sink: &mut ExtractionStagingSink<'_>,
) -> Result<(), IpcError> {
    let expected_size = u64::from(entry.uncompressed_size);
    if expected_size > sink.remaining_byte_budget() {
        return Err(IpcError::SystemFsOperationFailed);
    }

    let mut output_file = sink.create_staged_file(&entry.raw_name)?;
    let compressed_stream = Read::by_ref(file).take(u64::from(entry.compressed_size));
    let cancel_flag = sink.cancel_flag();
    let read_limit = expected_size.saturating_add(1);

    let (written_bytes, actual_crc32) = if entry.compression_method == COMPRESSION_STORED {
        let mut bounded = compressed_stream.take(read_limit);
        copy_with_crc(
            &mut bounded,
            &mut output_file,
            expected_size,
            cancel_flag,
            sink.scratch_buffer_mut(),
        )?
    } else {
        let mut bounded = DeflateDecoder::new(compressed_stream).take(read_limit);
        copy_with_crc(
            &mut bounded,
            &mut output_file,
            expected_size,
            cancel_flag,
            sink.scratch_buffer_mut(),
        )?
    };

    output_file.flush().map_sysfs_io()?;
    drop(output_file);

    if written_bytes != expected_size || actual_crc32 != entry.crc32 {
        return Err(IpcError::SystemFsOperationFailed);
    }
    sink.commit_file_bytes(written_bytes)
}

/// Copies a bounded reader into `writer` while tracking IEEE CRC-32 and rejecting byte overflow.
fn copy_with_crc<R: Read>(
    reader: &mut R,
    writer: &mut File,
    expected_size: u64,
    cancel_flag: &std::sync::atomic::AtomicBool,
    scratch_buffer: &mut [u8],
) -> Result<(u64, u32), IpcError> {
    let mut crc = Crc::new();
    let mut total_written = 0_u64;

    loop {
        check_not_cancelled(cancel_flag)?;
        let read_count = reader.read(scratch_buffer).map_sysfs_io()?;
        if read_count == 0 {
            break;
        }
        let read_u64 = u64::try_from(read_count).map_err(|_| IpcError::SystemFsOperationFailed)?;
        total_written = total_written
            .checked_add(read_u64)
            .ok_or(IpcError::SystemFsOperationFailed)?;
        if total_written > expected_size {
            return Err(IpcError::SystemFsOperationFailed);
        }
        let chunk = &scratch_buffer[..read_count];
        crc.update(chunk);
        writer.write_all(chunk).map_sysfs_io()?;
    }
    Ok((total_written, crc.sum()))
}

/// Sorts `spans` by start offset and rejects any overlapping local entry regions.
fn verify_non_overlapping_spans(spans: &mut [LocalEntrySpan]) -> Result<(), IpcError> {
    spans.sort_unstable_by_key(|span| (span.start, span.end));
    for window in spans.windows(2) {
        if window[0].end > window[1].start {
            return Err(IpcError::SystemFsOperationFailed);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    use flate2::write::DeflateEncoder;
    use flate2::Compression;

    use super::*;

    static ZIP_TEST_SEQ: AtomicU64 = AtomicU64::new(0);

    fn unique_zip_test_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock after epoch")
            .as_nanos();
        let seq = ZIP_TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let root = std::env::temp_dir().join(format!(
            "stratomicon-zip-extract-{label}-{}-{nanos}-{seq}",
            std::process::id()
        ));
        fs::create_dir_all(&root).expect("create temp dir");
        root
    }

    fn run_zip_into_staging(
        zip_bytes: &[u8],
        staging_dir: &Path,
        max_entries: usize,
        max_bytes: u64,
    ) -> Result<crate::system_fs::archive_staging::StagedExtractionSummary, IpcError> {
        let zip_path = staging_dir.with_extension("zip");
        fs::write(&zip_path, zip_bytes).expect("write zip");
        let mut file = File::open(&zip_path).expect("open zip");
        let len = file.metadata().expect("metadata").len();
        let cancel = AtomicBool::new(false);
        let mut sink = ExtractionStagingSink::new(
            staging_dir.to_path_buf(),
            staging_dir.to_string_lossy().len(),
            max_entries,
            max_bytes,
            &cancel,
        );
        extract_zip_to_staging(&mut file, len, &mut sink)?;
        Ok(sink.into_summary())
    }

    struct RawZipSpec<'a> {
        deflate: bool,
        external_attributes: u32,
        flags: u16,
        name: &'a str,
        override_crc: Option<u32>,
        override_uncompressed: Option<u32>,
        payload: &'a [u8],
        version_made_by: u16,
    }

    fn build_custom_zip(specs: &[RawZipSpec<'_>]) -> Vec<u8> {
        let mut archive = Vec::new();
        let mut central = Vec::new();

        for spec in specs {
            let local_offset = u32::try_from(archive.len()).expect("u32 offset");
            let mut crc = Crc::new();
            crc.update(spec.payload);
            let crc32 = spec.override_crc.unwrap_or_else(|| crc.sum());
            let uncompressed_size = spec
                .override_uncompressed
                .unwrap_or_else(|| u32::try_from(spec.payload.len()).expect("u32 payload"));

            let (method, compressed) = if spec.deflate {
                let mut encoder = DeflateEncoder::new(Vec::new(), Compression::default());
                encoder.write_all(spec.payload).expect("deflate payload");
                (
                    COMPRESSION_DEFLATE,
                    encoder.finish().expect("finish deflate"),
                )
            } else {
                (COMPRESSION_STORED, spec.payload.to_vec())
            };
            let compressed_size = u32::try_from(compressed.len()).expect("u32 compressed");
            let name_bytes = spec.name.as_bytes();
            let name_len = u16::try_from(name_bytes.len()).expect("u16 name len");
            let uses_descriptor = (spec.flags & FLAG_DATA_DESCRIPTOR) != 0;

            let mut local = [0_u8; 30];
            local[0..4].copy_from_slice(&LOCAL_FILE_HEADER_SIGNATURE.to_le_bytes());
            local[4..6].copy_from_slice(&20_u16.to_le_bytes());
            local[6..8].copy_from_slice(&spec.flags.to_le_bytes());
            local[8..10].copy_from_slice(&method.to_le_bytes());
            if !uses_descriptor {
                local[14..18].copy_from_slice(&crc32.to_le_bytes());
                local[18..22].copy_from_slice(&compressed_size.to_le_bytes());
                local[22..26].copy_from_slice(&uncompressed_size.to_le_bytes());
            }
            local[26..28].copy_from_slice(&name_len.to_le_bytes());
            archive.extend_from_slice(&local);
            archive.extend_from_slice(name_bytes);
            archive.extend_from_slice(&compressed);
            if uses_descriptor {
                archive.extend_from_slice(&0x0807_4B50_u32.to_le_bytes());
                archive.extend_from_slice(&crc32.to_le_bytes());
                archive.extend_from_slice(&compressed_size.to_le_bytes());
                archive.extend_from_slice(&uncompressed_size.to_le_bytes());
            }

            let mut cd = [0_u8; 46];
            cd[0..4].copy_from_slice(&CENTRAL_DIRECTORY_SIGNATURE.to_le_bytes());
            cd[4..6].copy_from_slice(&spec.version_made_by.to_le_bytes());
            cd[6..8].copy_from_slice(&20_u16.to_le_bytes());
            cd[8..10].copy_from_slice(&spec.flags.to_le_bytes());
            cd[10..12].copy_from_slice(&method.to_le_bytes());
            cd[16..20].copy_from_slice(&crc32.to_le_bytes());
            cd[20..24].copy_from_slice(&compressed_size.to_le_bytes());
            cd[24..28].copy_from_slice(&uncompressed_size.to_le_bytes());
            cd[28..30].copy_from_slice(&name_len.to_le_bytes());
            cd[38..42].copy_from_slice(&spec.external_attributes.to_le_bytes());
            cd[42..46].copy_from_slice(&local_offset.to_le_bytes());
            central.extend_from_slice(&cd);
            central.extend_from_slice(name_bytes);
        }

        let cd_offset = u32::try_from(archive.len()).expect("u32 cd offset");
        let cd_size = u32::try_from(central.len()).expect("u32 cd size");
        let count = u16::try_from(specs.len()).expect("u16 count");
        archive.extend_from_slice(&central);

        let mut eocd = [0_u8; 22];
        eocd[0..4].copy_from_slice(&EOCD_SIGNATURE.to_le_bytes());
        eocd[8..10].copy_from_slice(&count.to_le_bytes());
        eocd[10..12].copy_from_slice(&count.to_le_bytes());
        eocd[12..16].copy_from_slice(&cd_size.to_le_bytes());
        eocd[16..20].copy_from_slice(&cd_offset.to_le_bytes());
        archive.extend_from_slice(&eocd);
        archive
    }

    #[test]
    fn zip_extract_handles_data_descriptors_empty_archives_and_skips_symlinks() {
        let root = unique_zip_test_dir("descriptors-symlink");
        let out_dir = root.join("out");
        fs::create_dir_all(&out_dir).expect("create out");

        let zip_bytes = build_custom_zip(&[
            RawZipSpec {
                deflate: true,
                external_attributes: 0o100_644 << 16,
                flags: 0x0800 | FLAG_DATA_DESCRIPTOR,
                name: "docs/readme.txt",
                override_crc: None,
                override_uncompressed: None,
                payload: b"streamed with data descriptor",
                version_made_by: 0x0314,
            },
            RawZipSpec {
                deflate: false,
                external_attributes: 0o120_777 << 16,
                flags: 0x0800,
                name: "docs/escape-link",
                override_crc: None,
                override_uncompressed: None,
                payload: b"/etc/passwd",
                version_made_by: 0x0314,
            },
        ]);

        let result = run_zip_into_staging(&zip_bytes, &out_dir, 100, 1024 * 1024)
            .expect("extract zip with data descriptor and symlink");
        assert_eq!(result.staged_files, 1);
        assert_eq!(result.staged_dirs, 1);
        assert_eq!(result.skipped_entries, 1);
        assert_eq!(
            fs::read_to_string(out_dir.join("docs/readme.txt")).expect("read readme"),
            "streamed with data descriptor"
        );
        assert!(
            fs::symlink_metadata(out_dir.join("docs/escape-link")).is_err(),
            "symlink inside zip must never be materialized on disk"
        );

        let empty_out = root.join("empty-out");
        fs::create_dir_all(&empty_out).expect("create empty-out");
        let empty_result =
            run_zip_into_staging(&build_custom_zip(&[]), &empty_out, 100, 1024 * 1024)
                .expect("empty zip must extract cleanly");
        assert_eq!(empty_result.staged_files, 0);
        assert_eq!(empty_result.staged_dirs, 0);
        assert!(empty_result.top_level_names.is_empty());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn zip_extract_rejects_bad_crc_spoofed_bomb_encrypted_and_zip_slip() {
        let root = unique_zip_test_dir("security");

        // 1. Corrupt CRC-32 fails with SystemFsOperationFailed.
        let crc_dir = root.join("crc");
        fs::create_dir_all(&crc_dir).expect("create crc dir");
        let bad_crc_bytes = build_custom_zip(&[RawZipSpec {
            deflate: true,
            external_attributes: 0,
            flags: 0x0800,
            name: "second.txt",
            override_crc: Some(0xDEAD_BEEF),
            override_uncompressed: None,
            payload: b"corrupted payload",
            version_made_by: 0x0314,
        }]);
        assert!(matches!(
            run_zip_into_staging(&bad_crc_bytes, &crc_dir, 100, 1024 * 1024),
            Err(IpcError::SystemFsOperationFailed)
        ));

        // 2. Spoofed uncompressed size (zip bomb expanding beyond declared size / byte cap).
        let bomb_dir = root.join("bomb");
        fs::create_dir_all(&bomb_dir).expect("create bomb dir");
        let bomb_payload = vec![b'A'; 4096];
        let bomb_bytes = build_custom_zip(&[RawZipSpec {
            deflate: true,
            external_attributes: 0,
            flags: 0x0800,
            name: "bomb.txt",
            override_crc: None,
            override_uncompressed: Some(16),
            payload: &bomb_payload,
            version_made_by: 0x0314,
        }]);
        assert!(matches!(
            run_zip_into_staging(&bomb_bytes, &bomb_dir, 100, 1024),
            Err(IpcError::SystemFsOperationFailed)
        ));

        // 3. Encrypted ZIP fails with SystemFsUnsupported.
        let enc_dir = root.join("enc");
        fs::create_dir_all(&enc_dir).expect("create enc dir");
        let encrypted_bytes = build_custom_zip(&[RawZipSpec {
            deflate: false,
            external_attributes: 0,
            flags: FLAG_ENCRYPTED,
            name: "secret.txt",
            override_crc: None,
            override_uncompressed: None,
            payload: b"cipher",
            version_made_by: 0x0314,
        }]);
        assert!(matches!(
            run_zip_into_staging(&encrypted_bytes, &enc_dir, 100, 1024 * 1024),
            Err(IpcError::SystemFsUnsupported)
        ));

        // 4. Zip-Slip path fails with SystemFsInvalidPath and does not escape.
        let slip_dir = root.join("slip");
        fs::create_dir_all(&slip_dir).expect("create slip dir");
        let slip_bytes = build_custom_zip(&[RawZipSpec {
            deflate: false,
            external_attributes: 0,
            flags: 0x0800,
            name: "../escaped.txt",
            override_crc: None,
            override_uncompressed: None,
            payload: b"pwn",
            version_made_by: 0x0314,
        }]);
        assert!(matches!(
            run_zip_into_staging(&slip_bytes, &slip_dir, 100, 1024 * 1024),
            Err(IpcError::SystemFsInvalidPath)
        ));
        assert!(fs::symlink_metadata(root.join("escaped.txt")).is_err());

        let _ = fs::remove_dir_all(&root);
    }
}
