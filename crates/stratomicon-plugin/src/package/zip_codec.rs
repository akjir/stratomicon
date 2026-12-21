// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Low-level read-only PKWARE ZIP binary codec enforcing EOCD, Central Directory, Local File
//! Header, Stored/Deflate decompression bounds, symlink rejection, and IEEE CRC-32 verification.

use std::collections::{BTreeMap, HashSet};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};

use flate2::read::DeflateDecoder;
use flate2::Crc;

use crate::error::PluginError;
use crate::manifest::paths;

/// Maximum number of Central Directory entries permitted inside a single `.nomp` archive.
pub const MAX_ARCHIVE_ENTRIES: usize = 512;

/// Maximum permitted `.nomp` archive file size on disk (32 MiB).
pub const MAX_ARCHIVE_FILE_BYTES: usize = 32 * 1024 * 1024;

/// Maximum cumulative uncompressed payload bytes permitted across all entries in a `.nomp` archive (64 MiB).
pub const MAX_ARCHIVE_UNCOMPRESSED_BYTES: usize = 64 * 1024 * 1024;

/// Fixed byte length of a PKWARE ZIP Central Directory file header.
const CENTRAL_DIRECTORY_HEADER_LENGTH: usize = 46;

/// Little-endian signature of a ZIP Central Directory file header (`PK\x01\x02`).
const CENTRAL_DIRECTORY_SIGNATURE: u32 = 0x0201_4B50;

/// ZIP compression method `8` (RFC 1951 raw DEFLATE).
const COMPRESSION_DEFLATE: u16 = 8;

/// ZIP compression method `0` (uncompressed Stored bytes).
const COMPRESSION_STORED: u16 = 0;

/// Minimum byte length of a ZIP End of Central Directory record.
const EOCD_MIN_LENGTH: usize = 22;

/// Little-endian signature of a ZIP End of Central Directory record (`PK\x05\x06`).
const EOCD_SIGNATURE: u32 = 0x0605_4B50;

/// General purpose bit flag indicating ZIP entry encryption.
const FLAG_ENCRYPTED: u16 = 0x0001;

/// Fixed byte length of a PKWARE ZIP Local File Header.
const LOCAL_FILE_HEADER_LENGTH: usize = 30;

/// Little-endian signature of a ZIP Local File Header (`PK\x03\x04`).
const LOCAL_FILE_HEADER_SIGNATURE: u32 = 0x0403_4B50;

/// Maximum trailing window scanned when locating a ZIP End of Central Directory record.
const MAX_EOCD_SEARCH_BYTES: usize = EOCD_MIN_LENGTH + 65_535;

/// POSIX file type mask inside the upper 16 bits of ZIP external file attributes.
const POSIX_FILE_TYPE_MASK: u32 = 0xF000;

/// POSIX `S_IFLNK` mode bits identifying a symbolic link inside ZIP external file attributes.
const POSIX_SYMLINK_MODE: u32 = 0xA000;

/// ZIP `version_made_by` upper byte identifying Unix external file attributes.
const UNIX_HOST_SYSTEM: u16 = 3;

/// Sentinel value marking ZIP64 extended 16-bit counts.
const ZIP64_SENTINEL_U16: u16 = 0xFFFF;

/// Sentinel value marking ZIP64 extended 32-bit offsets or sizes.
const ZIP64_SENTINEL_U32: u32 = 0xFFFF_FFFF;

/// Validated metadata for one regular file entry indexed from a `.nomp` Central Directory.
#[derive(Clone, Copy, Debug)]
pub(crate) struct ArchiveEntryMetadata {
    pub(crate) compressed_size: u32,
    pub(crate) compression_method: u16,
    pub(crate) crc32: u32,
    pub(crate) local_header_offset: u32,
    pub(crate) uncompressed_size: u32,
}

/// Parsed bounds of the ZIP Central Directory located via the EOCD record.
#[derive(Clone, Copy, Debug)]
pub(crate) struct EndOfCentralDirectory {
    pub(crate) central_directory_offset: u64,
    pub(crate) central_directory_size: usize,
    pub(crate) entry_count: usize,
}

/// Header fields extracted from a ZIP Central Directory entry for validation.
#[derive(Clone, Copy, Debug)]
struct CentralDirectoryFlags {
    compressed_size: u32,
    compression_method: u16,
    external_attributes: u32,
    flags: u16,
    local_header_offset: u32,
    uncompressed_size: u32,
    version_made_by: u16,
}

