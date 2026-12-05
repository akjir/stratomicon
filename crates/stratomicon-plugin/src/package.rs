// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Unified read-only runtime plugin package source supporting equal unpacked directories
//! and `.nomp` ZIP archives without temporary disk extraction.

use std::collections::{BTreeMap, HashSet};
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use flate2::read::DeflateDecoder;
use flate2::Crc;
use serde::{Deserialize, Serialize};
use stratomicon_library::{
    CanonicalDigestHasher, PLUGIN_PACKAGE_EXCLUDED_TOP_DIRS, PLUGIN_PACKAGE_HASH_DOMAIN,
};

use crate::error::PluginError;
use crate::manifest::normalize_plugin_relative_path;
use crate::manifest_types::PLUGIN_MANIFEST_FILE_NAME;

/// Fixed byte length of a PKWARE ZIP Central Directory file header.
const CENTRAL_DIRECTORY_HEADER_LEN: usize = 46;

/// Little-endian signature of a ZIP Central Directory file header (`PK\x01\x02`).
const CENTRAL_DIRECTORY_SIGNATURE: u32 = 0x0201_4B50;

/// ZIP compression method `8` (RFC 1951 raw DEFLATE).
const COMPRESSION_DEFLATE: u16 = 8;

/// ZIP compression method `0` (uncompressed Stored bytes).
const COMPRESSION_STORED: u16 = 0;

/// Minimum byte length of a ZIP End of Central Directory record.
const EOCD_MIN_LEN: usize = 22;

/// Little-endian signature of a ZIP End of Central Directory record (`PK\x05\x06`).
const EOCD_SIGNATURE: u32 = 0x0605_4B50;

/// General purpose bit flag indicating ZIP entry encryption.
const FLAG_ENCRYPTED: u16 = 0x0001;

/// Fixed byte length of a PKWARE ZIP Local File Header.
const LOCAL_FILE_HEADER_LEN: usize = 30;

/// Little-endian signature of a ZIP Local File Header (`PK\x03\x04`).
const LOCAL_FILE_HEADER_SIGNATURE: u32 = 0x0403_4B50;

/// Maximum number of Central Directory entries permitted inside a single `.nomp` archive.
pub const MAX_ARCHIVE_ENTRIES: usize = 512;

/// Maximum permitted `.nomp` archive file size on disk (32 MiB).
pub const MAX_ARCHIVE_FILE_BYTES: usize = 32 * 1024 * 1024;

/// Maximum trailing window scanned when locating a ZIP End of Central Directory record.
const MAX_EOCD_SEARCH_BYTES: usize = EOCD_MIN_LEN + 65_535;

/// Canonical file extension for packaged Stratomicon runtime plugin ZIP archives.
pub const PLUGIN_PACKAGE_EXTENSION: &str = ".nomp";

/// Canonical MIME type for packaged Stratomicon runtime plugin `.nomp` archives.
pub const PLUGIN_PACKAGE_MIME_TYPE: &str = "application/vnd.stratomicon.plugin+zip";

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

/// Validated, bounded reader for a packaged `.nomp` runtime plugin ZIP archive.
#[derive(Clone, Debug)]
pub struct NompArchive {
    archive_path: PathBuf,
    entries: BTreeMap<String, ArchiveEntryMeta>,
}

impl NompArchive {
    /// Opens and validates a `.nomp` ZIP archive Central Directory enforcing strict path and size caps.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] when the archive is a symlink, exceeds [`MAX_ARCHIVE_FILE_BYTES`],
    /// contains unsafe or duplicate entries, uses unsupported features, or omits root `plugin.nom`.
    pub fn open(path: &Path) -> Result<Self, PluginError> {
        let link_metadata = fs::symlink_metadata(path)?;
        if link_metadata.file_type().is_symlink() || !link_metadata.is_file() {
            return Err(PluginError::InvalidArchive {
                reason: "archive path must be a regular non-symlink file".into(),
            });
        }

        let file_len = usize::try_from(link_metadata.len()).unwrap_or(usize::MAX);
        if file_len > MAX_ARCHIVE_FILE_BYTES {
            return Err(PluginError::ArchiveTooLarge {
                length: file_len,
                max_length: MAX_ARCHIVE_FILE_BYTES,
            });
        }

        let canonical_path = fs::canonicalize(path)?;
        let mut file = File::open(&canonical_path)?;
        let actual_len = file.metadata()?.len();
        let eocd = locate_end_of_central_directory(&mut file, actual_len)?;
        let entries = read_central_directory_entries(&mut file, &eocd, actual_len)?;

        if !entries.contains_key(PLUGIN_MANIFEST_FILE_NAME) {
            return Err(PluginError::InvalidArchive {
                reason: "archive must contain plugin.nom at package root".into(),
            });
        }

        Ok(Self {
            archive_path: canonical_path,
            entries,
        })
    }

