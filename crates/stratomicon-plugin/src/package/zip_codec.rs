// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Low-level read-only PKWARE ZIP binary codec enforcing EOCD, Central Directory, Local File
//! Header, Stored/Deflate decompression bounds, symlink rejection, and IEEE CRC-32 verification.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};

use flate2::read::DeflateDecoder;
use flate2::Crc;

use crate::error::PluginError;
use crate::manifest::paths;
use crate::manifest::types::MAX_PLUGIN_ASSET_PATH_BYTES;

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

/// ZIP `version_made_by` upper byte identifying Darwin / OS X POSIX external file attributes.
const DARWIN_HOST_SYSTEM: u16 = 19;

/// Minimum byte length of a ZIP End of Central Directory record.
const EOCD_MIN_LENGTH: usize = 22;

/// Little-endian signature of a ZIP End of Central Directory record (`PK\x05\x06`).
const EOCD_SIGNATURE: u32 = 0x0605_4B50;

/// General purpose bit flag indicating a trailing data descriptor (`crc32`/sizes in LFH may be 0).
const FLAG_DATA_DESCRIPTOR: u16 = 0x0008;

/// General purpose bit flag indicating ZIP entry encryption.
const FLAG_ENCRYPTED: u16 = 0x0001;

/// General purpose bit flag indicating masked Local File Header values (strong encryption).
const FLAG_MASKED_LOCAL_HEADER: u16 = 0x2000;

/// General purpose bit flag indicating strong encryption.
const FLAG_STRONG_ENCRYPTED: u16 = 0x0040;

/// Bitmask of all unsupported ZIP encryption and masked-header general-purpose flags.
const FORBIDDEN_ENCRYPTION_FLAGS: u16 =
    FLAG_ENCRYPTED | FLAG_STRONG_ENCRYPTED | FLAG_MASKED_LOCAL_HEADER;

/// Maximum initial buffer reservation before reading or inflating an archive entry payload (64 KiB).
const INITIAL_INFLATE_RESERVE_BYTES: usize = 64 * 1024;

/// Fixed byte length of a PKWARE ZIP Local File Header.
const LOCAL_FILE_HEADER_LENGTH: usize = 30;

/// Little-endian signature of a ZIP Local File Header (`PK\x03\x04`).
const LOCAL_FILE_HEADER_SIGNATURE: u32 = 0x0403_4B50;

/// Maximum trailing window scanned when locating a ZIP End of Central Directory record.
const MAX_EOCD_SEARCH_BYTES: usize = EOCD_MIN_LENGTH + 65_535;

/// POSIX `S_IFDIR` mode bits identifying a directory inside ZIP external file attributes.
const POSIX_DIR_MODE: u32 = 0x4000;

/// POSIX file type mask inside the upper 16 bits of ZIP external file attributes.
const POSIX_FILE_TYPE_MASK: u32 = 0xF000;

/// POSIX `S_IFREG` mode bits identifying a regular file inside ZIP external file attributes.
const POSIX_REGULAR_FILE_MODE: u32 = 0x8000;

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
    pub(crate) flags: u16,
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

/// Verified half-open byte range `[start, end)` occupied by one Local File Header and payload.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct LocalEntrySpan {
    pub(crate) end: u64,
    pub(crate) start: u64,
}

/// Header fields extracted from a ZIP Central Directory entry for validation.
#[derive(Clone, Copy, Debug)]
struct CentralDirectoryFlags {
    compressed_size: u32,
    compression_method: u16,
    external_attributes: u32,
    flags: u16,
    local_header_offset: u32,
    name_length: u16,
    uncompressed_size: u32,
    version_made_by: u16,
}

/// Tracks ASCII case-folded regular file paths, explicit directory markers, and canonical ancestor
/// directory spellings across Central Directory entries to block duplicate, file-vs-directory, and
/// case-conflicting directory collisions.
struct CentralDirectoryPathTracker {
    explicit_lowercase_dirs: HashSet<String>,
    lowercase_dirs: HashMap<String, String>,
    lowercase_files: HashSet<String>,
}

