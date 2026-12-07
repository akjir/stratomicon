// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure-Rust bounded `.zip` and `.tar.gz` archive compression for `context.systemFs.compressEntries`
//! (`system_fs:write`), backed by `flate2` without following symbolic links.

use std::fs::{self, File, OpenOptions};
use std::io::{BufWriter, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

use flate2::write::{DeflateEncoder, GzEncoder};
use flate2::{Compression, Crc};
use stratomicon_library::truncate_utf8;

use crate::dto::SystemFsEntryDto;
use crate::error::IpcError;

use super::shared::{
    build_system_fs_entry, check_not_cancelled, map_io_error, path_exists_no_follow,
    validate_system_path, MapSystemFsIo, MAX_ARCHIVE_ENTRIES, MAX_ARCHIVE_INPUT_BYTES,
    MAX_BATCH_PATHS, STREAM_BUFFER_BYTES,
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

/// Normalized entry scheduled to be written into the output archive.
struct CollectedArchiveEntry {
    archive_name: String,
    kind: CollectedEntryKind,
}

/// Kind of normalized entry collected for archival without dereferencing symlinks.
enum CollectedEntryKind {
    /// Empty or parent directory entry (`archive_name` ends with `/`).
    Directory,
    /// Regular file entry backed by an on-disk path.
    File {
        size_bytes: u64,
        source_path: PathBuf,
    },
    /// Symbolic link storing its raw target text without following the link.
    Symlink { target_text: String },
}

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
        ArchiveFormat::Zip => write_zip_archive(&temporary_path, &entries, cancel_flag),
        ArchiveFormat::TarGz => write_tar_gz_archive(&temporary_path, &entries, cancel_flag),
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

/// Splits an archive path into USTAR `(prefix <= 155, name <= 100)` components when longer than 100 bytes.
///
/// # Errors
///
/// Returns [`IpcError::SystemFsInvalidPath`] when the path cannot fit inside USTAR header bounds.
pub(super) fn split_ustar_path(path: &str) -> Result<(&str, &str), IpcError> {
    if path.len() <= 100 {
        return Ok(("", path));
    }
    let prefix_candidate = truncate_utf8(path, 156);
    let split_index = prefix_candidate
        .rfind('/')
        .ok_or(IpcError::SystemFsInvalidPath)?;
    let prefix = path
        .get(..split_index)
        .ok_or(IpcError::SystemFsInvalidPath)?;
    let name = path
        .get(split_index + 1..)
        .ok_or(IpcError::SystemFsInvalidPath)?;
    if prefix.len() > 155 || name.is_empty() || name.len() > 100 {
        return Err(IpcError::SystemFsInvalidPath);
    }
    Ok((prefix, name))
}

/// Allocates a unique hidden temporary filename inside `parent_directory` for atomic archive writes.
fn allocate_temp_archive_path(parent_directory: &Path) -> PathBuf {
    let sequence = TEMP_ARCHIVE_COUNTER.fetch_add(1, Ordering::Relaxed);
    let process_id = std::process::id();
    parent_directory.join(format!(".stratomicon-archive-{process_id}-{sequence}.tmp"))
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

/// Computes IEEE 802.3 CRC-32 for a complete byte slice using `flate2::Crc`.
fn compute_crc32(bytes: &[u8]) -> u32 {
    let mut crc = Crc::new();
    crc.update(bytes);
    crc.sum()
}

/// Copies `source` into `destination`, returning [`IpcError::SystemFsInvalidPath`] if it overflows.
fn copy_slice_bounded(destination: &mut [u8], source: &[u8]) -> Result<(), IpcError> {
    if source.len() > destination.len() {
        return Err(IpcError::SystemFsInvalidPath);
    }
    destination[..source.len()].copy_from_slice(source);
    Ok(())
}

/// Opens a verified regular, non-symlink source file for streaming archival.
fn open_verified_regular_file(source_path: &Path) -> Result<File, IpcError> {
    let link_metadata = fs::symlink_metadata(source_path).map_sysfs_io()?;
    if link_metadata.file_type().is_symlink() || !link_metadata.is_file() {
        return Err(IpcError::SystemFsInvalidPath);
    }
    let input = File::open(source_path).map_sysfs_io()?;
    let opened_metadata = input.metadata().map_sysfs_io()?;
    if !opened_metadata.is_file() {
        return Err(IpcError::SystemFsInvalidPath);
    }
    Ok(input)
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

/// Streams a regular file directly into a Deflate stream over `writer` while tracking CRC-32 and budget.
fn stream_file_to_zip_deflate<W: Write>(
    writer: &mut W,
    source_path: &Path,
    remaining_budget: &mut u64,
    cancel_flag: &AtomicBool,
    scratch_buffer: &mut [u8],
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
    }

    let _ = encoder.finish().map_sysfs_io()?;
    *remaining_budget = remaining_budget.saturating_sub(uncompressed_total);
    let uncompressed_length =
        u32::try_from(uncompressed_total).map_err(|_| IpcError::SystemFsOperationFailed)?;
    Ok((crc.sum(), uncompressed_length))
}

/// Streams exactly `expected_size` bytes from `source_path` into `writer` plus 512-byte tar padding.
fn stream_file_to_tar<W: Write>(
    writer: &mut W,
    source_path: &Path,
    expected_size: u64,
    cancel_flag: &AtomicBool,
    scratch_buffer: &mut [u8],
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
                *size_bytes,
                cancel_flag,
                scratch_buffer,
            )?;
        }
    }
    Ok(())
}

/// Writes a gzipped POSIX USTAR `.tar.gz` archive streaming regular files with one shared scratch buffer.
fn write_tar_gz_archive(
    output_path: &Path,
    entries: &[CollectedArchiveEntry],
    cancel_flag: &AtomicBool,
) -> Result<(), IpcError> {
    let file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(output_path)
        .map_sysfs_io()?;
    let mut encoder = GzEncoder::new(BufWriter::new(file), Compression::default());
    let mut scratch_buffer = vec![0_u8; STREAM_BUFFER_BYTES].into_boxed_slice();

    for entry in entries {
        check_not_cancelled(cancel_flag)?;
        write_tar_entry(&mut encoder, entry, cancel_flag, &mut scratch_buffer)?;
    }
    let zero_trailer = [0_u8; 1024];
    encoder.write_all(&zero_trailer).map_sysfs_io()?;
    let mut buffered = encoder.finish().map_sysfs_io()?;
    buffered.flush().map_sysfs_io()?;
    Ok(())
}

/// Writes a standard PKWARE `.zip` archive streaming Deflate payloads with constant memory overhead.
fn write_zip_archive(
    output_path: &Path,
    entries: &[CollectedArchiveEntry],
    cancel_flag: &AtomicBool,
) -> Result<(), IpcError> {
    let file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(output_path)
        .map_sysfs_io()?;
    let mut writer = BufWriter::new(file);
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
        )?;
        records.push(record);
    }
    write_zip_central_directory(&mut writer, &records, offset)?;
    writer.flush().map_sysfs_io()?;
    Ok(())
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
                remaining_budget,
                cancel_flag,
                scratch_buffer,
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