/// Locates and validates the ZIP End of Central Directory record in the trailing window of `file`.
pub(crate) fn locate_end_of_central_directory(
    file: &mut File,
    file_length: u64,
) -> Result<EndOfCentralDirectory, PluginError> {
    let minimum_length = u64::try_from(EOCD_MIN_LENGTH).unwrap_or(22);
    if file_length < minimum_length {
        return Err(PluginError::InvalidArchive {
            reason: "archive is smaller than minimum ZIP header".into(),
        });
    }

    let max_window = u64::try_from(MAX_EOCD_SEARCH_BYTES).unwrap_or(u64::MAX);
    let search_length =
        usize::try_from(file_length.min(max_window)).unwrap_or(MAX_EOCD_SEARCH_BYTES);
    let search_start = file_length.saturating_sub(u64::try_from(search_length).unwrap_or(0));
    file.seek(SeekFrom::Start(search_start))?;

    let mut buffer = vec![0_u8; search_length];
    file.read_exact(&mut buffer)?;

    let last_candidate = search_length.saturating_sub(EOCD_MIN_LENGTH);
    for offset in (0..=last_candidate).rev() {
        if read_u32_le(&buffer, offset)? != EOCD_SIGNATURE {
            continue;
        }
        let comment_length = usize::from(read_u16_le(&buffer, offset + 20)?);
        if offset + EOCD_MIN_LENGTH + comment_length != search_length {
            continue;
        }
        let end_of_central_directory_offset =
            search_start.saturating_add(u64::try_from(offset).unwrap_or(0));
        return parse_end_of_central_directory_record(
            &buffer[offset..offset + EOCD_MIN_LENGTH],
            end_of_central_directory_offset,
        );
    }

    Err(PluginError::InvalidArchive {
        reason: "ZIP end of central directory signature not found".into(),
    })
}

/// Reads and validates all Central Directory entries from `file`.
pub(crate) fn read_central_directory_entries(
    file: &mut File,
    end_of_central_directory: &EndOfCentralDirectory,
    file_length: u64,
) -> Result<BTreeMap<String, ArchiveEntryMetadata>, PluginError> {
    if end_of_central_directory
        .central_directory_offset
        .saturating_add(
            u64::try_from(end_of_central_directory.central_directory_size).unwrap_or(u64::MAX),
        )
        > file_length
    {
        return Err(PluginError::InvalidArchive {
            reason: "central directory exceeds file length".into(),
        });
    }

    file.seek(SeekFrom::Start(
        end_of_central_directory.central_directory_offset,
    ))?;
    let mut buffer = vec![0_u8; end_of_central_directory.central_directory_size];
    file.read_exact(&mut buffer)?;

    let mut entries = BTreeMap::new();
    let mut lowercase_names = HashSet::with_capacity(end_of_central_directory.entry_count);
    let mut total_uncompressed_bytes: u64 = 0;
    let mut cursor: usize = 0;

    for _ in 0..end_of_central_directory.entry_count {
        parse_central_directory_entry(
            &buffer,
            &mut cursor,
            end_of_central_directory.central_directory_offset,
            &mut entries,
            &mut lowercase_names,
            &mut total_uncompressed_bytes,
        )?;
    }

    if cursor != buffer.len() {
        return Err(PluginError::InvalidArchive {
            reason: "trailing bytes inside ZIP central directory".into(),
        });
    }

    Ok(entries)
}

/// Reads or inflates a single entry payload into `output`, capping inflation at
/// `min(max_bytes, declared_size) + 1` to stop spoofed-header ZIP bombs immediately.
pub(crate) fn read_decompressed_entry_bytes_into(
    file: &mut File,
    entry: &ArchiveEntryMetadata,
    max_bytes: usize,
    output: &mut Vec<u8>,
) -> Result<(), PluginError> {
    let declared_size = usize::try_from(entry.uncompressed_size).unwrap_or(usize::MAX);
    let effective_max = max_bytes.min(declared_size);
    let limit = u64::try_from(effective_max)
        .unwrap_or(u64::MAX)
        .saturating_add(1);

    output.clear();
    if effective_max > output.capacity() {
        output.reserve(effective_max.saturating_sub(output.len()));
    }

    let compressed_stream = file.by_ref().take(u64::from(entry.compressed_size));
    if entry.compression_method == COMPRESSION_STORED {
        if entry.compressed_size != entry.uncompressed_size {
            return Err(PluginError::InvalidArchive {
                reason: "stored entry compressed and uncompressed sizes differ".into(),
            });
        }
        compressed_stream.take(limit).read_to_end(output)?;
        if output.len() > effective_max {
            return Err(PluginError::AssetTooLarge {
                length: output.len(),
                max_length: effective_max,
            });
        }
        return Ok(());
    }

    let decoder = DeflateDecoder::new(compressed_stream);
    decoder
        .take(limit)
        .read_to_end(output)
        .map_err(|_| PluginError::InvalidArchive {
            reason: "deflate decompression failed".into(),
        })?;
    if output.len() > effective_max {
        return Err(PluginError::AssetTooLarge {
            length: output.len(),
            max_length: effective_max,
        });
    }
    Ok(())
}