impl CentralDirectoryPathTracker {
    /// Creates a collision tracker pre-sized for `entry_count` Central Directory records.
    fn with_capacity(entry_count: usize) -> Self {
        Self {
            explicit_lowercase_dirs: HashSet::new(),
            lowercase_dirs: HashMap::new(),
            lowercase_files: HashSet::with_capacity(entry_count),
        }
    }

    /// Inserts every `/`-delimited ancestor prefix of `original_path` into `lowercase_dirs` after
    /// verifying no ancestor collides with an already recorded regular file or a differently cased
    /// directory spelling.
    fn record_ancestor_directories(
        &mut self,
        original_path: &str,
        folded_path: &str,
    ) -> Result<(), PluginError> {
        for (index, byte) in folded_path.bytes().enumerate() {
            if byte != b'/' {
                continue;
            }
            let Some(folded_ancestor) = folded_path.get(..index) else {
                return Err(PluginError::InvalidArchive {
                    reason: "archive entry path boundary is invalid".into(),
                });
            };
            let Some(original_ancestor) = original_path.get(..index) else {
                return Err(PluginError::InvalidArchive {
                    reason: "archive entry path boundary is invalid".into(),
                });
            };
            if self.lowercase_files.contains(folded_ancestor) {
                return Err(PluginError::InvalidArchive {
                    reason: "archive contains conflicting file and directory paths".into(),
                });
            }
            self.record_directory_spelling(original_ancestor, folded_ancestor)?;
        }
        Ok(())
    }

    /// Records a validated explicit directory entry (`trimmed_path` without trailing `/`) and its
    /// ancestor prefixes, rejecting duplicates, file collisions, and case-conflicting spellings.
    fn record_directory(&mut self, trimmed_path: &str) -> Result<(), PluginError> {
        let folded = trimmed_path.to_ascii_lowercase();
        if self.lowercase_files.contains(&folded)
            || !self.explicit_lowercase_dirs.insert(folded.clone())
        {
            return Err(PluginError::InvalidArchive {
                reason: "archive contains duplicate or conflicting directory entry paths".into(),
            });
        }
        self.record_ancestor_directories(trimmed_path, &folded)?;
        self.record_directory_spelling(trimmed_path, &folded)
    }

    /// Records the canonical original casing for `folded_dir` or rejects case-conflicting spellings.
    fn record_directory_spelling(
        &mut self,
        original_dir: &str,
        folded_dir: &str,
    ) -> Result<(), PluginError> {
        if let Some(existing) = self.lowercase_dirs.get(folded_dir) {
            if existing != original_dir {
                return Err(PluginError::InvalidArchive {
                    reason: "archive contains case-conflicting directory paths".into(),
                });
            }
            return Ok(());
        }
        self.lowercase_dirs
            .insert(folded_dir.to_owned(), original_dir.to_owned());
        Ok(())
    }

    /// Records a normalized regular file path and all implicit ancestor directories, rejecting
    /// case-folded duplicates, file-vs-directory collisions, and case-conflicting parent spellings.
    fn record_file(&mut self, normalized_path: &str) -> Result<(), PluginError> {
        let folded = normalized_path.to_ascii_lowercase();
        if self.lowercase_dirs.contains_key(&folded) || !self.lowercase_files.insert(folded.clone())
        {
            return Err(PluginError::InvalidArchive {
                reason: "archive contains duplicate or case-colliding entry paths".into(),
            });
        }
        self.record_ancestor_directories(normalized_path, &folded)
    }
}

/// Accumulators maintained while scanning Central Directory records for a single `.nomp` archive.
struct CentralDirectoryScanState {
    entries: BTreeMap<String, ArchiveEntryMetadata>,
    local_spans: Vec<LocalEntrySpan>,
    path_tracker: CentralDirectoryPathTracker,
    total_local_bytes: u64,
    total_uncompressed_bytes: u64,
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