    /// Computes the canonical SHA-256 hex digest over all runtime files inside this `.nomp` archive.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] when reading or verifying any archive entry fails.
    pub fn compute_sha256_hex(&self) -> Result<String, PluginError> {
        let mut hasher = CanonicalDigestHasher::new(PLUGIN_PACKAGE_HASH_DOMAIN);
        for relative_path in self.entries.keys() {
            if is_excluded_runtime_relative_path(relative_path) {
                continue;
            }
            let bytes = self.read_entry(relative_path, MAX_ARCHIVE_FILE_BYTES)?;
            hasher.add_entry(relative_path, &bytes);
        }
        Ok(hasher.finalize_hex())
    }

    /// Returns true when the normalized `relative_path` exists as a regular file inside this archive.
    #[must_use]
    pub fn has_entry(&self, relative_path: &str) -> bool {
        let Ok(normalized) = normalize_plugin_relative_path(relative_path) else {
            return false;
        };
        self.entries.contains_key(&normalized)
    }

    /// Reads and verifies one entry from this `.nomp` archive enforcing `max_bytes` during streaming.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] when the path is invalid or missing, decompressed size exceeds
    /// `max_bytes`, local headers are malformed, or CRC-32 verification fails.
    pub fn read_entry(
        &self,
        raw_relative_path: &str,
        max_bytes: usize,
    ) -> Result<Vec<u8>, PluginError> {
        let normalized = normalize_plugin_relative_path(raw_relative_path)?;
        let entry = self
            .entries
            .get(&normalized)
            .ok_or(PluginError::AssetNotFound)?;

        let declared_size = usize::try_from(entry.uncompressed_size).unwrap_or(usize::MAX);
        if declared_size > max_bytes {
            return Err(PluginError::AssetTooLarge {
                length: declared_size,
                max_length: max_bytes,
            });
        }

        let mut file = File::open(&self.archive_path)?;
        let file_len = file.metadata()?.len();
        seek_to_entry_payload(&mut file, entry, file_len)?;
        let bytes = read_decompressed_entry_bytes(&mut file, entry, max_bytes)?;
        verify_entry_integrity(&bytes, entry)?;
        Ok(bytes)
    }
}

/// Identifies the storage format of a loaded runtime plugin package.
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PluginPackageFormat {
    /// Packaged `.nomp` ZIP archive file.
    Archive,
    /// Unpacked directory on disk.
    Directory,
    /// In-memory synthetic registration without a disk package root.
    #[default]
    Inline,
}

impl PluginPackageFormat {
    /// Returns the canonical lowercase package format identifier.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Archive => "archive",
            Self::Directory => "directory",
            Self::Inline => "inline",
        }
    }
}

/// Unified read-only package backend powering both unpacked directories and `.nomp` archives.
#[derive(Clone, Debug)]
pub(crate) enum PluginPackageSource {
    /// Read-only `.nomp` ZIP archive backend.
    Archive(NompArchive),
    /// Canonicalized read-only unpacked directory backend.
    Directory(PathBuf),
    /// In-memory synthetic plugin with no backing files.
    Inline,
}