/// Seeks `file` to the compressed payload of `entry` after validating its Local File Header.
pub(crate) fn seek_to_entry_payload(
    file: &mut File,
    entry: &ArchiveEntryMetadata,
    file_length: u64,
) -> Result<(), PluginError> {
    let header_offset = u64::from(entry.local_header_offset);
    let header_length_u64 = u64::try_from(LOCAL_FILE_HEADER_LENGTH).unwrap_or(30);
    if header_offset.saturating_add(header_length_u64) > file_length {
        return Err(PluginError::InvalidArchive {
            reason: "local file header offset exceeds file length".into(),
        });
    }

    file.seek(SeekFrom::Start(header_offset))?;
    let mut local_header = [0_u8; LOCAL_FILE_HEADER_LENGTH];
    file.read_exact(&mut local_header)?;

    if read_u32_le(&local_header, 0)? != LOCAL_FILE_HEADER_SIGNATURE {
        return Err(PluginError::InvalidArchive {
            reason: "invalid local file header signature".into(),
        });
    }
    let flags = read_u16_le(&local_header, 6)?;
    let compression_method = read_u16_le(&local_header, 8)?;
    if (flags & FLAG_ENCRYPTED) != 0 || compression_method != entry.compression_method {
        return Err(PluginError::InvalidArchive {
            reason: "local file header disagrees with central directory".into(),
        });
    }

    let name_length = u64::from(read_u16_le(&local_header, 26)?);
    let extra_length = u64::from(read_u16_le(&local_header, 28)?);
    let payload_offset = header_offset
        .saturating_add(header_length_u64)
        .saturating_add(name_length)
        .saturating_add(extra_length);
    if payload_offset.saturating_add(u64::from(entry.compressed_size)) > file_length {
        return Err(PluginError::InvalidArchive {
            reason: "entry payload extends past end of archive".into(),
        });
    }

    file.seek(SeekFrom::Start(payload_offset))?;
    Ok(())
}

/// Verifies exact uncompressed byte length and IEEE CRC-32 checksum against Central Directory metadata.
pub(crate) fn verify_entry_integrity(
    bytes: &[u8],
    entry: &ArchiveEntryMetadata,
) -> Result<(), PluginError> {
    let actual_length = u32::try_from(bytes.len()).unwrap_or(u32::MAX);
    if actual_length != entry.uncompressed_size {
        return Err(PluginError::InvalidArchive {
            reason: "entry uncompressed size does not match header".into(),
        });
    }

    let mut crc = Crc::new();
    crc.update(bytes);
    if crc.sum() != entry.crc32 {
        return Err(PluginError::InvalidArchive {
            reason: "entry CRC-32 checksum mismatch".into(),
        });
    }
    Ok(())
}

