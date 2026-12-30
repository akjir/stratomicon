// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure-Rust streaming PKWARE `.zip` archive writer for `context.systemFs.compressEntries`.

use std::fs::File;
use std::io::{BufWriter, Read, Seek, SeekFrom, Write};
use std::path::Path;
use std::sync::atomic::AtomicBool;

use flate2::write::DeflateEncoder;
use flate2::{Compression, Crc};

use crate::error::IpcError;

use super::jobs::JobProgress;
use super::shared::{
    check_not_cancelled, open_verified_regular_file, CollectedArchiveEntry, CollectedEntryKind,
    MapSystemFsIo, MAX_ARCHIVE_INPUT_BYTES, STREAM_BUFFER_BYTES,
};

/// ZIP central directory file header signature (`PK\x01\x02`).
const ZIP_CENTRAL_HEADER_SIG: u32 = 0x0201_4b50;

/// ZIP end-of-central-directory signature (`PK\x05\x06`).
const ZIP_EOCD_SIG: u32 = 0x0605_4b50;

/// ZIP local file header signature (`PK\x03\x04`).
const ZIP_LOCAL_HEADER_SIG: u32 = 0x0403_4b50;

/// ZIP deflate compression method identifier.
const ZIP_METHOD_DEFLATE: u16 = 8;

/// ZIP store (uncompressed) method identifier for directories and symlinks.
const ZIP_METHOD_STORE: u16 = 0;

/// Metadata recorded per ZIP entry to emit the central directory cleanly.
struct ZipCentralRecord {
    archive_name: Vec<u8>,
    compressed_size: u32,
    crc32: u32,
    external_attributes: u32,
    local_header_offset: u32,
    method: u16,
    uncompressed_size: u32,
}

/// Writes a standard PKWARE `.zip` archive streaming Deflate payloads with constant memory overhead.
///
/// # Errors
///
/// Returns [`IpcError`] when streaming payloads, exceeding bounds, flushing, or cancelling fails.
pub(super) fn write_zip_archive(
    output_file: File,
    entries: &[CollectedArchiveEntry],
    cancel_flag: &AtomicBool,
    progress: &mut JobProgress,
) -> Result<(), IpcError> {
    let mut writer = BufWriter::new(output_file);
    let mut scratch_buffer = vec![0_u8; STREAM_BUFFER_BYTES].into_boxed_slice();
    let mut remaining_budget = MAX_ARCHIVE_INPUT_BYTES;
    let mut offset = 0_u64;
    let mut records = Vec::with_capacity(entries.len());

    for entry in entries {
        check_not_cancelled(cancel_flag)?;
        let record = write_zip_entry(
            &mut writer,
            entry,
            &mut offset,
            &mut remaining_budget,
            cancel_flag,
            &mut scratch_buffer,
            progress,
        )?;
        progress.advance_items_with_label(1, Some(&entry.archive_name));
        records.push(record);
    }
    write_zip_central_directory(&mut writer, &records, offset)?;
    writer.flush().map_sysfs_io()?;
    Ok(())
}

/// Computes IEEE 802.3 CRC-32 for a complete byte slice using `flate2::Crc`.
fn compute_crc32(bytes: &[u8]) -> u32 {
    let mut crc = Crc::new();
    crc.update(bytes);
    crc.sum()
}

/// Streams a regular file directly into a Deflate stream over `writer` while tracking CRC-32 and budget.
fn stream_file_to_zip_deflate<W: Write>(
    writer: &mut W,
    source_path: &Path,
    archive_name: &str,
    remaining_budget: &mut u64,
    cancel_flag: &AtomicBool,
    scratch_buffer: &mut [u8],
    progress: &mut JobProgress,
) -> Result<(u32, u32), IpcError> {
    let input = open_verified_regular_file(source_path)?;
    let mut limited_input = input.take(remaining_budget.saturating_add(1));
    let mut encoder = DeflateEncoder::new(writer, Compression::default());
    let mut crc = Crc::new();
    let mut uncompressed_total = 0_u64;

    loop {
        check_not_cancelled(cancel_flag)?;
        let read_count = limited_input.read(scratch_buffer).map_sysfs_io()?;
        if read_count == 0 {
            break;
        }
        let read_bytes_u64 =
            u64::try_from(read_count).map_err(|_| IpcError::SystemFsOperationFailed)?;
        uncompressed_total = uncompressed_total
            .checked_add(read_bytes_u64)
            .ok_or(IpcError::SystemFsOperationFailed)?;
        if uncompressed_total > *remaining_budget {
            return Err(IpcError::SystemFsOperationFailed);
        }
        let chunk = &scratch_buffer[..read_count];
        crc.update(chunk);
        encoder.write_all(chunk).map_sysfs_io()?;
        progress.advance_bytes_with_label(read_bytes_u64, Some(archive_name));
    }

    let _ = encoder.finish().map_sysfs_io()?;
    *remaining_budget = remaining_budget.saturating_sub(uncompressed_total);
    let uncompressed_length =
        u32::try_from(uncompressed_total).map_err(|_| IpcError::SystemFsOperationFailed)?;
    Ok((crc.sum(), uncompressed_length))
}