impl PluginPackageSource {
    /// Computes the canonical SHA-256 hex digest for directory and `.nomp` archive packages.
    ///
    /// Returns `Ok(None)` for synthetic in-memory inline registrations.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] when reading package entries fails or exceeds size bounds.
    pub(crate) fn compute_sha256_hex(&self) -> Result<Option<String>, PluginError> {
        match self {
            Self::Archive(archive) => archive.compute_sha256_hex().map(Some),
            Self::Directory(canonical_root) => {
                compute_directory_package_sha256(canonical_root).map(Some)
            }
            Self::Inline => Ok(None),
        }
    }

    /// Returns the [`PluginPackageFormat`] represented by this backend.
    #[must_use]
    pub(crate) const fn format(&self) -> PluginPackageFormat {
        match self {
            Self::Archive(_) => PluginPackageFormat::Archive,
            Self::Directory(_) => PluginPackageFormat::Directory,
            Self::Inline => PluginPackageFormat::Inline,
        }
    }

    /// Returns true when `relative_path` resolves to a contained regular file in this package.
    #[must_use]
    pub(crate) fn has_file(&self, relative_path: &str) -> bool {
        match self {
            Self::Archive(archive) => archive.has_entry(relative_path),
            Self::Directory(canonical_root) => {
                resolve_contained_directory_file(canonical_root, relative_path).is_ok()
            }
            Self::Inline => false,
        }
    }

    /// Reads a contained regular file from this package enforcing `max_bytes` before/during reading.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] when the path is invalid, escapes containment, is missing, or exceeds bounds.
    pub(crate) fn read_file(
        &self,
        raw_relative_path: &str,
        max_bytes: usize,
    ) -> Result<Vec<u8>, PluginError> {
        match self {
            Self::Archive(archive) => archive.read_entry(raw_relative_path, max_bytes),
            Self::Directory(canonical_root) => {
                let target = resolve_contained_directory_file(canonical_root, raw_relative_path)?;
                read_bounded_directory_file(&target, max_bytes)
            }
            Self::Inline => Err(PluginError::AssetNotFound),
        }
    }
}

/// Validated metadata for one regular file entry indexed from a `.nomp` Central Directory.
#[derive(Clone, Copy, Debug)]
struct ArchiveEntryMeta {
    compressed_size: u32,
    compression_method: u16,
    crc32: u32,
    local_header_offset: u32,
    uncompressed_size: u32,
}

/// Header fields extracted from a ZIP Central Directory entry for validation.
#[derive(Clone, Copy, Debug)]
struct CentralDirectoryFlags {
    compressed_size: u32,
    compression_method: u16,
    external_attr: u32,
    flags: u16,
    local_header_offset: u32,
    uncompressed_size: u32,
    version_made_by: u16,
}

/// Parsed bounds of the ZIP Central Directory located via the EOCD record.
#[derive(Clone, Copy, Debug)]
struct EndOfCentralDirectory {
    central_dir_offset: u64,
    central_dir_size: usize,
    entry_count: usize,
}

/// Computes the canonical SHA-256 hex digest of an unpacked runtime plugin directory.
///
/// Excludes symlinks, hidden dot-entries, `.nomp` archives, and development top-level directories
/// (`wasm`, `target`, `node_modules`, `tests`) so unpacked directories and `.nomp` archives built
/// from them produce identical digests.
///
/// # Errors
///
/// Returns [`PluginError`] when `plugin_dir` is unreadable, contains invalid paths, or exceeds caps.
pub fn compute_directory_package_sha256(plugin_dir: &Path) -> Result<String, PluginError> {
    let canonical_root = fs::canonicalize(plugin_dir)?;
    let relative_files = collect_sorted_runtime_directory_files(&canonical_root)?;
    let mut hasher = CanonicalDigestHasher::new(PLUGIN_PACKAGE_HASH_DOMAIN);
    for (relative_path, absolute_path) in relative_files {
        let bytes = read_bounded_directory_file(&absolute_path, MAX_ARCHIVE_FILE_BYTES)?;
        hasher.add_entry(&relative_path, &bytes);
    }
    Ok(hasher.finalize_hex())
}

/// Returns true when `file_name` ends with `.nomp` (case-insensitive) and has a non-empty stem.
#[must_use]
pub fn has_nomp_extension(file_name: &str) -> bool {
    let ext_len = PLUGIN_PACKAGE_EXTENSION.len();
    file_name.len() > ext_len
        && file_name[file_name.len() - ext_len..].eq_ignore_ascii_case(PLUGIN_PACKAGE_EXTENSION)
}