/// Parses one Central Directory entry header at `*cursor` and inserts regular files into `entries`.
fn parse_central_directory_entry(
    buffer: &[u8],
    cursor: &mut usize,
    central_directory_offset: u64,
    entries: &mut BTreeMap<String, ArchiveEntryMetadata>,
    lowercase_names: &mut HashSet<String>,
    total_uncompressed_bytes: &mut u64,
) -> Result<(), PluginError> {
    if cursor.saturating_add(CENTRAL_DIRECTORY_HEADER_LENGTH) > buffer.len() {
        return Err(PluginError::InvalidArchive {
            reason: "truncated central directory header".into(),
        });
    }
    let header_start = *cursor;
    if read_u32_le(buffer, header_start)? != CENTRAL_DIRECTORY_SIGNATURE {
        return Err(PluginError::InvalidArchive {
            reason: "invalid central directory entry signature".into(),
        });
    }

    let version_made_by = read_u16_le(buffer, header_start + 4)?;
    let flags = read_u16_le(buffer, header_start + 8)?;
    let compression_method = read_u16_le(buffer, header_start + 10)?;
    let crc32 = read_u32_le(buffer, header_start + 16)?;
    let compressed_size = read_u32_le(buffer, header_start + 20)?;
    let uncompressed_size = read_u32_le(buffer, header_start + 24)?;
    let name_length = usize::from(read_u16_le(buffer, header_start + 28)?);
    let extra_length = usize::from(read_u16_le(buffer, header_start + 30)?);
    let comment_length = usize::from(read_u16_le(buffer, header_start + 32)?);
    let disk_number_start = read_u16_le(buffer, header_start + 34)?;
    let external_attributes = read_u32_le(buffer, header_start + 38)?;
    let local_header_offset = read_u32_le(buffer, header_start + 42)?;
    if disk_number_start != 0 {
        return Err(PluginError::InvalidArchive {
            reason: "multi-disk ZIP entries are not supported".into(),
        });
    }

    let header_flags = CentralDirectoryFlags {
        compressed_size,
        compression_method,
        external_attributes,
        flags,
        local_header_offset,
        uncompressed_size,
        version_made_by,
    };
    validate_central_directory_flags(&header_flags, central_directory_offset)?;

    let name_start = header_start + CENTRAL_DIRECTORY_HEADER_LENGTH;
    let name_end = name_start.saturating_add(name_length);
    let next_cursor = name_end
        .saturating_add(extra_length)
        .saturating_add(comment_length);
    if next_cursor > buffer.len() {
        return Err(PluginError::InvalidArchive {
            reason: "central directory entry extends past directory bounds".into(),
        });
    }
    *cursor = next_cursor;

    let raw_name = std::str::from_utf8(&buffer[name_start..name_end]).map_err(|_| {
        PluginError::InvalidArchive {
            reason: "archive entry path must be valid UTF-8".into(),
        }
    })?;

    if raw_name.ends_with('/') {
        validate_archive_directory_entry(raw_name, compressed_size, uncompressed_size)?;
        return Ok(());
    }

    let max_uncompressed = u64::try_from(MAX_ARCHIVE_UNCOMPRESSED_BYTES).unwrap_or(u64::MAX);
    *total_uncompressed_bytes =
        total_uncompressed_bytes.saturating_add(u64::from(uncompressed_size));
    if *total_uncompressed_bytes > max_uncompressed {
        return Err(PluginError::InvalidArchive {
            reason: "archive exceeds maximum total uncompressed size".into(),
        });
    }

    let normalized = paths::normalize_plugin_relative_path(raw_name)?;
    let folded = normalized.to_ascii_lowercase();
    if !lowercase_names.insert(folded) {
        return Err(PluginError::InvalidArchive {
            reason: "archive contains duplicate or case-colliding entry paths".into(),
        });
    }

    entries.insert(
        normalized,
        ArchiveEntryMetadata {
            compressed_size,
            compression_method,
            crc32,
            local_header_offset,
            uncompressed_size,
        },
    );
    Ok(())
}

/// Validates and extracts Central Directory bounds from a 22-byte EOCD slice.
fn parse_end_of_central_directory_record(
    record: &[u8],
    end_of_central_directory_offset: u64,
) -> Result<EndOfCentralDirectory, PluginError> {
    let disk_number = read_u16_le(record, 4)?;
    let central_directory_start_disk = read_u16_le(record, 6)?;
    let disk_entries = read_u16_le(record, 8)?;
    let total_entries = read_u16_le(record, 10)?;
    let central_directory_size_u32 = read_u32_le(record, 12)?;
    let central_directory_offset_u32 = read_u32_le(record, 16)?;

    if disk_number != 0 || central_directory_start_disk != 0 || disk_entries != total_entries {
        return Err(PluginError::InvalidArchive {
            reason: "multi-disk ZIP archives are not supported".into(),
        });
    }
    if total_entries == ZIP64_SENTINEL_U16
        || central_directory_size_u32 == ZIP64_SENTINEL_U32
        || central_directory_offset_u32 == ZIP64_SENTINEL_U32
    {
        return Err(PluginError::InvalidArchive {
            reason: "ZIP64 archives are not supported".into(),
        });
    }

    let entry_count = usize::from(total_entries);
    if entry_count > MAX_ARCHIVE_ENTRIES {
        return Err(PluginError::InvalidArchive {
            reason: "archive exceeds maximum permitted entry count".into(),
        });
    }

    let central_directory_offset = u64::from(central_directory_offset_u32);
    let central_directory_size_u64 = u64::from(central_directory_size_u32);
    if central_directory_offset.saturating_add(central_directory_size_u64)
        > end_of_central_directory_offset
    {
        return Err(PluginError::InvalidArchive {
            reason: "central directory extends beyond archive bounds".into(),
        });
    }

    let central_directory_size =
        usize::try_from(central_directory_size_u32).map_err(|_| PluginError::InvalidArchive {
            reason: "central directory size exceeds host limits".into(),
        })?;
    if central_directory_size > MAX_ARCHIVE_FILE_BYTES {
        return Err(PluginError::InvalidArchive {
            reason: "central directory size exceeds archive cap".into(),
        });
    }

    Ok(EndOfCentralDirectory {
        central_directory_offset,
        central_directory_size,
        entry_count,
    })
}