/// Writes the ZIP central directory headers and end-of-central-directory record.
fn write_zip_central_directory<W: Write>(
    writer: &mut W,
    records: &[ZipCentralRecord],
    central_offset: u64,
) -> Result<(), IpcError> {
    let central_start =
        u32::try_from(central_offset).map_err(|_| IpcError::SystemFsOperationFailed)?;
    let record_count =
        u16::try_from(records.len()).map_err(|_| IpcError::SystemFsOperationFailed)?;
    let mut central_size = 0_u64;

    for record in records {
        let header_length = write_zip_central_header(writer, record)?;
        central_size = central_size.saturating_add(header_length);
    }

    let central_size_u32 =
        u32::try_from(central_size).map_err(|_| IpcError::SystemFsOperationFailed)?;
    let mut end_record = [0_u8; 22];
    end_record[0..4].copy_from_slice(&ZIP_EOCD_SIG.to_le_bytes());
    end_record[8..10].copy_from_slice(&record_count.to_le_bytes());
    end_record[10..12].copy_from_slice(&record_count.to_le_bytes());
    end_record[12..16].copy_from_slice(&central_size_u32.to_le_bytes());
    end_record[16..20].copy_from_slice(&central_start.to_le_bytes());
    writer.write_all(&end_record).map_sysfs_io()?;
    Ok(())
}

/// Writes one 46-byte ZIP central directory header plus UTF-8 filename and returns its byte length.
fn write_zip_central_header<W: Write>(
    writer: &mut W,
    record: &ZipCentralRecord,
) -> Result<u64, IpcError> {
    let name_length =
        u16::try_from(record.archive_name.len()).map_err(|_| IpcError::SystemFsInvalidPath)?;
    let mut header = [0_u8; 46];
    header[0..4].copy_from_slice(&ZIP_CENTRAL_HEADER_SIG.to_le_bytes());
    header[4..6].copy_from_slice(&0x0314_u16.to_le_bytes()); // Unix + version 2.0
    header[6..8].copy_from_slice(&20_u16.to_le_bytes());
    header[8..10].copy_from_slice(&0x0800_u16.to_le_bytes());
    header[10..12].copy_from_slice(&record.method.to_le_bytes());
    header[16..20].copy_from_slice(&record.crc32.to_le_bytes());
    header[20..24].copy_from_slice(&record.compressed_size.to_le_bytes());
    header[24..28].copy_from_slice(&record.uncompressed_size.to_le_bytes());
    header[28..30].copy_from_slice(&name_length.to_le_bytes());
    header[38..42].copy_from_slice(&record.external_attributes.to_le_bytes());
    header[42..46].copy_from_slice(&record.local_header_offset.to_le_bytes());

    writer.write_all(&header).map_sysfs_io()?;
    writer.write_all(&record.archive_name).map_sysfs_io()?;
    u64::try_from(header.len() + record.archive_name.len())
        .map_err(|_| IpcError::SystemFsOperationFailed)
}

