// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Read-only `.nomp` ZIP archive reader enforcing runtime path exclusions, size caps,
//! canonical SHA-256 package hashing, and CRC-32 integrity verification.

use std::collections::BTreeMap;
use std::fs::{self, File};
use std::path::{Path, PathBuf};

use stratomicon_library::{
    split_file_name_stem_extension, CanonicalDigestHasher, PLUGIN_PACKAGE_HASH_DOMAIN,
};

use crate::error::PluginError;
use crate::manifest::paths;
use crate::manifest::types::PLUGIN_MANIFEST_FILE_NAME;
use crate::package::safe_fs::{
    self, AssetIntegrityCheck, FileIdentity, PackageHashSummary, RegularFileOpenPolicy,
    VerifiedPackageFile,
};
use crate::package::zip_codec::{self, ArchiveEntryMetadata, LocalEntrySpan};

pub use crate::package::zip_codec::{
    MAX_ARCHIVE_ENTRIES, MAX_ARCHIVE_FILE_BYTES, MAX_ARCHIVE_UNCOMPRESSED_BYTES,
};

/// Canonical file extension for packaged Stratomicon runtime plugin ZIP archives.
pub const PLUGIN_PACKAGE_EXTENSION: &str = ".nomp";

/// Canonical MIME type for packaged Stratomicon runtime plugin `.nomp` archives.
pub const PLUGIN_PACKAGE_MIME_TYPE: &str = "application/vnd.stratomicon.plugin+zip";

/// Validated, bounded reader for a packaged `.nomp` runtime plugin ZIP archive.
#[derive(Clone, Debug)]
pub struct NompArchive {
    archive_path: PathBuf,
    central_directory_offset: u64,
    entries: BTreeMap<String, ArchiveEntryMetadata>,
    file_identity: FileIdentity,
}

impl NompArchive {
    /// Returns the canonicalized filesystem path of this `.nomp` archive file.
    #[must_use]
    pub(crate) fn canonical_path(&self) -> &Path {
        &self.archive_path
    }

    /// Computes the canonical SHA-256 hex digest over all runtime files inside this `.nomp` archive
    /// using a single open file descriptor and a single reusable scratch buffer.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] when reading, verifying, or bounding any archive entry fails.
    pub fn compute_sha256_hex(&self) -> Result<String, PluginError> {
        self.compute_sha256_summary()
            .map(|summary| summary.package_sha256)
    }

    /// Computes the canonical package SHA-256 hex digest and captures per-file SHA-256 digests and
    /// byte lengths for every non-excluded runtime entry from the exact same bytes.
    pub(crate) fn compute_sha256_summary(&self) -> Result<PackageHashSummary, PluginError> {
        let (mut file, file_length) = self.open_verified_archive_file()?;
        let mut state = ArchiveHashState {
            hasher: CanonicalDigestHasher::new(PLUGIN_PACKAGE_HASH_DOMAIN),
            scratch: Vec::new(),
            total_compressed_bytes: 0,
            total_streamed_bytes: 0,
            visited_spans: BTreeMap::new(),
        };
        let mut file_digests = BTreeMap::new();

        for (relative_path, entry) in &self.entries {
            if paths::is_excluded_runtime_relative_path(relative_path) {
                continue;
            }
            self.hash_archive_entry(&mut file, file_length, relative_path, entry, &mut state)?;
            file_digests.insert(
                relative_path.clone(),
                VerifiedPackageFile::from_bytes(&state.scratch),
            );
        }
        Ok(PackageHashSummary {
            file_digests,
            package_sha256: state.hasher.finalize_hex(),
        })
    }

    /// Returns `(crc32, uncompressed_size)` for a validated non-excluded runtime entry without touching disk.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] when `raw_relative_path` is invalid, excluded, missing, exceeds
    /// `max_bytes`, or violates `integrity`.
    pub(crate) fn entry_validator_parts(
        &self,
        raw_relative_path: &str,
        max_bytes: usize,
        integrity: AssetIntegrityCheck,
    ) -> Result<(u32, u32), PluginError> {
        let validated = paths::validate_runtime_asset_path_str(raw_relative_path)?;
        let entry = self
            .entries
            .get(validated)
            .ok_or(PluginError::AssetNotFound)?;
        safe_fs::verify_pinned_size_for_read(
            u64::from(entry.uncompressed_size),
            max_bytes,
            integrity,
        )?;
        Ok((entry.crc32, entry.uncompressed_size))
    }