/// Reads a little-endian `u16` at `offset` from `buffer`.
fn read_u16_le(buffer: &[u8], offset: usize) -> Result<u16, PluginError> {
    let slice = buffer
        .get(offset..offset + 2)
        .ok_or_else(|| PluginError::InvalidArchive {
            reason: "unexpected end of archive header".into(),
        })?;
    Ok(u16::from_le_bytes([slice[0], slice[1]]))
}

/// Reads a little-endian `u32` at `offset` from `buffer`.
fn read_u32_le(buffer: &[u8], offset: usize) -> Result<u32, PluginError> {
    let slice = buffer
        .get(offset..offset + 4)
        .ok_or_else(|| PluginError::InvalidArchive {
            reason: "unexpected end of archive header".into(),
        })?;
    Ok(u32::from_le_bytes([slice[0], slice[1], slice[2], slice[3]]))
}

/// Validates a directory-marker entry (`ui/`) inside a `.nomp` archive, rejecting double slashes (`ui//`).
fn validate_archive_directory_entry(
    raw_name: &str,
    compressed_size: u32,
    uncompressed_size: u32,
) -> Result<(), PluginError> {
    let trimmed = raw_name
        .strip_suffix('/')
        .ok_or(PluginError::InvalidRelativePath)?;
    if trimmed.is_empty() {
        return Err(PluginError::InvalidRelativePath);
    }
    let _ = paths::validate_plugin_relative_path(trimmed)?;
    if compressed_size != 0 || uncompressed_size != 0 {
        return Err(PluginError::InvalidArchive {
            reason: "directory entry must not carry payload bytes".into(),
        });
    }
    Ok(())
}

/// Validates encryption, codec, symlink attributes, and ZIP64 limits on a Central Directory entry.
fn validate_central_directory_flags(
    header: &CentralDirectoryFlags,
    central_directory_offset: u64,
) -> Result<(), PluginError> {
    if (header.flags & FLAG_ENCRYPTED) != 0 {
        return Err(PluginError::InvalidArchive {
            reason: "encrypted ZIP entries are not supported".into(),
        });
    }
    if header.compression_method != COMPRESSION_STORED
        && header.compression_method != COMPRESSION_DEFLATE
    {
        return Err(PluginError::InvalidArchive {
            reason: "only Stored and Deflate ZIP compression methods are supported".into(),
        });
    }
    if header.compressed_size == ZIP64_SENTINEL_U32
        || header.uncompressed_size == ZIP64_SENTINEL_U32
        || header.local_header_offset == ZIP64_SENTINEL_U32
    {
        return Err(PluginError::InvalidArchive {
            reason: "ZIP64 entries are not supported".into(),
        });
    }
    if u64::from(header.local_header_offset) >= central_directory_offset {
        return Err(PluginError::InvalidArchive {
            reason: "entry header offset overlaps central directory".into(),
        });
    }

    let host_system = header.version_made_by >> 8;
    if host_system == UNIX_HOST_SYSTEM
        && ((header.external_attributes >> 16) & POSIX_FILE_TYPE_MASK) == POSIX_SYMLINK_MODE
    {
        return Err(PluginError::InvalidArchive {
            reason: "symbolic links are forbidden inside .nomp archives".into(),
        });
    }
    Ok(())
}