/// Collects all runtime regular files under `canonical_root` sorted by normalized relative path.
fn collect_sorted_runtime_directory_files(
    canonical_root: &Path,
) -> Result<Vec<(String, PathBuf)>, PluginError> {
    let mut pending = vec![(String::new(), canonical_root.to_path_buf())];
    let mut collected = Vec::new();

    while let Some((prefix, current_dir)) = pending.pop() {
        scan_runtime_directory_level(&prefix, &current_dir, &mut pending, &mut collected)?;
    }

    collected.sort_by(|left, right| left.0.cmp(&right.0));
    Ok(collected)
}

/// Returns true when `relative_path` targets an excluded dev directory or `.nomp` file.
fn is_excluded_runtime_relative_path(relative_path: &str) -> bool {
    let top_segment = relative_path.split('/').next().unwrap_or("");
    if PLUGIN_PACKAGE_EXCLUDED_TOP_DIRS.contains(&top_segment) {
        return true;
    }
    has_nomp_extension(relative_path)
}

/// Scans one directory level, queueing runtime subdirectories and recording regular runtime files.
fn scan_runtime_directory_level(
    prefix: &str,
    directory: &Path,
    pending: &mut Vec<(String, PathBuf)>,
    collected: &mut Vec<(String, PathBuf)>,
) -> Result<(), PluginError> {
    for entry_result in fs::read_dir(directory)? {
        let entry = entry_result?;
        let file_type = entry.file_type()?;
        if file_type.is_symlink() {
            continue;
        }
        let file_name = entry.file_name();
        let Some(name_str) = file_name.to_str() else {
            continue;
        };
        if name_str.starts_with('.') {
            continue;
        }
        let relative = if prefix.is_empty() {
            name_str.to_owned()
        } else {
            format!("{prefix}/{name_str}")
        };
        if file_type.is_dir() {
            if prefix.is_empty() && PLUGIN_PACKAGE_EXCLUDED_TOP_DIRS.contains(&name_str) {
                continue;
            }
            pending.push((relative, entry.path()));
        } else if file_type.is_file() && !has_nomp_extension(name_str) {
            if collected.len() >= MAX_ARCHIVE_ENTRIES {
                return Err(PluginError::InvalidArchive {
                    reason: "plugin directory exceeds maximum runtime file count".into(),
                });
            }
            let normalized = normalize_plugin_relative_path(&relative)?;
            collected.push((normalized, entry.path()));
        }
    }
    Ok(())
}

/// Locates and validates the ZIP End of Central Directory record in the trailing window of `file`.
fn locate_end_of_central_directory(
    file: &mut File,
    file_len: u64,
) -> Result<EndOfCentralDirectory, PluginError> {
    let min_len = u64::try_from(EOCD_MIN_LEN).unwrap_or(22);
    if file_len < min_len {
        return Err(PluginError::InvalidArchive {
            reason: "archive is smaller than minimum ZIP header".into(),
        });
    }

    let max_window = u64::try_from(MAX_EOCD_SEARCH_BYTES).unwrap_or(u64::MAX);
    let search_len = usize::try_from(file_len.min(max_window)).unwrap_or(MAX_EOCD_SEARCH_BYTES);
    let search_start = file_len.saturating_sub(u64::try_from(search_len).unwrap_or(0));
    file.seek(SeekFrom::Start(search_start))?;

    let mut buffer = vec![0_u8; search_len];
    file.read_exact(&mut buffer)?;

    let last_candidate = search_len.saturating_sub(EOCD_MIN_LEN);
    for offset in (0..=last_candidate).rev() {
        if read_u32_le(&buffer, offset)? != EOCD_SIGNATURE {
            continue;
        }
        let comment_len = usize::from(read_u16_le(&buffer, offset + 20)?);
        if offset + EOCD_MIN_LEN + comment_len != search_len {
            continue;
        }
        let eocd_file_offset = search_start.saturating_add(u64::try_from(offset).unwrap_or(0));
        return parse_eocd_record(&buffer[offset..offset + EOCD_MIN_LEN], eocd_file_offset);
    }

    Err(PluginError::InvalidArchive {
        reason: "ZIP end of central directory signature not found".into(),
    })
}