    /// Returns true when the normalized `relative_path` exists as a non-excluded runtime file inside this archive.
    #[must_use]
    pub fn has_entry(&self, relative_path: &str) -> bool {
        let Ok(validated) = paths::validate_runtime_asset_path_str(relative_path) else {
            return false;
        };
        self.entries.contains_key(validated)
    }

    /// Opens and validates a `.nomp` ZIP archive Central Directory enforcing strict path and size caps.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] when the archive is a symlink, exceeds [`MAX_ARCHIVE_FILE_BYTES`] or
    /// [`MAX_ARCHIVE_UNCOMPRESSED_BYTES`], contains unsafe or duplicate entries, uses unsupported
    /// features, or omits root `plugin.nom`.
    pub fn open(path: &Path) -> Result<Self, PluginError> {
        let link_metadata = fs::symlink_metadata(path)?;
        if safe_fs::is_symlink_or_reparse_point(&link_metadata) || !link_metadata.is_file() {
            return Err(PluginError::InvalidArchive {
                reason: "archive path must be a regular non-symlink file".into(),
            });
        }

        let file_length = usize::try_from(link_metadata.len()).unwrap_or(usize::MAX);
        if file_length > MAX_ARCHIVE_FILE_BYTES {
            return Err(PluginError::ArchiveTooLarge {
                length: file_length,
                max_length: MAX_ARCHIVE_FILE_BYTES,
            });
        }

        let expected_identity = FileIdentity::from_metadata(&link_metadata);
        let canonical_path = fs::canonicalize(path)?;
        let (mut file, open_metadata, file_identity) = safe_fs::open_verified_regular_file(
            &canonical_path,
            Some(expected_identity),
            RegularFileOpenPolicy::Archive,
        )?;
        let actual_length = open_metadata.len();
        let actual_length_usize = usize::try_from(actual_length).unwrap_or(usize::MAX);
        if actual_length_usize > MAX_ARCHIVE_FILE_BYTES {
            return Err(PluginError::ArchiveTooLarge {
                length: actual_length_usize,
                max_length: MAX_ARCHIVE_FILE_BYTES,
            });
        }

        let end_of_central_directory =
            zip_codec::locate_end_of_central_directory(&mut file, actual_length)?;
        let entries = zip_codec::read_central_directory_entries(
            &mut file,
            &end_of_central_directory,
            actual_length,
        )?;

        if !entries.contains_key(PLUGIN_MANIFEST_FILE_NAME) {
            return Err(PluginError::InvalidArchive {
                reason: "archive must contain plugin.nom at package root".into(),
            });
        }

        Ok(Self {
            archive_path: canonical_path,
            central_directory_offset: end_of_central_directory.central_directory_offset,
            entries,
            file_identity,
        })
    }

    /// Reads and verifies one non-excluded runtime entry from this `.nomp` archive enforcing `max_bytes`.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] when the path is invalid, excluded, or missing, decompressed size
    /// exceeds `max_bytes`, local headers are malformed, or CRC-32 verification fails.
    pub fn read_entry(
        &self,
        raw_relative_path: &str,
        max_bytes: usize,
    ) -> Result<Vec<u8>, PluginError> {
        let validated = paths::validate_runtime_asset_path_str(raw_relative_path)?;
        let entry = self
            .entries
            .get(validated)
            .ok_or(PluginError::AssetNotFound)?;

        let declared_size = usize::try_from(entry.uncompressed_size).unwrap_or(usize::MAX);
        if declared_size > max_bytes {
            return Err(PluginError::AssetTooLarge {
                length: declared_size,
                max_length: max_bytes,
            });
        }

        let (mut file, file_length) = self.open_verified_archive_file()?;
        let _ = zip_codec::seek_to_entry_payload(
            &mut file,
            validated,
            entry,
            self.central_directory_offset,
            file_length,
        )?;
        let mut bytes = Vec::new();
        zip_codec::read_decompressed_entry_bytes_into(&mut file, entry, max_bytes, &mut bytes)?;
        zip_codec::verify_entry_integrity(&bytes, entry)?;
        Ok(bytes)
    }