    let mut state = CentralDirectoryScanState {
        entries: BTreeMap::new(),
        local_spans: Vec::with_capacity(end_of_central_directory.entry_count),
        path_tracker: CentralDirectoryPathTracker::with_capacity(
            end_of_central_directory.entry_count,
        ),
        total_local_bytes: 0,
        total_uncompressed_bytes: 0,
    };
    let mut cursor: usize = 0;

    for _ in 0..end_of_central_directory.entry_count {
        parse_central_directory_entry(
            &buffer,
            &mut cursor,
            end_of_central_directory.central_directory_offset,
            &mut state,
        )?;
    }

    if cursor != buffer.len() {
        return Err(PluginError::InvalidArchive {
            reason: "trailing bytes inside ZIP central directory".into(),
        });
    }

    verify_non_overlapping_local_spans(&mut state.local_spans)?;
    Ok(state.entries)
}

/// Reads or inflates a single entry payload into `output`, capping initial pre-allocation and
/// inflation at `min(max_bytes, declared_size) + 1` to stop spoofed-header ZIP bombs immediately.
pub(crate) fn read_decompressed_entry_bytes_into(
    file: &mut File,
    entry: &ArchiveEntryMetadata,
    max_bytes: usize,
    output: &mut Vec<u8>,
) -> Result<(), PluginError> {
    if entry.compression_method == COMPRESSION_STORED
        && entry.compressed_size != entry.uncompressed_size
    {
        return Err(PluginError::InvalidArchive {
            reason: "stored entry compressed and uncompressed sizes differ".into(),
        });
    }

    let declared_size = usize::try_from(entry.uncompressed_size).unwrap_or(usize::MAX);
    let effective_max = max_bytes.min(declared_size);
    let limit = u64::try_from(effective_max)
        .unwrap_or(u64::MAX)
        .saturating_add(1);

    output.clear();
    let initial_reserve = if entry.compression_method == COMPRESSION_STORED {
        let bounded_stored = usize::try_from(entry.compressed_size).unwrap_or(usize::MAX);
        effective_max
            .min(bounded_stored)
            .min(INITIAL_INFLATE_RESERVE_BYTES)
    } else {
        effective_max.min(INITIAL_INFLATE_RESERVE_BYTES)
    };
    if initial_reserve > output.capacity() {
        output
            .try_reserve(initial_reserve)
            .map_err(|_| PluginError::InvalidArchive {
                reason: "unable to allocate buffer for archive entry".into(),
            })?;
    }

    let compressed_stream = file.by_ref().take(u64::from(entry.compressed_size));
    if entry.compression_method == COMPRESSION_STORED {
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

/// Seeks `file` to the compressed payload of `entry` after verifying full Local File Header
/// agreement with the Central Directory (flags, codec, CRC-32, sizes, filename, and CD bounds),
/// returning the verified `[header_offset, payload_end)` byte span including `LFH.extra_length`.
pub(crate) fn seek_to_entry_payload(
    file: &mut File,
    expected_name: &str,
    entry: &ArchiveEntryMetadata,
    central_directory_offset: u64,
    file_length: u64,
) -> Result<LocalEntrySpan, PluginError> {
    if central_directory_offset > file_length {
        return Err(PluginError::InvalidArchive {
            reason: "central directory offset exceeds file length".into(),
        });
    }
    let header_offset = u64::from(entry.local_header_offset);
    let header_length_u64 = u64::try_from(LOCAL_FILE_HEADER_LENGTH).unwrap_or(30);
    if header_offset.saturating_add(header_length_u64) > central_directory_offset {
        return Err(PluginError::InvalidArchive {
            reason: "local file header offset overlaps central directory".into(),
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
    let local_flags = read_u16_le(&local_header, 6)?;
    let local_method = read_u16_le(&local_header, 8)?;
    let local_crc32 = read_u32_le(&local_header, 14)?;
    let local_compressed_size = read_u32_le(&local_header, 18)?;
    let local_uncompressed_size = read_u32_le(&local_header, 22)?;
    if (local_flags & FORBIDDEN_ENCRYPTION_FLAGS) != 0
        || (local_flags & FLAG_DATA_DESCRIPTOR) != (entry.flags & FLAG_DATA_DESCRIPTOR)
        || local_method != entry.compression_method
    {
        return Err(PluginError::InvalidArchive {
            reason: "local file header disagrees with central directory".into(),
        });
    }

    let uses_data_descriptor = (local_flags & FLAG_DATA_DESCRIPTOR) != 0;
    let metadata_matches = if uses_data_descriptor {
        (local_crc32 == 0 || local_crc32 == entry.crc32)
            && (local_compressed_size == 0 || local_compressed_size == entry.compressed_size)
            && (local_uncompressed_size == 0 || local_uncompressed_size == entry.uncompressed_size)
    } else {
        local_crc32 == entry.crc32
            && local_compressed_size == entry.compressed_size
            && local_uncompressed_size == entry.uncompressed_size
    };
    if !metadata_matches {
        return Err(PluginError::InvalidArchive {
            reason: "local file header metadata disagrees with central directory".into(),
        });
    }

    let raw_name_length = read_u16_le(&local_header, 26)?;
    let name_length = usize::from(raw_name_length);
    let extra_length = u64::from(read_u16_le(&local_header, 28)?);
    if name_length != expected_name.len() || name_length > MAX_PLUGIN_ASSET_PATH_BYTES {
        return Err(PluginError::InvalidArchive {
            reason: "local file header name disagrees with central directory".into(),
        });
    }
    let payload_offset = header_offset
        .checked_add(header_length_u64)
        .and_then(|value| value.checked_add(u64::from(raw_name_length)))
        .and_then(|value| value.checked_add(extra_length))
        .ok_or_else(|| PluginError::InvalidArchive {
            reason: "entry payload offset overflows archive bounds".into(),
        })?;
    let payload_end = payload_offset
        .checked_add(u64::from(entry.compressed_size))
        .ok_or_else(|| PluginError::InvalidArchive {
            reason: "entry payload end overflows archive bounds".into(),
        })?;
    if payload_end > central_directory_offset {
        return Err(PluginError::InvalidArchive {
            reason: "entry payload overlaps central directory".into(),
        });
    }

    let mut name_buffer = [0_u8; MAX_PLUGIN_ASSET_PATH_BYTES];
    file.read_exact(&mut name_buffer[..name_length])?;
    if &name_buffer[..name_length] != expected_name.as_bytes() {
        return Err(PluginError::InvalidArchive {
            reason: "local file header name disagrees with central directory".into(),
        });
    }

    if extra_length > 0 {
        file.seek(SeekFrom::Start(payload_offset))?;
    }
    Ok(LocalEntrySpan {
        end: payload_end,
        start: header_offset,
    })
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

/// Computes the minimum local byte span `[offset, offset + 30 + name_length + compressed_size)`
/// declared by a Central Directory record and verifies it fits before `central_directory_offset`.
fn compute_minimum_local_span(
    local_header_offset: u32,
    name_length: u16,
    compressed_size: u32,
    central_directory_offset: u64,
) -> Result<LocalEntrySpan, PluginError> {
    let start = u64::from(local_header_offset);
    let header_length_u64 = u64::try_from(LOCAL_FILE_HEADER_LENGTH).unwrap_or(30);
    let end = start
        .checked_add(header_length_u64)
        .and_then(|value| value.checked_add(u64::from(name_length)))
        .and_then(|value| value.checked_add(u64::from(compressed_size)))
        .ok_or_else(|| PluginError::InvalidArchive {
            reason: "entry span overflows archive bounds".into(),
        })?;
    if end > central_directory_offset {
        return Err(PluginError::InvalidArchive {
            reason: "entry header or payload overlaps central directory".into(),
        });
    }
    Ok(LocalEntrySpan { end, start })
}

/// Parses one Central Directory entry header at `*cursor` and updates `state`.
fn parse_central_directory_entry(
    buffer: &[u8],
    cursor: &mut usize,
    central_directory_offset: u64,
    state: &mut CentralDirectoryScanState,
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
    let raw_name_length = read_u16_le(buffer, header_start + 28)?;
    let name_length = usize::from(raw_name_length);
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
    let is_directory_entry = raw_name.ends_with('/');

    let header_flags = CentralDirectoryFlags {
        compressed_size,
        compression_method,
        external_attributes,
        flags,
        local_header_offset,
        name_length: raw_name_length,
        uncompressed_size,
        version_made_by,
    };
    let minimum_span = validate_central_directory_flags(
        &header_flags,
        central_directory_offset,
        is_directory_entry,
    )?;
    state.total_local_bytes = state
        .total_local_bytes
        .saturating_add(minimum_span.end.saturating_sub(minimum_span.start));
    if state.total_local_bytes > central_directory_offset {
        return Err(PluginError::InvalidArchive {
            reason: "archive cumulative local entry bytes exceed central directory offset".into(),
        });
    }
    state.local_spans.push(minimum_span);

    if is_directory_entry {
        let trimmed =
            validate_archive_directory_entry(raw_name, compressed_size, uncompressed_size)?;
        state.path_tracker.record_directory(trimmed)?;
        return Ok(());
    }

    let max_uncompressed = u64::try_from(MAX_ARCHIVE_UNCOMPRESSED_BYTES).unwrap_or(u64::MAX);
    state.total_uncompressed_bytes = state
        .total_uncompressed_bytes
        .saturating_add(u64::from(uncompressed_size));
    if state.total_uncompressed_bytes > max_uncompressed {
        return Err(PluginError::InvalidArchive {
            reason: "archive exceeds maximum total uncompressed size".into(),
        });
    }

    let normalized = paths::normalize_plugin_relative_path(raw_name)?;
    state.path_tracker.record_file(&normalized)?;

    state.entries.insert(
        normalized,
        ArchiveEntryMetadata {
            compressed_size,
            compression_method,
            crc32,
            flags,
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
) -> Result<&str, PluginError> {
    let trimmed = raw_name
        .strip_suffix('/')
        .ok_or(PluginError::InvalidRelativePath)?;
    if trimmed.is_empty() {
        return Err(PluginError::InvalidRelativePath);
    }
    let validated = paths::validate_plugin_relative_path(trimmed)?;
    if compressed_size != 0 || uncompressed_size != 0 {
        return Err(PluginError::InvalidArchive {
            reason: "directory entry must not carry payload bytes".into(),
        });
    }
    Ok(validated)
}

/// Validates encryption, codec, Stored sizing, POSIX file modes, and ZIP64 limits on a Central
/// Directory entry, returning its minimum local byte span `[start, end)`.
fn validate_central_directory_flags(
    header: &CentralDirectoryFlags,
    central_directory_offset: u64,
    is_directory_entry: bool,
) -> Result<LocalEntrySpan, PluginError> {
    if (header.flags & FORBIDDEN_ENCRYPTION_FLAGS) != 0 {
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
    if header.compression_method == COMPRESSION_STORED
        && header.compressed_size != header.uncompressed_size
    {
        return Err(PluginError::InvalidArchive {
            reason: "stored entry compressed and uncompressed sizes differ".into(),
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
    let minimum_span = compute_minimum_local_span(
        header.local_header_offset,
        header.name_length,
        header.compressed_size,
        central_directory_offset,
    )?;

    let mode_type = (header.external_attributes >> 16) & POSIX_FILE_TYPE_MASK;
    if mode_type == POSIX_SYMLINK_MODE {
        return Err(PluginError::InvalidArchive {
            reason: "symbolic links are forbidden inside .nomp archives".into(),
        });
    }
    let host_system = header.version_made_by >> 8;
    if (host_system == UNIX_HOST_SYSTEM || host_system == DARWIN_HOST_SYSTEM) && mode_type != 0 {
        let expected_mode = if is_directory_entry {
            POSIX_DIR_MODE
        } else {
            POSIX_REGULAR_FILE_MODE
        };
        if mode_type != expected_mode {
            return Err(PluginError::InvalidArchive {
                reason: "non-regular POSIX file types are forbidden inside .nomp archives".into(),
            });
        }
    }
    Ok(minimum_span)
}

/// Verifies that sorted local entry byte spans are strictly disjoint (blocking overlapping and
/// duplicate `local_header_offset` amplification archives).
fn verify_non_overlapping_local_spans(spans: &mut [LocalEntrySpan]) -> Result<(), PluginError> {
    spans.sort_unstable_by_key(|span| (span.start, span.end));
    for pair in spans.windows(2) {
        if pair[0].end > pair[1].start {
            return Err(PluginError::InvalidArchive {
                reason: "archive contains overlapping local entry byte ranges".into(),
            });
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};

    use super::*;

    static ZIP_TEST_COUNTER: AtomicU64 = AtomicU64::new(0);

    fn unique_temp_file(label: &str) -> PathBuf {
        let sequence = ZIP_TEST_COUNTER.fetch_add(1, Ordering::Relaxed);
        std::env::temp_dir().join(format!(
            "stratomicon-zip-codec-{label}-{}-{sequence}.nomp",
            std::process::id()
        ))
    }

    fn build_single_spoofed_lfh(name: &str, method: u16, uncompressed_size: u32) -> Vec<u8> {
        let name_bytes = name.as_bytes();
        let name_len = u16::try_from(name_bytes.len()).unwrap_or(u16::MAX);
        let mut bytes = Vec::new();
        bytes.extend_from_slice(&LOCAL_FILE_HEADER_SIGNATURE.to_le_bytes());
        bytes.extend_from_slice(&20_u16.to_le_bytes());
        bytes.extend_from_slice(&0_u16.to_le_bytes());
        bytes.extend_from_slice(&method.to_le_bytes());
        bytes.extend_from_slice(&0_u16.to_le_bytes());
        bytes.extend_from_slice(&0_u16.to_le_bytes());
        bytes.extend_from_slice(&0_u32.to_le_bytes());
        bytes.extend_from_slice(&0_u32.to_le_bytes());
        bytes.extend_from_slice(&uncompressed_size.to_le_bytes());
        bytes.extend_from_slice(&name_len.to_le_bytes());
        bytes.extend_from_slice(&0_u16.to_le_bytes());
        bytes.extend_from_slice(name_bytes);
        bytes
    }

    #[test]
    fn spoofed_zero_byte_entry_does_not_preallocate_32_mib() {
        let spoofed_size = u32::try_from(MAX_ARCHIVE_FILE_BYTES).expect("32 MiB fits u32");
        for (label, method) in [
            ("stored", COMPRESSION_STORED),
            ("deflate", COMPRESSION_DEFLATE),
        ] {
            let path = unique_temp_file(label);
            let lfh = build_single_spoofed_lfh("assets/spoof.bin", method, spoofed_size);
            fs::write(&path, &lfh).expect("write spoofed lfh");

            let mut file = File::open(&path).expect("open spoofed file");
            let file_len = file.metadata().expect("meta").len();
            assert!(file_len < 1024);

            let entry = ArchiveEntryMetadata {
                compressed_size: 0,
                compression_method: method,
                crc32: 0,
                flags: 0,
                local_header_offset: 0,
                uncompressed_size: spoofed_size,
            };
            let span =
                seek_to_entry_payload(&mut file, "assets/spoof.bin", &entry, file_len, file_len)
                    .expect("seek to payload");
            assert_eq!(
                span,
                LocalEntrySpan {
                    end: file_len,
                    start: 0,
                }
            );
            let mut scratch = Vec::new();
            let result = read_decompressed_entry_bytes_into(
                &mut file,
                &entry,
                MAX_ARCHIVE_FILE_BYTES,
                &mut scratch,
            );
            let _ = fs::remove_file(&path);
            assert!(result.is_err(), "spoofed {label} entry must fail");
            assert!(
                scratch.capacity() <= INITIAL_INFLATE_RESERVE_BYTES,
                "spoofed {label} entry pre-allocated {} bytes from a {file_len}-byte file",
                scratch.capacity()
            );
        }
    }
}