/// Parses one Central Directory entry header at `*cursor` and inserts regular files into `entries`.
fn parse_central_directory_entry(
    buffer: &[u8],
    cursor: &mut usize,
    central_dir_offset: u64,
    entries: &mut BTreeMap<String, ArchiveEntryMeta>,
    lowercase_names: &mut HashSet<String>,
) -> Result<(), PluginError> {
    if cursor.saturating_add(CENTRAL_DIRECTORY_HEADER_LEN) > buffer.len() {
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
    let name_len = usize::from(read_u16_le(buffer, header_start + 28)?);
    let extra_len = usize::from(read_u16_le(buffer, header_start + 30)?);
    let comment_len = usize::from(read_u16_le(buffer, header_start + 32)?);
    let disk_number_start = read_u16_le(buffer, header_start + 34)?;
    let external_attr = read_u32_le(buffer, header_start + 38)?;
    let local_header_offset = read_u32_le(buffer, header_start + 42)?;
    if disk_number_start != 0 {
        return Err(PluginError::InvalidArchive {
            reason: "multi-disk ZIP entries are not supported".into(),
        });
    }

    let header_flags = CentralDirectoryFlags {
        compressed_size,
        compression_method,
        external_attr,
        flags,
        local_header_offset,
        uncompressed_size,
        version_made_by,
    };
    validate_central_directory_flags(&header_flags, central_dir_offset)?;

    let name_start = header_start + CENTRAL_DIRECTORY_HEADER_LEN;
    let name_end = name_start.saturating_add(name_len);
    let next_cursor = name_end
        .saturating_add(extra_len)
        .saturating_add(comment_len);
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

    let normalized = normalize_plugin_relative_path(raw_name)?;
    let folded = normalized.to_ascii_lowercase();
    if !lowercase_names.insert(folded) {
        return Err(PluginError::InvalidArchive {
            reason: "archive contains duplicate or case-colliding entry paths".into(),
        });
    }

    entries.insert(
        normalized,
        ArchiveEntryMeta {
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
fn parse_eocd_record(
    record: &[u8],
    eocd_file_offset: u64,
) -> Result<EndOfCentralDirectory, PluginError> {
    let disk_number = read_u16_le(record, 4)?;
    let cd_start_disk = read_u16_le(record, 6)?;
    let disk_entries = read_u16_le(record, 8)?;
    let total_entries = read_u16_le(record, 10)?;
    let cd_size_u32 = read_u32_le(record, 12)?;
    let cd_offset_u32 = read_u32_le(record, 16)?;

    if disk_number != 0 || cd_start_disk != 0 || disk_entries != total_entries {
        return Err(PluginError::InvalidArchive {
            reason: "multi-disk ZIP archives are not supported".into(),
        });
    }
    if total_entries == ZIP64_SENTINEL_U16
        || cd_size_u32 == ZIP64_SENTINEL_U32
        || cd_offset_u32 == ZIP64_SENTINEL_U32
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

    let central_dir_offset = u64::from(cd_offset_u32);
    let central_dir_size_u64 = u64::from(cd_size_u32);
    if central_dir_offset.saturating_add(central_dir_size_u64) > eocd_file_offset {
        return Err(PluginError::InvalidArchive {
            reason: "central directory extends beyond archive bounds".into(),
        });
    }

    let central_dir_size =
        usize::try_from(cd_size_u32).map_err(|_| PluginError::InvalidArchive {
            reason: "central directory size exceeds host limits".into(),
        })?;
    if central_dir_size > MAX_ARCHIVE_FILE_BYTES {
        return Err(PluginError::InvalidArchive {
            reason: "central directory size exceeds archive cap".into(),
        });
    }

    Ok(EndOfCentralDirectory {
        central_dir_offset,
        central_dir_size,
        entry_count,
    })
}

/// Reads a validated directory file enforcing `max_bytes` both before and during streaming.
fn read_bounded_directory_file(path: &Path, max_bytes: usize) -> Result<Vec<u8>, PluginError> {
    let metadata = fs::metadata(path)?;
    let declared_length = usize::try_from(metadata.len()).unwrap_or(usize::MAX);
    if declared_length > max_bytes {
        return Err(PluginError::AssetTooLarge {
            length: declared_length,
            max_length: max_bytes,
        });
    }

    let file = File::open(path)?;
    let limit = u64::try_from(max_bytes)
        .unwrap_or(u64::MAX)
        .saturating_add(1);
    let mut output = Vec::with_capacity(declared_length);
    file.take(limit).read_to_end(&mut output)?;
    if output.len() > max_bytes {
        return Err(PluginError::AssetTooLarge {
            length: output.len(),
            max_length: max_bytes,
        });
    }
    Ok(output)
}

/// Reads and validates all Central Directory entries from `file`.
fn read_central_directory_entries(
    file: &mut File,
    eocd: &EndOfCentralDirectory,
    file_len: u64,
) -> Result<BTreeMap<String, ArchiveEntryMeta>, PluginError> {
    if eocd
        .central_dir_offset
        .saturating_add(u64::try_from(eocd.central_dir_size).unwrap_or(u64::MAX))
        > file_len
    {
        return Err(PluginError::InvalidArchive {
            reason: "central directory exceeds file length".into(),
        });
    }

    file.seek(SeekFrom::Start(eocd.central_dir_offset))?;
    let mut buffer = vec![0_u8; eocd.central_dir_size];
    file.read_exact(&mut buffer)?;

    let mut entries = BTreeMap::new();
    let mut lowercase_names = HashSet::with_capacity(eocd.entry_count);
    let mut cursor: usize = 0;

    for _ in 0..eocd.entry_count {
        parse_central_directory_entry(
            &buffer,
            &mut cursor,
            eocd.central_dir_offset,
            &mut entries,
            &mut lowercase_names,
        )?;
    }

    if cursor != buffer.len() {
        return Err(PluginError::InvalidArchive {
            reason: "trailing bytes inside ZIP central directory".into(),
        });
    }

    Ok(entries)
}

/// Reads or inflates a single entry payload from `file` enforcing `max_bytes` against ZIP bombs.
fn read_decompressed_entry_bytes(
    file: &mut File,
    entry: &ArchiveEntryMeta,
    max_bytes: usize,
) -> Result<Vec<u8>, PluginError> {
    let capacity = usize::try_from(entry.uncompressed_size)
        .unwrap_or(max_bytes)
        .min(max_bytes);
    let compressed_stream = file.take(u64::from(entry.compressed_size));

    if entry.compression_method == COMPRESSION_STORED {
        if entry.compressed_size != entry.uncompressed_size {
            return Err(PluginError::InvalidArchive {
                reason: "stored entry compressed and uncompressed sizes differ".into(),
            });
        }
        let mut output = Vec::with_capacity(capacity);
        let limit = u64::try_from(max_bytes)
            .unwrap_or(u64::MAX)
            .saturating_add(1);
        compressed_stream.take(limit).read_to_end(&mut output)?;
        if output.len() > max_bytes {
            return Err(PluginError::AssetTooLarge {
                length: output.len(),
                max_length: max_bytes,
            });
        }
        return Ok(output);
    }

    let limit = u64::try_from(max_bytes)
        .unwrap_or(u64::MAX)
        .saturating_add(1);
    let decoder = DeflateDecoder::new(compressed_stream);
    let mut output = Vec::with_capacity(capacity);
    decoder
        .take(limit)
        .read_to_end(&mut output)
        .map_err(|_| PluginError::InvalidArchive {
            reason: "deflate decompression failed".into(),
        })?;
    if output.len() > max_bytes {
        return Err(PluginError::AssetTooLarge {
            length: output.len(),
            max_length: max_bytes,
        });
    }
    Ok(output)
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

/// Resolves `raw_relative_path` under `canonical_root`, rejecting missing files or symlink escapes.
fn resolve_contained_directory_file(
    canonical_root: &Path,
    raw_relative_path: &str,
) -> Result<PathBuf, PluginError> {
    let normalized = normalize_plugin_relative_path(raw_relative_path)?;
    let candidate = canonical_root.join(normalized);
    if !candidate.exists() {
        return Err(PluginError::AssetNotFound);
    }
    let canonical_target = fs::canonicalize(candidate)?;
    if !canonical_target.starts_with(canonical_root) || !canonical_target.is_file() {
        return Err(PluginError::InvalidRelativePath);
    }
    Ok(canonical_target)
}

/// Seeks `file` to the compressed payload of `entry` after validating its Local File Header.
fn seek_to_entry_payload(
    file: &mut File,
    entry: &ArchiveEntryMeta,
    file_len: u64,
) -> Result<(), PluginError> {
    let header_offset = u64::from(entry.local_header_offset);
    let header_len_u64 = u64::try_from(LOCAL_FILE_HEADER_LEN).unwrap_or(30);
    if header_offset.saturating_add(header_len_u64) > file_len {
        return Err(PluginError::InvalidArchive {
            reason: "local file header offset exceeds file length".into(),
        });
    }

    file.seek(SeekFrom::Start(header_offset))?;
    let mut local_header = [0_u8; LOCAL_FILE_HEADER_LEN];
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

    let name_len = u64::from(read_u16_le(&local_header, 26)?);
    let extra_len = u64::from(read_u16_le(&local_header, 28)?);
    let payload_offset = header_offset
        .saturating_add(header_len_u64)
        .saturating_add(name_len)
        .saturating_add(extra_len);
    if payload_offset.saturating_add(u64::from(entry.compressed_size)) > file_len {
        return Err(PluginError::InvalidArchive {
            reason: "entry payload extends past end of archive".into(),
        });
    }

    file.seek(SeekFrom::Start(payload_offset))?;
    Ok(())
}

/// Validates a directory-marker entry (`ui/`) inside a `.nomp` archive.
fn validate_archive_directory_entry(
    raw_name: &str,
    compressed_size: u32,
    uncompressed_size: u32,
) -> Result<(), PluginError> {
    let trimmed = raw_name.trim_end_matches('/');
    if trimmed.is_empty() {
        return Err(PluginError::InvalidRelativePath);
    }
    let _ = normalize_plugin_relative_path(trimmed)?;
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
    central_dir_offset: u64,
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
    if u64::from(header.local_header_offset) >= central_dir_offset {
        return Err(PluginError::InvalidArchive {
            reason: "entry header offset overlaps central directory".into(),
        });
    }

    let host_system = header.version_made_by >> 8;
    if host_system == UNIX_HOST_SYSTEM
        && ((header.external_attr >> 16) & POSIX_FILE_TYPE_MASK) == POSIX_SYMLINK_MODE
    {
        return Err(PluginError::InvalidArchive {
            reason: "symbolic links are forbidden inside .nomp archives".into(),
        });
    }
    Ok(())
}

/// Verifies exact uncompressed byte length and IEEE CRC-32 checksum against Central Directory metadata.
fn verify_entry_integrity(bytes: &[u8], entry: &ArchiveEntryMeta) -> Result<(), PluginError> {
    let actual_len = u32::try_from(bytes.len()).unwrap_or(u32::MAX);
    if actual_len != entry.uncompressed_size {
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nomp_extension_matcher_handles_case_and_empty_stem() {
        assert!(has_nomp_extension("pdf.nomp"));
        assert!(has_nomp_extension("pdf-0.1.0.NOMP"));
        assert!(!has_nomp_extension(".nomp"));
        assert!(!has_nomp_extension("pdf.zip"));
        assert!(!has_nomp_extension("pdf.nom"));
        assert!(!has_nomp_extension(""));
    }

    #[test]
    fn package_format_strings_are_stable() {
        assert_eq!(PluginPackageFormat::Archive.as_str(), "archive");
        assert_eq!(PluginPackageFormat::Directory.as_str(), "directory");
        assert_eq!(PluginPackageFormat::Inline.as_str(), "inline");
        assert_eq!(
            PLUGIN_PACKAGE_MIME_TYPE,
            "application/vnd.stratomicon.plugin+zip"
        );
    }
}