    /// Streams, verifies, and hashes one archive entry into `state` while enforcing cumulative caps.
    fn hash_archive_entry(
        &self,
        file: &mut File,
        file_length: u64,
        relative_path: &str,
        entry: &ArchiveEntryMetadata,
        state: &mut ArchiveHashState,
    ) -> Result<(), PluginError> {
        let declared_size = usize::try_from(entry.uncompressed_size).unwrap_or(usize::MAX);
        if declared_size > MAX_ARCHIVE_FILE_BYTES {
            return Err(PluginError::AssetTooLarge {
                length: declared_size,
                max_length: MAX_ARCHIVE_FILE_BYTES,
            });
        }
        if state.total_streamed_bytes.saturating_add(declared_size) > MAX_ARCHIVE_UNCOMPRESSED_BYTES
        {
            return Err(PluginError::InvalidArchive {
                reason: "archive exceeds maximum total uncompressed size".into(),
            });
        }
        let remaining_budget = MAX_ARCHIVE_UNCOMPRESSED_BYTES - state.total_streamed_bytes;
        let entry_max = MAX_ARCHIVE_FILE_BYTES.min(remaining_budget);
        let span = zip_codec::seek_to_entry_payload(
            file,
            relative_path,
            entry,
            self.central_directory_offset,
            file_length,
        )?;
        state.record_entry_span(span, entry.compressed_size, self.central_directory_offset)?;
        zip_codec::read_decompressed_entry_bytes_into(file, entry, entry_max, &mut state.scratch)?;
        zip_codec::verify_entry_integrity(&state.scratch, entry)?;
        state.total_streamed_bytes = state
            .total_streamed_bytes
            .saturating_add(state.scratch.len());
        if state.total_streamed_bytes > MAX_ARCHIVE_UNCOMPRESSED_BYTES {
            return Err(PluginError::InvalidArchive {
                reason: "archive exceeds maximum total uncompressed size".into(),
            });
        }
        state.hasher.add_entry(relative_path, &state.scratch);
        Ok(())
    }

    /// Opens `&self.archive_path` and verifies symlink absence, pinned identity, regular-file status, and size cap.
    fn open_verified_archive_file(&self) -> Result<(File, u64), PluginError> {
        let (file, open_metadata, _) = safe_fs::open_verified_regular_file(
            &self.archive_path,
            Some(self.file_identity),
            RegularFileOpenPolicy::Archive,
        )?;
        let file_length = open_metadata.len();
        let file_length_usize = usize::try_from(file_length).unwrap_or(usize::MAX);
        if file_length_usize > MAX_ARCHIVE_FILE_BYTES {
            return Err(PluginError::ArchiveTooLarge {
                length: file_length_usize,
                max_length: MAX_ARCHIVE_FILE_BYTES,
            });
        }
        Ok((file, file_length))
    }
}

/// Reusable streaming state for single-pass canonical `.nomp` archive hashing.
struct ArchiveHashState {
    hasher: CanonicalDigestHasher,
    scratch: Vec<u8>,
    total_compressed_bytes: u64,
    total_streamed_bytes: usize,
    visited_spans: BTreeMap<u64, u64>,
}