/// Writes one ZIP local file header and streaming payload, patching CRC-32 and sizes in place.
fn write_zip_entry<W: Write + Seek>(
    writer: &mut W,
    entry: &CollectedArchiveEntry,
    offset: &mut u64,
    remaining_budget: &mut u64,
    cancel_flag: &AtomicBool,
    scratch_buffer: &mut [u8],
    progress: &mut JobProgress,
) -> Result<ZipCentralRecord, IpcError> {
    let name_bytes = entry.archive_name.as_bytes().to_vec();
    let name_length = u16::try_from(name_bytes.len()).map_err(|_| IpcError::SystemFsInvalidPath)?;
    let local_header_offset =
        u32::try_from(*offset).map_err(|_| IpcError::SystemFsOperationFailed)?;

    match &entry.kind {
        CollectedEntryKind::Directory => {
            write_zip_local_header(writer, ZIP_METHOD_STORE, 0, 0, 0, &name_bytes, name_length)?;
            let written = u64::try_from(30 + name_bytes.len())
                .map_err(|_| IpcError::SystemFsOperationFailed)?;
            *offset = offset
                .checked_add(written)
                .ok_or(IpcError::SystemFsOperationFailed)?;
            Ok(ZipCentralRecord {
                archive_name: name_bytes,
                compressed_size: 0,
                crc32: 0,
                external_attributes: 0o040_755_u32 << 16,
                local_header_offset,
                method: ZIP_METHOD_STORE,
                uncompressed_size: 0,
            })
        }
        CollectedEntryKind::Symlink { target_text } => {
            let raw = target_text.as_bytes();
            let crc32 = compute_crc32(raw);
            let payload_length =
                u32::try_from(raw.len()).map_err(|_| IpcError::SystemFsOperationFailed)?;
            write_zip_local_header(
                writer,
                ZIP_METHOD_STORE,
                crc32,
                payload_length,
                payload_length,
                &name_bytes,
                name_length,
            )?;
            writer.write_all(raw).map_sysfs_io()?;
            let written = u64::try_from(30 + name_bytes.len() + raw.len())
                .map_err(|_| IpcError::SystemFsOperationFailed)?;
            *offset = offset
                .checked_add(written)
                .ok_or(IpcError::SystemFsOperationFailed)?;
            Ok(ZipCentralRecord {
                archive_name: name_bytes,
                compressed_size: payload_length,
                crc32,
                external_attributes: 0o120_777_u32 << 16,
                local_header_offset,
                method: ZIP_METHOD_STORE,
                uncompressed_size: payload_length,
            })
        }
        CollectedEntryKind::File { source_path, .. } => {
            write_zip_local_header(
                writer,
                ZIP_METHOD_DEFLATE,
                0,
                0,
                0,
                &name_bytes,
                name_length,
            )?;
            let payload_start = writer.stream_position().map_sysfs_io()?;
            let (crc32, uncompressed_size) = stream_file_to_zip_deflate(
                writer,
                source_path,
                &entry.archive_name,
                remaining_budget,
                cancel_flag,
                scratch_buffer,
                progress,
            )?;
            let payload_end = writer.stream_position().map_sysfs_io()?;
            let compressed_bytes = payload_end
                .checked_sub(payload_start)
                .ok_or(IpcError::SystemFsOperationFailed)?;
            let compressed_size =
                u32::try_from(compressed_bytes).map_err(|_| IpcError::SystemFsOperationFailed)?;

            let mut descriptor_patch = [0_u8; 12];
            descriptor_patch[0..4].copy_from_slice(&crc32.to_le_bytes());
            descriptor_patch[4..8].copy_from_slice(&compressed_size.to_le_bytes());
            descriptor_patch[8..12].copy_from_slice(&uncompressed_size.to_le_bytes());
            writer
                .seek(SeekFrom::Start(u64::from(local_header_offset) + 14))
                .map_sysfs_io()?;
            writer.write_all(&descriptor_patch).map_sysfs_io()?;
            writer.seek(SeekFrom::Start(payload_end)).map_sysfs_io()?;
            *offset = payload_end;

            Ok(ZipCentralRecord {
                archive_name: name_bytes,
                compressed_size,
                crc32,
                external_attributes: 0o100_644_u32 << 16,
                local_header_offset,
                method: ZIP_METHOD_DEFLATE,
                uncompressed_size,
            })
        }
    }
}

/// Writes a 30-byte ZIP local file header followed by `name_bytes`.
fn write_zip_local_header<W: Write>(
    writer: &mut W,
    method: u16,
    crc32: u32,
    compressed_size: u32,
    uncompressed_size: u32,
    name_bytes: &[u8],
    name_length: u16,
) -> Result<(), IpcError> {
    let mut header = [0_u8; 30];
    header[0..4].copy_from_slice(&ZIP_LOCAL_HEADER_SIG.to_le_bytes());
    header[4..6].copy_from_slice(&20_u16.to_le_bytes());
    header[6..8].copy_from_slice(&0x0800_u16.to_le_bytes()); // UTF-8 filename flag
    header[8..10].copy_from_slice(&method.to_le_bytes());
    header[14..18].copy_from_slice(&crc32.to_le_bytes());
    header[18..22].copy_from_slice(&compressed_size.to_le_bytes());
    header[22..26].copy_from_slice(&uncompressed_size.to_le_bytes());
    header[26..28].copy_from_slice(&name_length.to_le_bytes());
    writer.write_all(&header).map_sysfs_io()?;
    writer.write_all(name_bytes).map_sysfs_io()
}