impl ArchiveHashState {
    /// Verifies that `span` does not overlap any previously hashed entry and that cumulative
    /// compressed bytes remain within `central_directory_offset`.
    fn record_entry_span(
        &mut self,
        span: LocalEntrySpan,
        compressed_size: u32,
        central_directory_offset: u64,
    ) -> Result<(), PluginError> {
        if span.start >= span.end || span.end > central_directory_offset {
            return Err(PluginError::InvalidArchive {
                reason: "entry span extends outside archive payload area".into(),
            });
        }
        if let Some((_, &previous_end)) = self.visited_spans.range(..=span.start).next_back() {
            if previous_end > span.start {
                return Err(PluginError::InvalidArchive {
                    reason: "archive contains overlapping local entry byte ranges".into(),
                });
            }
        }
        if let Some((&next_start, _)) = self.visited_spans.range(span.start..).next() {
            if span.end > next_start {
                return Err(PluginError::InvalidArchive {
                    reason: "archive contains overlapping local entry byte ranges".into(),
                });
            }
        }
        self.total_compressed_bytes = self
            .total_compressed_bytes
            .saturating_add(u64::from(compressed_size));
        if self.total_compressed_bytes > central_directory_offset {
            return Err(PluginError::InvalidArchive {
                reason: "archive cumulative compressed payload exceeds central directory offset"
                    .into(),
            });
        }
        self.visited_spans.insert(span.start, span.end);
        Ok(())
    }
}

/// Returns true when `file_name` ends with `.nomp` (ASCII case-insensitive) and has a non-empty stem.
#[must_use]
pub fn has_nomp_extension(file_name: &str) -> bool {
    let base_name = file_name.rsplit(['/', '\\']).next().unwrap_or(file_name);
    let (_, extension) = split_file_name_stem_extension(base_name);
    extension.eq_ignore_ascii_case(PLUGIN_PACKAGE_EXTENSION)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nomp_extension_matcher_handles_case_empty_stem_and_multibyte_utf8() {
        assert!(has_nomp_extension("pdf.nomp"));
        assert!(has_nomp_extension("pdf-0.1.0.NOMP"));
        assert!(has_nomp_extension("café.nomp"));
        assert!(has_nomp_extension("Prüfung.NOMP"));
        assert!(!has_nomp_extension(".nomp"));
        assert!(!has_nomp_extension("pdf.zip"));
        assert!(!has_nomp_extension("pdf.nom"));
        assert!(!has_nomp_extension("café.md"));
        assert!(!has_nomp_extension("Prüfung.md"));
        assert!(!has_nomp_extension("café.txt"));
        assert!(!has_nomp_extension("日本語.md"));
        assert!(!has_nomp_extension("café.nom"));
        assert!(!has_nomp_extension(""));
    }

    #[test]
    fn entry_validator_parts_rejects_excluded_runtime_paths_even_when_present_in_map() {
        let mut entries = BTreeMap::new();
        let meta = ArchiveEntryMetadata {
            compressed_size: 4,
            compression_method: 0,
            crc32: 0x1234_5678,
            flags: 0,
            local_header_offset: 0,
            uncompressed_size: 4,
        };
        entries.insert("ui/view.js".to_owned(), meta);
        entries.insert("wasm/src/lib.rs".to_owned(), meta);
        entries.insert("nested/inner.nomp".to_owned(), meta);
        entries.insert("node_modules/pkg/index.js".to_owned(), meta);
        entries.insert("target/out.bin".to_owned(), meta);
        entries.insert("tests/case.nom".to_owned(), meta);

        let archive = NompArchive {
            archive_path: PathBuf::from("synthetic.nomp"),
            central_directory_offset: 0,
            entries,
            file_identity: FileIdentity::default(),
        };
        assert_eq!(
            archive
                .entry_validator_parts("ui/view.js", 1024, AssetIntegrityCheck::Unpinned)
                .expect("normal runtime asset must validate"),
            (0x1234_5678, 4)
        );
        for excluded in [
            "wasm/src/lib.rs",
            "nested/inner.nomp",
            "node_modules/pkg/index.js",
            "target/out.bin",
            "tests/case.nom",
        ] {
            assert!(
                matches!(
                    archive.entry_validator_parts(excluded, 1024, AssetIntegrityCheck::Unpinned),
                    Err(PluginError::InvalidRelativePath)
                ),
                "entry_validator_parts must reject `{excluded}`"
            );
            assert!(!archive.has_entry(excluded));
        }
    }
}
