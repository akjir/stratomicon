// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Unpacked plugin directory hashing, bounded file reads, and unified [`PluginPackageSource`] backend.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, DirEntry, File, Metadata};
use std::io::{Error as IoError, ErrorKind, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::UNIX_EPOCH;

use serde::{Deserialize, Serialize};
use stratomicon_library::{
    encode_hex_lower, if_none_match_matches, if_range_matches_strong, parse_single_byte_range,
    ByteRangeResult, CanonicalDigestHasher, Sha256, MAX_HTTP_RANGE_CHUNK_BYTES,
    PLUGIN_PACKAGE_HASH_DOMAIN,
};

use crate::error::PluginError;
use crate::manifest::paths;
use crate::package::archive::{
    self, NompArchive, MAX_ARCHIVE_ENTRIES, MAX_ARCHIVE_FILE_BYTES, MAX_ARCHIVE_UNCOMPRESSED_BYTES,
};
use crate::package::safe_fs::{
    self, verify_canonical_runtime_relative_path, verify_opened_fd_contained, AssetIntegrityCheck,
    CanonicalizeRegularFileOutcome, FileIdentity, OpenRegularFileOutcome, PackageHashSummary,
    RegularFileOpenPolicy, VerifiedPackageFile,
};
use crate::package::zip_writer::{self, ManifestRuntimeAllowlist, PackOptions};

/// Maximum initial buffer reservation when reading an unpacked regular file (64 KiB).
const INITIAL_FILE_RESERVE_BYTES: usize = 64 * 1024;

/// Maximum total directory entries scanned (including skipped hidden/symlink entries) while
/// traversing an unpacked plugin directory to bound filesystem traversal work.
const MAX_SCANNED_DIRECTORY_ENTRIES: usize = MAX_ARCHIVE_ENTRIES * 8;

/// Outcome of a single-fd or single-archive conditional plugin asset read (`GET` or `HEAD`).
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum ConditionalPluginAssetRead {
    /// Complete asset payload (`200 OK`) consistent with `etag`.
    Full {
        /// Exact asset bytes read from the verified file descriptor or archive entry.
        body: Vec<u8>,
        /// Quoted HTTP `ETag` validator derived from the same asset version.
        etag: String,
    },
    /// Zero-body metadata outcome for full `HEAD` requests (`200 OK`).
    Head {
        /// Quoted HTTP `ETag` validator.
        etag: String,
        /// Exact total asset size in bytes.
        total_size: u64,
    },
    /// Client validator matched without reading or decompressing the body (`304 Not Modified`).
    NotModified {
        /// Matching quoted HTTP `ETag` validator.
        etag: String,
    },
    /// Satisfied single byte range (`206 Partial Content`) consistent with `etag` and `total_size`.
    Partial {
        /// Slice bytes (`end - start + 1` bytes).
        body: Vec<u8>,
        /// Inclusive zero-based byte end offset.
        end: u64,
        /// Quoted HTTP `ETag` validator derived from the same asset version.
        etag: String,
        /// Inclusive zero-based byte start offset.
        start: u64,
        /// Exact total asset size in bytes derived from the same asset version.
        total_size: u64,
    },
    /// Zero-body metadata outcome for ranged `HEAD` requests (`206 Partial Content`).
    PartialHead {
        /// Inclusive zero-based byte end offset.
        end: u64,
        /// Quoted HTTP `ETag` validator.
        etag: String,
        /// Inclusive zero-based byte start offset.
        start: u64,
        /// Exact total asset size in bytes.
        total_size: u64,
    },
    /// Requested byte range fell outside asset bounds (`416 Range Not Satisfiable`).
    RangeNotSatisfiable {
        /// Exact total asset size in bytes for `Content-Range: bytes */<total_size>`.
        total_size: u64,
    },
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

/// Parameters governing a conditional plugin asset read (`GET` or `HEAD`).
pub(crate) struct ConditionalAssetRequest<'a> {
    pub(crate) head_only: bool,
    pub(crate) if_none_match: Option<&'a str>,
    pub(crate) if_range: Option<&'a str>,
    pub(crate) integrity: AssetIntegrityCheck,
    pub(crate) max_bytes: usize,
    pub(crate) package_sha256: Option<&'a str>,
    pub(crate) range_header: Option<&'a str>,
    pub(crate) raw_relative_path: &'a str,
}

/// Unified read-only package backend powering both unpacked directories and `.nomp` archives.
#[derive(Clone, Debug)]
pub(crate) enum PluginPackageSource {
    /// Shared read-only `.nomp` ZIP archive backend cloned in `O(1)` via [`Arc`].
    Archive(Arc<NompArchive>),
    /// Canonicalized read-only unpacked dev-plugin directory filtered strictly to canonical runtime paths.
    DevDirectory {
        allowlist: Arc<ManifestRuntimeAllowlist>,
        canonical_root: PathBuf,
    },
    /// Canonicalized read-only unpacked directory backend.
    Directory(PathBuf),
    /// In-memory synthetic plugin with no backing files.
    Inline,
}

impl PluginPackageSource {
    /// Computes a lightweight quoted HTTP `ETag` validator for `raw_relative_path` without
    /// reading or decompressing the asset body (`0` disk I/O for `.nomp`, one `stat` for folders).
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] when the path is invalid, escapes containment, is missing, exceeds
    /// `max_bytes`, or violates `integrity`.
    pub(crate) fn compute_asset_etag(
        &self,
        raw_relative_path: &str,
        package_sha256: Option<&str>,
        max_bytes: usize,
        integrity: AssetIntegrityCheck,
    ) -> Result<String, PluginError> {
        self.compute_asset_etag_and_size(raw_relative_path, package_sha256, max_bytes, integrity)
            .map(|(etag, _)| etag)
    }

    /// Computes both a quoted HTTP `ETag` validator and exact byte size for `raw_relative_path`.
    ///
    /// Uses `0` disk I/O for `.nomp` archives and one `stat` for unpinned directories; for pinned
    /// directory packages, verifies the opened file bytes against the load-time SHA-256 digest so
    /// same-size disk tampering fails closed.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] when the path is invalid, escapes containment, is missing, exceeds
    /// `max_bytes`, or violates `integrity`.
    pub(crate) fn compute_asset_etag_and_size(
        &self,
        raw_relative_path: &str,
        package_sha256: Option<&str>,
        max_bytes: usize,
        integrity: AssetIntegrityCheck,
    ) -> Result<(String, u64), PluginError> {
        match self {
            Self::Archive(archive) => {
                let (crc32, uncompressed_size) =
                    archive.entry_validator_parts(raw_relative_path, max_bytes, integrity)?;
                let mut hasher = Sha256::new();
                hasher.update(b"stratomicon-plugin-asset-etag-v1\0");
                if let Some(digest) = package_sha256 {
                    hasher.update(digest.as_bytes());
                }
                hasher.update(b"\0");
                hasher.update(b"archive\0");
                hasher.update(raw_relative_path.as_bytes());
                hasher.update(b"\0");
                hasher.update(&crc32.to_le_bytes());
                hasher.update(&uncompressed_size.to_le_bytes());
                let digest = hasher.finalize();
                let prefix = digest.get(..16).unwrap_or(&digest);
                Ok((
                    format!("\"{}\"", encode_hex_lower(prefix)),
                    u64::from(uncompressed_size),
                ))
            }
            Self::DevDirectory {
                allowlist,
                canonical_root,
            } => {
                verify_dev_directory_asset_allowed(allowlist, raw_relative_path)?;
                compute_directory_asset_etag_and_size(
                    canonical_root,
                    raw_relative_path,
                    package_sha256,
                    max_bytes,
                    integrity,
                )
            }
            Self::Directory(canonical_root) => compute_directory_asset_etag_and_size(
                canonical_root,
                raw_relative_path,
                package_sha256,
                max_bytes,
                integrity,
            ),
            Self::Inline => Err(PluginError::AssetNotFound),
        }
    }

    /// Computes the canonical SHA-256 hex digest and single-pass per-file digest map for directory
    /// and `.nomp` archive packages.
    ///
    /// Returns `Ok(None)` for synthetic in-memory inline registrations.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] when reading package entries fails, the canonical root escapes
    /// containment, or entries exceed size bounds.
    pub(crate) fn compute_sha256_summary(&self) -> Result<Option<PackageHashSummary>, PluginError> {
        match self {
            Self::Archive(archive) => archive.compute_sha256_summary().map(Some),
            Self::DevDirectory { canonical_root, .. } => {
                verify_canonical_directory_root_unchanged(canonical_root)?;
                let summary = zip_writer::compute_package_sha256_summary_with_options(
                    canonical_root,
                    PackOptions {
                        canonical_runtime_only: true,
                    },
                )?;
                verify_canonical_directory_root_unchanged(canonical_root)?;
                Ok(Some(summary))
            }
            Self::Directory(canonical_root) => {
                verify_canonical_directory_root_unchanged(canonical_root)?;
                let summary =
                    compute_directory_package_sha256_summary_for_canonical_root(canonical_root)?;
                verify_canonical_directory_root_unchanged(canonical_root)?;
                Ok(Some(summary))
            }
            Self::Inline => Ok(None),
        }
    }

    /// Returns the [`PluginPackageFormat`] represented by this backend.
    #[must_use]
    pub(crate) const fn format(&self) -> PluginPackageFormat {
        match self {
            Self::Archive(_) => PluginPackageFormat::Archive,
            Self::DevDirectory { .. } | Self::Directory(_) => PluginPackageFormat::Directory,
            Self::Inline => PluginPackageFormat::Inline,
        }
    }

    /// Returns true when `relative_path` resolves to a contained regular file in this package.
    #[must_use]
    pub(crate) fn has_file(&self, relative_path: &str) -> bool {
        match self {
            Self::Archive(archive) => archive.has_entry(relative_path),
            Self::DevDirectory {
                allowlist,
                canonical_root,
            } => {
                verify_dev_directory_asset_allowed(allowlist, relative_path).is_ok()
                    && resolve_contained_directory_file(canonical_root, relative_path).is_ok()
            }
            Self::Directory(canonical_root) => {
                resolve_contained_directory_file(canonical_root, relative_path).is_ok()
            }
            Self::Inline => false,
        }
    }

    /// Evaluates `If-None-Match`, `Range`, and `GET`/`HEAD` against a single opened file descriptor
    /// (for directory packages) or verified archive entry (for `.nomp` packages), enforcing
    /// `integrity` so `ETag`, `total_size`, and returned bytes always describe the verified version.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] when the path is invalid, escapes containment, is missing, exceeds
    /// `max_bytes`, or fails `integrity` verification.
    pub(crate) fn read_asset_conditional(
        &self,
        request: &ConditionalAssetRequest<'_>,
    ) -> Result<ConditionalPluginAssetRead, PluginError> {
        if request.head_only {
            let (etag, total_size) = self.compute_asset_etag_and_size(
                request.raw_relative_path,
                request.package_sha256,
                request.max_bytes,
                request.integrity,
            )?;
            return Ok(evaluate_head_asset_conditional(
                etag,
                total_size,
                request.if_none_match,
                request.if_range,
                request.range_header,
            ));
        }
        match self {
            Self::Archive(archive) => {
                let (etag, total_size) = self.compute_asset_etag_and_size(
                    request.raw_relative_path,
                    request.package_sha256,
                    request.max_bytes,
                    request.integrity,
                )?;
                read_archive_asset_conditional(archive, request, etag, total_size)
            }
            Self::DevDirectory {
                allowlist,
                canonical_root,
            } => {
                verify_dev_directory_asset_allowed(allowlist, request.raw_relative_path)?;
                read_directory_asset_conditional(canonical_root, request)
            }
            Self::Directory(canonical_root) => {
                read_directory_asset_conditional(canonical_root, request)
            }
            Self::Inline => Err(PluginError::AssetNotFound),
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
            Self::DevDirectory {
                allowlist,
                canonical_root,
            } => {
                verify_dev_directory_asset_allowed(allowlist, raw_relative_path)?;
                let (file, open_metadata) =
                    open_contained_directory_file(canonical_root, raw_relative_path)?;
                read_opened_directory_file_bounded(file, &open_metadata, max_bytes)
            }
            Self::Directory(canonical_root) => {
                let (file, open_metadata) =
                    open_contained_directory_file(canonical_root, raw_relative_path)?;
                read_opened_directory_file_bounded(file, &open_metadata, max_bytes)
            }
            Self::Inline => Err(PluginError::AssetNotFound),
        }
    }

    /// Reads at most `length` bytes starting at byte offset `start` from a contained file,
    /// seeking directly for unpinned directories and verifying the full file digest in constant
    /// time before slicing whenever `integrity` is pinned.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] when the path is invalid, escapes containment, is missing, exceeds
    /// `max_bytes`, or fails `integrity` verification.
    pub(crate) fn read_file_range(
        &self,
        raw_relative_path: &str,
        start: u64,
        length: usize,
        max_bytes: usize,
        integrity: AssetIntegrityCheck,
    ) -> Result<Vec<u8>, PluginError> {
        if matches!(integrity, AssetIntegrityCheck::Pinned { .. }) {
            let bytes = self.read_file_verified(raw_relative_path, max_bytes, integrity)?;
            return Ok(slice_verified_range(bytes, start, length));
        }
        match self {
            Self::Archive(archive) => {
                let bytes = archive.read_entry(raw_relative_path, max_bytes)?;
                Ok(slice_verified_range(bytes, start, length))
            }
            Self::DevDirectory {
                allowlist,
                canonical_root,
            } => {
                verify_dev_directory_asset_allowed(allowlist, raw_relative_path)?;
                read_unpinned_directory_file_range(
                    canonical_root,
                    raw_relative_path,
                    start,
                    length,
                    max_bytes,
                )
            }
            Self::Directory(canonical_root) => read_unpinned_directory_file_range(
                canonical_root,
                raw_relative_path,
                start,
                length,
                max_bytes,
            ),
            Self::Inline => Err(PluginError::AssetNotFound),
        }
    }

    /// Reads a contained regular file while enforcing `max_bytes` and `integrity` in constant time.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] when the path is invalid, escapes containment, is missing, exceeds
    /// bounds, or fails `integrity` verification.
    pub(crate) fn read_file_verified(
        &self,
        raw_relative_path: &str,
        max_bytes: usize,
        integrity: AssetIntegrityCheck,
    ) -> Result<Vec<u8>, PluginError> {
        let bytes = self
            .read_file(raw_relative_path, max_bytes)
            .map_err(|error| safe_fs::map_pinned_size_error(error, max_bytes, integrity))?;
        safe_fs::verify_pinned_bytes(&bytes, integrity)?;
        Ok(bytes)
    }
}

/// Case-folding path collision tracker mirroring `.nomp` archive Central Directory rules.
struct DirectoryPathTracker {
    lowercase_dirs: HashMap<String, String>,
    lowercase_files: HashSet<String>,
}

impl DirectoryPathTracker {
    /// Creates an empty case-folding collision tracker.
    fn new() -> Self {
        Self {
            lowercase_dirs: HashMap::new(),
            lowercase_files: HashSet::new(),
        }
    }

    /// Records a directory path and rejects file-vs-directory or case-conflicting spellings.
    fn record_directory(&mut self, relative_path: &str) -> Result<(), PluginError> {
        let folded = relative_path.to_ascii_lowercase();
        if self.lowercase_files.contains(&folded) {
            return Err(PluginError::InvalidArchive {
                reason: "plugin directory contains conflicting file and directory paths".into(),
            });
        }
        self.record_directory_spelling(relative_path, &folded)
    }

    /// Records a regular file path and all ancestor directories, rejecting case-colliding entries.
    fn record_file(&mut self, relative_path: &str) -> Result<(), PluginError> {
        let folded = relative_path.to_ascii_lowercase();
        if self.lowercase_dirs.contains_key(&folded) || !self.lowercase_files.insert(folded.clone())
        {
            return Err(PluginError::InvalidArchive {
                reason: "plugin directory contains duplicate or case-colliding entry paths".into(),
            });
        }
        for (index, byte) in folded.bytes().enumerate() {
            if byte != b'/' {
                continue;
            }
            let Some(folded_ancestor) = folded.get(..index) else {
                return Err(PluginError::InvalidRelativePath);
            };
            let Some(original_ancestor) = relative_path.get(..index) else {
                return Err(PluginError::InvalidRelativePath);
            };
            if self.lowercase_files.contains(folded_ancestor) {
                return Err(PluginError::InvalidArchive {
                    reason: "plugin directory contains conflicting file and directory paths".into(),
                });
            }
            self.record_directory_spelling(original_ancestor, folded_ancestor)?;
        }
        Ok(())
    }

    /// Records canonical original casing for `folded_dir` or rejects case-conflicting spellings.
    fn record_directory_spelling(
        &mut self,
        original_dir: &str,
        folded_dir: &str,
    ) -> Result<(), PluginError> {
        if let Some(existing) = self.lowercase_dirs.get(folded_dir) {
            if existing != original_dir {
                return Err(PluginError::InvalidArchive {
                    reason: "plugin directory contains case-conflicting directory paths".into(),
                });
            }
            return Ok(());
        }
        self.lowercase_dirs
            .insert(folded_dir.to_owned(), original_dir.to_owned());
        Ok(())
    }
}

/// Bounded traversal state used while scanning an unpacked plugin directory tree.
struct DirectoryScanState {
    collected: Vec<(String, PathBuf, FileIdentity)>,
    path_tracker: DirectoryPathTracker,
    pending: Vec<(String, PathBuf)>,
    scanned_entries: usize,
    total_declared_bytes: u64,
    visited_directories: usize,
}

/// Verified regular file path and pinned filesystem identity returned by path containment walks.
struct ResolvedDirectoryFile {
    identity: FileIdentity,
    metadata: Metadata,
    path: PathBuf,
}

/// Computes the canonical SHA-256 hex digest of an unpacked runtime plugin directory.
///
/// Excludes symlinks, hidden dot-entries, `.nomp` archives, and top-level development entries
/// (`wasm`, `target`, `node_modules`, `tests`) while enforcing [`MAX_ARCHIVE_FILE_BYTES`] per file
/// and [`MAX_ARCHIVE_UNCOMPRESSED_BYTES`] cumulatively so unpacked directories and `.nomp` archives
/// built from them produce identical digests and bounds.
///
/// # Errors
///
/// Returns [`PluginError`] when `plugin_directory` is unreadable, contains invalid paths, or exceeds caps.
pub fn compute_directory_package_sha256(plugin_directory: &Path) -> Result<String, PluginError> {
    let canonical_root = safe_fs::canonicalize_verified_directory(plugin_directory)?;
    let summary = compute_directory_package_sha256_summary_for_canonical_root(&canonical_root)?;
    verify_canonical_directory_root_unchanged(&canonical_root)?;
    Ok(summary.package_sha256)
}

/// Slices a verified full asset payload into a bounded [`ConditionalPluginAssetRead::Partial`] response.
fn build_partial_asset_read_from_bytes(
    bytes: Vec<u8>,
    etag: String,
    start: u64,
    end: u64,
    total_size: u64,
) -> ConditionalPluginAssetRead {
    let expected_len = usize::try_from(end.saturating_sub(start).saturating_add(1))
        .unwrap_or(MAX_HTTP_RANGE_CHUNK_BYTES);
    let Ok(begin) = usize::try_from(start) else {
        return ConditionalPluginAssetRead::RangeNotSatisfiable { total_size };
    };
    if begin >= bytes.len() || expected_len == 0 {
        return ConditionalPluginAssetRead::RangeNotSatisfiable { total_size };
    }
    let slice_end = begin.saturating_add(expected_len).min(bytes.len());
    let body = if begin == 0 && slice_end == bytes.len() {
        bytes
    } else {
        bytes[begin..slice_end].to_vec()
    };
    let actual_end = start.saturating_add(u64::try_from(body.len()).unwrap_or(1).saturating_sub(1));
    ConditionalPluginAssetRead::Partial {
        body,
        end: actual_end,
        etag,
        start,
        total_size,
    }
}

/// Collects all runtime regular files under `canonical_root` sorted by normalized relative path.
fn collect_sorted_runtime_directory_files(
    canonical_root: &Path,
) -> Result<Vec<(String, PathBuf, FileIdentity)>, PluginError> {
    let mut state = DirectoryScanState {
        collected: Vec::new(),
        path_tracker: DirectoryPathTracker::new(),
        pending: vec![(String::new(), canonical_root.to_path_buf())],
        scanned_entries: 0,
        total_declared_bytes: 0,
        visited_directories: 0,
    };

    while let Some((prefix, current_directory)) = state.pending.pop() {
        scan_runtime_directory_level(canonical_root, &prefix, &current_directory, &mut state)?;
    }

    state
        .collected
        .sort_unstable_by(|left, right| left.0.cmp(&right.0));
    Ok(state.collected)
}

/// Computes both the quoted HTTP `ETag` validator and byte size for a directory asset under `canonical_root`.
fn compute_directory_asset_etag_and_size(
    canonical_root: &Path,
    raw_relative_path: &str,
    package_sha256: Option<&str>,
    max_bytes: usize,
    integrity: AssetIntegrityCheck,
) -> Result<(String, u64), PluginError> {
    if matches!(integrity, AssetIntegrityCheck::Pinned { .. }) {
        let (file, open_metadata) =
            open_contained_directory_file(canonical_root, raw_relative_path)?;
        let (etag, total_size) = format_directory_asset_etag_and_size(
            raw_relative_path,
            package_sha256,
            &open_metadata,
            max_bytes,
            integrity,
        )?;
        let bytes = read_opened_directory_file_bounded(file, &open_metadata, max_bytes)
            .map_err(|error| safe_fs::map_pinned_size_error(error, max_bytes, integrity))?;
        safe_fs::verify_pinned_bytes(&bytes, integrity)?;
        return Ok((etag, total_size));
    }
    let target = resolve_contained_directory_file(canonical_root, raw_relative_path)?;
    format_directory_asset_etag_and_size(
        raw_relative_path,
        package_sha256,
        &target.metadata,
        max_bytes,
        integrity,
    )
}

/// Computes the canonical SHA-256 hex digest and bounded per-file digest map of a canonicalized
/// unpacked plugin directory in a single pass.
fn compute_directory_package_sha256_summary_for_canonical_root(
    canonical_root: &Path,
) -> Result<PackageHashSummary, PluginError> {
    let relative_files = collect_sorted_runtime_directory_files(canonical_root)?;
    let mut hasher = CanonicalDigestHasher::new(PLUGIN_PACKAGE_HASH_DOMAIN);
    let mut scratch = Vec::new();
    let mut total_hashed_bytes: usize = 0;
    let mut file_digests = BTreeMap::new();

    for (relative_path, absolute_path, file_identity) in relative_files {
        let remaining_budget = MAX_ARCHIVE_UNCOMPRESSED_BYTES.saturating_sub(total_hashed_bytes);
        let entry_max = MAX_ARCHIVE_FILE_BYTES.min(remaining_budget);
        read_bounded_directory_file_into(
            canonical_root,
            &relative_path,
            &absolute_path,
            file_identity,
            entry_max,
            &mut scratch,
        )
        .map_err(map_directory_hash_size_error)?;
        total_hashed_bytes = total_hashed_bytes.saturating_add(scratch.len());
        if total_hashed_bytes > MAX_ARCHIVE_UNCOMPRESSED_BYTES {
            return Err(PluginError::InvalidArchive {
                reason: "plugin directory exceeds maximum total uncompressed size".into(),
            });
        }
        hasher.add_entry(&relative_path, &scratch);
        file_digests.insert(relative_path, VerifiedPackageFile::from_bytes(&scratch));
    }
    Ok(PackageHashSummary {
        file_digests,
        package_sha256: hasher.finalize_hex(),
    })
}

/// Evaluates `If-None-Match`, `If-Range`, and `Range` for a zero-body `HEAD` plugin asset request.
fn evaluate_head_asset_conditional(
    etag: String,
    total_size: u64,
    if_none_match: Option<&str>,
    if_range: Option<&str>,
    range_header: Option<&str>,
) -> ConditionalPluginAssetRead {
    if if_none_match_matches(if_none_match, &etag) {
        return ConditionalPluginAssetRead::NotModified { etag };
    }
    if let Some(raw_range) = resolve_effective_range_header(if_range, range_header, &etag) {
        let max_chunk = u64::try_from(MAX_HTTP_RANGE_CHUNK_BYTES).unwrap_or(2 * 1024 * 1024);
        match parse_single_byte_range(raw_range, total_size, max_chunk) {
            ByteRangeResult::Ignore => {}
            ByteRangeResult::Unsatisfiable => {
                return ConditionalPluginAssetRead::RangeNotSatisfiable { total_size };
            }
            ByteRangeResult::Satisfied { end, start } => {
                return ConditionalPluginAssetRead::PartialHead {
                    end,
                    etag,
                    start,
                    total_size,
                };
            }
        }
    }
    ConditionalPluginAssetRead::Head { etag, total_size }
}

/// Formats the quoted SHA-256 `ETag` validator and total byte size from already-read directory asset
/// [`Metadata`] while enforcing `max_bytes` and `integrity`.
///
/// Pinned directory assets derive their `ETag` deterministically from `expected_file.sha256` and
/// `expected_file.byte_len` rather than disk `mtime_ns`.
fn format_directory_asset_etag_and_size(
    raw_relative_path: &str,
    package_sha256: Option<&str>,
    metadata: &Metadata,
    max_bytes: usize,
    integrity: AssetIntegrityCheck,
) -> Result<(String, u64), PluginError> {
    let size_u64 = metadata.len();
    safe_fs::verify_pinned_size_for_read(size_u64, max_bytes, integrity)?;
    let mut hasher = Sha256::new();
    hasher.update(b"stratomicon-plugin-asset-etag-v1\0");
    if let Some(digest) = package_sha256 {
        hasher.update(digest.as_bytes());
    }
    hasher.update(b"\0");
    match integrity {
        AssetIntegrityCheck::Pinned {
            expected: Some(expected_file),
            ..
        } => {
            hasher.update(b"dir-pinned\0");
            hasher.update(raw_relative_path.as_bytes());
            hasher.update(b"\0");
            hasher.update(&expected_file.sha256);
            hasher.update(&expected_file.byte_len.to_le_bytes());
        }
        AssetIntegrityCheck::Pinned { expected: None, .. } | AssetIntegrityCheck::Unpinned => {
            let mtime_ns = metadata
                .modified()
                .ok()
                .and_then(|modified| modified.duration_since(UNIX_EPOCH).ok())
                .map_or(0_u128, |duration| duration.as_nanos());
            hasher.update(b"dir\0");
            hasher.update(raw_relative_path.as_bytes());
            hasher.update(b"\0");
            hasher.update(&mtime_ns.to_le_bytes());
            hasher.update(&size_u64.to_le_bytes());
        }
    }
    let digest = hasher.finalize();
    let prefix = digest.get(..16).unwrap_or(&digest);
    Ok((format!("\"{}\"", encode_hex_lower(prefix)), size_u64))
}

/// Maps cumulative budget overflow during directory hashing to [`PluginError::InvalidArchive`] while
/// preserving per-file [`PluginError::AssetTooLarge`] errors above [`MAX_ARCHIVE_FILE_BYTES`].
fn map_directory_hash_size_error(error: PluginError) -> PluginError {
    match error {
        PluginError::AssetTooLarge { length, .. } if length > MAX_ARCHIVE_FILE_BYTES => {
            PluginError::AssetTooLarge {
                length,
                max_length: MAX_ARCHIVE_FILE_BYTES,
            }
        }
        PluginError::AssetTooLarge { .. } => PluginError::InvalidArchive {
            reason: "plugin directory exceeds maximum total uncompressed size".into(),
        },
        other => other,
    }
}

/// Maps low-level directory lookup I/O errors so missing paths produce [`PluginError::AssetNotFound`].
fn map_directory_lookup_io_error(error: IoError) -> PluginError {
    if error.kind() == ErrorKind::NotFound {
        return PluginError::AssetNotFound;
    }
    PluginError::Io(error)
}

/// Opens a contained regular directory asset once with no-follow flags, `(dev, ino)` verification,
/// canonical path re-validation, Linux/Android `/proc/self/fd` containment, and post-open ancestor
/// plus target identity re-checks, retrying briefly only when a concurrent atomic rename swaps one
/// contained regular file for another.
fn open_contained_directory_file(
    canonical_root: &Path,
    raw_relative_path: &str,
) -> Result<(File, Metadata), PluginError> {
    let normalized = paths::validate_runtime_asset_path_str(raw_relative_path)?;

    for attempt in 0..safe_fs::MAX_CONCURRENT_RENAME_OPEN_ATTEMPTS {
        let Some(target) = resolve_contained_directory_file_once(canonical_root, normalized)?
        else {
            if attempt + 1 < safe_fs::MAX_CONCURRENT_RENAME_OPEN_ATTEMPTS {
                safe_fs::pause_between_concurrent_rename_retries(attempt);
            }
            continue;
        };

        match safe_fs::open_verified_regular_file_checked(
            &target.path,
            Some(target.identity),
            RegularFileOpenPolicy::DirectoryAsset,
        )? {
            OpenRegularFileOutcome::Opened(file, open_metadata, open_identity) => {
                verify_opened_fd_contained(&file, canonical_root, normalized)?;
                verify_directory_ancestors_still_contained(canonical_root, normalized)?;
                #[cfg(any(target_os = "linux", target_os = "android"))]
                let _ = open_identity;
                #[cfg(not(any(target_os = "linux", target_os = "android")))]
                if !verify_post_open_target_identity(
                    canonical_root,
                    &target.path,
                    normalized,
                    open_identity,
                )? {
                    if attempt + 1 < safe_fs::MAX_CONCURRENT_RENAME_OPEN_ATTEMPTS {
                        safe_fs::pause_between_concurrent_rename_retries(attempt);
                    }
                    continue;
                }
                return Ok((file, open_metadata));
            }
            OpenRegularFileOutcome::IdentityChanged => {
                if attempt + 1 < safe_fs::MAX_CONCURRENT_RENAME_OPEN_ATTEMPTS {
                    safe_fs::pause_between_concurrent_rename_retries(attempt);
                }
            }
        }
    }
    Err(PluginError::InvalidRelativePath)
}

/// Processes one directory entry during runtime tree traversal, skipping symlinks, hidden files,
/// `.nomp` archives, and excluded top-level development entries (both folders and regular files)
/// while verifying canonical containment under `canonical_root`.
fn process_runtime_directory_entry(
    canonical_root: &Path,
    prefix: &str,
    entry: &DirEntry,
    state: &mut DirectoryScanState,
) -> Result<(), PluginError> {
    state.scanned_entries = state.scanned_entries.saturating_add(1);
    if state.scanned_entries > MAX_SCANNED_DIRECTORY_ENTRIES {
        return Err(PluginError::InvalidArchive {
            reason: "plugin directory exceeds maximum scanned entry count".into(),
        });
    }

    let file_type = entry.file_type()?;
    if file_type.is_symlink() {
        return Ok(());
    }
    let file_name = entry.file_name();
    let Some(entry_name) = file_name.to_str() else {
        return Ok(());
    };
    if entry_name.starts_with('.') {
        return Ok(());
    }
    if prefix.is_empty() && paths::is_excluded_top_dir(entry_name) {
        return Ok(());
    }
    let relative = if prefix.is_empty() {
        entry_name.to_owned()
    } else {
        format!("{prefix}/{entry_name}")
    };
    if file_type.is_dir() {
        let _ = paths::validate_plugin_relative_path(&relative)?;
        let entry_path = entry.path();
        let entry_metadata = fs::symlink_metadata(&entry_path)?;
        if safe_fs::is_symlink_or_reparse_point(&entry_metadata) {
            return Ok(());
        }
        if !entry_metadata.is_dir() {
            return Err(PluginError::InvalidRelativePath);
        }
        state.path_tracker.record_directory(&relative)?;
        if state
            .collected
            .len()
            .saturating_add(state.visited_directories)
            >= MAX_ARCHIVE_ENTRIES
        {
            return Err(PluginError::InvalidArchive {
                reason: "plugin directory exceeds maximum runtime entry count".into(),
            });
        }
        state.visited_directories = state.visited_directories.saturating_add(1);
        state.pending.push((relative, entry_path));
        return Ok(());
    }
    if !file_type.is_file() || archive::has_nomp_extension(entry_name) {
        return Ok(());
    }
    if state
        .collected
        .len()
        .saturating_add(state.visited_directories)
        >= MAX_ARCHIVE_ENTRIES
    {
        return Err(PluginError::InvalidArchive {
            reason: "plugin directory exceeds maximum runtime file count".into(),
        });
    }
    let _ = paths::validate_runtime_asset_path_str(&relative)?;
    state.path_tracker.record_file(&relative)?;
    let entry_path = entry.path();
    let entry_metadata = fs::symlink_metadata(&entry_path)?;
    if safe_fs::is_symlink_or_reparse_point(&entry_metadata) || !entry_metadata.is_file() {
        return Err(PluginError::InvalidRelativePath);
    }
    let entry_identity = FileIdentity::from_metadata(&entry_metadata);
    let canonical_entry = fs::canonicalize(&entry_path)?;
    verify_canonical_runtime_relative_path(canonical_root, &canonical_entry, &relative, false)?;
    let canonical_metadata = fs::symlink_metadata(&canonical_entry)?;
    if safe_fs::is_symlink_or_reparse_point(&canonical_metadata)
        || !canonical_metadata.is_file()
        || FileIdentity::from_metadata(&canonical_metadata) != entry_identity
    {
        return Err(PluginError::InvalidRelativePath);
    }
    let max_file_bytes = u64::try_from(MAX_ARCHIVE_FILE_BYTES).unwrap_or(u64::MAX);
    let max_total_bytes = u64::try_from(MAX_ARCHIVE_UNCOMPRESSED_BYTES).unwrap_or(u64::MAX);
    let entry_size = canonical_metadata.len();
    state.total_declared_bytes = state.total_declared_bytes.saturating_add(entry_size);
    if entry_size > max_file_bytes || state.total_declared_bytes > max_total_bytes {
        return Err(PluginError::InvalidArchive {
            reason: "plugin directory exceeds maximum total uncompressed size".into(),
        });
    }
    state
        .collected
        .push((relative, canonical_entry, entry_identity));
    Ok(())
}

/// Evaluates `If-None-Match` and `Range` for a `.nomp` archive asset entry while enforcing `integrity`.
fn read_archive_asset_conditional(
    archive: &NompArchive,
    request: &ConditionalAssetRequest<'_>,
    etag: String,
    total_size: u64,
) -> Result<ConditionalPluginAssetRead, PluginError> {
    if if_none_match_matches(request.if_none_match, &etag) {
        return Ok(ConditionalPluginAssetRead::NotModified { etag });
    }
    if let Some(raw_range) =
        resolve_effective_range_header(request.if_range, request.range_header, &etag)
    {
        let max_chunk = u64::try_from(MAX_HTTP_RANGE_CHUNK_BYTES).unwrap_or(2 * 1024 * 1024);
        match parse_single_byte_range(raw_range, total_size, max_chunk) {
            ByteRangeResult::Ignore => {}
            ByteRangeResult::Unsatisfiable => {
                return Ok(ConditionalPluginAssetRead::RangeNotSatisfiable { total_size });
            }
            ByteRangeResult::Satisfied { end, start } => {
                let bytes = archive
                    .read_entry(request.raw_relative_path, request.max_bytes)
                    .map_err(|error| {
                        safe_fs::map_pinned_size_error(error, request.max_bytes, request.integrity)
                    })?;
                safe_fs::verify_pinned_bytes(&bytes, request.integrity)?;
                return Ok(build_partial_asset_read_from_bytes(
                    bytes, etag, start, end, total_size,
                ));
            }
        }
    }
    let body = archive
        .read_entry(request.raw_relative_path, request.max_bytes)
        .map_err(|error| {
            safe_fs::map_pinned_size_error(error, request.max_bytes, request.integrity)
        })?;
    safe_fs::verify_pinned_bytes(&body, request.integrity)?;
    Ok(ConditionalPluginAssetRead::Full { body, etag })
}

/// Reads a validated regular non-symlink directory file into `output`, pinning its verified file
/// identity and opened descriptor containment across open while enforcing `max_bytes` via
/// `Read::take(max_bytes + 1)`.
fn read_bounded_directory_file_into(
    canonical_root: &Path,
    expected_relative: &str,
    path: &Path,
    expected_identity: FileIdentity,
    max_bytes: usize,
    output: &mut Vec<u8>,
) -> Result<(), PluginError> {
    let (file, open_metadata, _) = safe_fs::open_verified_regular_file(
        path,
        Some(expected_identity),
        RegularFileOpenPolicy::DirectoryAsset,
    )?;
    verify_opened_fd_contained(&file, canonical_root, expected_relative)?;
    let open_length = usize::try_from(open_metadata.len()).unwrap_or(usize::MAX);
    if open_length > max_bytes {
        return Err(PluginError::AssetTooLarge {
            length: open_length,
            max_length: max_bytes,
        });
    }

    output.clear();
    let initial_reserve = open_length.min(INITIAL_FILE_RESERVE_BYTES);
    if initial_reserve > output.capacity() {
        output
            .try_reserve(initial_reserve)
            .map_err(|_| PluginError::InvalidArchive {
                reason: "unable to allocate buffer for plugin file".into(),
            })?;
    }
    let limit = u64::try_from(max_bytes)
        .unwrap_or(u64::MAX)
        .saturating_add(1);
    file.take(limit).read_to_end(output)?;
    if output.len() > max_bytes {
        return Err(PluginError::AssetTooLarge {
            length: output.len(),
            max_length: max_bytes,
        });
    }
    Ok(())
}

/// Evaluates `If-None-Match`, `Range`, and full `GET` against one opened regular directory file
/// descriptor while enforcing `request.integrity` so `ETag`, `total_size`, and body bytes always
/// reflect the verified file version.
///
/// For pinned directory packages, bytes are verified against the load-time SHA-256 digest before
/// evaluating `If-None-Match` or `Range` so same-size disk tampering fails closed.
fn read_directory_asset_conditional(
    canonical_root: &Path,
    request: &ConditionalAssetRequest<'_>,
) -> Result<ConditionalPluginAssetRead, PluginError> {
    let (mut file, open_metadata) =
        open_contained_directory_file(canonical_root, request.raw_relative_path)?;
    let (etag, total_size) = format_directory_asset_etag_and_size(
        request.raw_relative_path,
        request.package_sha256,
        &open_metadata,
        request.max_bytes,
        request.integrity,
    )?;
    if matches!(request.integrity, AssetIntegrityCheck::Pinned { .. }) {
        let bytes = read_opened_directory_file_bounded(file, &open_metadata, request.max_bytes)
            .map_err(|error| {
                safe_fs::map_pinned_size_error(error, request.max_bytes, request.integrity)
            })?;
        safe_fs::verify_pinned_bytes(&bytes, request.integrity)?;
        if if_none_match_matches(request.if_none_match, &etag) {
            return Ok(ConditionalPluginAssetRead::NotModified { etag });
        }
        if let Some(raw_range) =
            resolve_effective_range_header(request.if_range, request.range_header, &etag)
        {
            let max_chunk = u64::try_from(MAX_HTTP_RANGE_CHUNK_BYTES).unwrap_or(2 * 1024 * 1024);
            match parse_single_byte_range(raw_range, total_size, max_chunk) {
                ByteRangeResult::Ignore => {}
                ByteRangeResult::Unsatisfiable => {
                    return Ok(ConditionalPluginAssetRead::RangeNotSatisfiable { total_size });
                }
                ByteRangeResult::Satisfied { end, start } => {
                    return Ok(build_partial_asset_read_from_bytes(
                        bytes, etag, start, end, total_size,
                    ));
                }
            }
        }
        return Ok(ConditionalPluginAssetRead::Full { body: bytes, etag });
    }
    if if_none_match_matches(request.if_none_match, &etag) {
        return Ok(ConditionalPluginAssetRead::NotModified { etag });
    }
    if let Some(raw_range) =
        resolve_effective_range_header(request.if_range, request.range_header, &etag)
    {
        let max_chunk = u64::try_from(MAX_HTTP_RANGE_CHUNK_BYTES).unwrap_or(2 * 1024 * 1024);
        match parse_single_byte_range(raw_range, total_size, max_chunk) {
            ByteRangeResult::Ignore => {}
            ByteRangeResult::Unsatisfiable => {
                return Ok(ConditionalPluginAssetRead::RangeNotSatisfiable { total_size });
            }
            ByteRangeResult::Satisfied { end, start } => {
                let expected_len = usize::try_from(end.saturating_sub(start).saturating_add(1))
                    .unwrap_or(MAX_HTTP_RANGE_CHUNK_BYTES)
                    .min(request.max_bytes);
                let body = read_opened_directory_file_range(&mut file, start, expected_len)?;
                if body.is_empty() {
                    let actual_size = file.metadata().map_or(total_size, |meta| meta.len());
                    return Ok(ConditionalPluginAssetRead::RangeNotSatisfiable {
                        total_size: actual_size,
                    });
                }
                let actual_end =
                    start.saturating_add(u64::try_from(body.len()).unwrap_or(1).saturating_sub(1));
                return Ok(ConditionalPluginAssetRead::Partial {
                    body,
                    end: actual_end,
                    etag,
                    start,
                    total_size,
                });
            }
        }
    }
    let body = read_opened_directory_file_bounded(file, &open_metadata, request.max_bytes)?;
    Ok(ConditionalPluginAssetRead::Full { body, etag })
}

/// Reads at most `max_bytes` from an already-opened verified directory regular file.
fn read_opened_directory_file_bounded(
    file: File,
    open_metadata: &Metadata,
    max_bytes: usize,
) -> Result<Vec<u8>, PluginError> {
    let open_length = usize::try_from(open_metadata.len()).unwrap_or(usize::MAX);
    if open_length > max_bytes {
        return Err(PluginError::AssetTooLarge {
            length: open_length,
            max_length: max_bytes,
        });
    }
    let mut output = Vec::new();
    let initial_reserve = open_length.min(INITIAL_FILE_RESERVE_BYTES);
    output
        .try_reserve(initial_reserve)
        .map_err(|_| PluginError::InvalidArchive {
            reason: "unable to allocate buffer for plugin file".into(),
        })?;
    let limit = u64::try_from(max_bytes)
        .unwrap_or(u64::MAX)
        .saturating_add(1);
    file.take(limit).read_to_end(&mut output)?;
    if output.len() > max_bytes {
        return Err(PluginError::AssetTooLarge {
            length: output.len(),
            max_length: max_bytes,
        });
    }
    Ok(output)
}

/// Seeks and reads up to `length` bytes starting at `start` from an already-opened directory file.
fn read_opened_directory_file_range(
    file: &mut File,
    start: u64,
    length: usize,
) -> Result<Vec<u8>, PluginError> {
    if length == 0 {
        return Ok(Vec::new());
    }
    file.seek(SeekFrom::Start(start))?;
    let mut output = Vec::with_capacity(length.min(INITIAL_FILE_RESERVE_BYTES));
    let limit = u64::try_from(length).unwrap_or(u64::MAX);
    file.take(limit).read_to_end(&mut output)?;
    Ok(output)
}

/// Seeks and reads up to `length` bytes starting at `start` from an unpinned contained directory file.
fn read_unpinned_directory_file_range(
    canonical_root: &Path,
    raw_relative_path: &str,
    start: u64,
    length: usize,
    max_bytes: usize,
) -> Result<Vec<u8>, PluginError> {
    let (mut file, open_metadata) =
        open_contained_directory_file(canonical_root, raw_relative_path)?;
    let file_len = open_metadata.len();
    let open_length = usize::try_from(file_len).unwrap_or(usize::MAX);
    if open_length > max_bytes {
        return Err(PluginError::AssetTooLarge {
            length: open_length,
            max_length: max_bytes,
        });
    }
    if length == 0 || start >= file_len {
        return Ok(Vec::new());
    }
    let remaining = usize::try_from(file_len.saturating_sub(start)).unwrap_or(max_bytes);
    let to_read = length.min(remaining).min(max_bytes);
    read_opened_directory_file_range(&mut file, start, to_read)
}

/// Resolves `raw_relative_path` under `canonical_root`, walking every segment with `symlink_metadata`,
/// re-validating the canonical relative path (blocking Windows 8.3 short-name bypasses), and pinning
/// the regular file identity.
fn resolve_contained_directory_file(
    canonical_root: &Path,
    raw_relative_path: &str,
) -> Result<ResolvedDirectoryFile, PluginError> {
    let normalized = paths::validate_runtime_asset_path_str(raw_relative_path)?;
    for attempt in 0..safe_fs::MAX_CONCURRENT_RENAME_OPEN_ATTEMPTS {
        if let Some(resolved) = resolve_contained_directory_file_once(canonical_root, normalized)? {
            return Ok(resolved);
        }
        if attempt + 1 < safe_fs::MAX_CONCURRENT_RENAME_OPEN_ATTEMPTS {
            safe_fs::pause_between_concurrent_rename_retries(attempt);
        }
    }
    Err(PluginError::InvalidRelativePath)
}

/// Suppresses `range_header` when `if_range` is present and fails RFC 9110 Section 13.1.5 strong comparison.
fn resolve_effective_range_header<'a>(
    if_range: Option<&str>,
    range_header: Option<&'a str>,
    current_etag: &str,
) -> Option<&'a str> {
    let raw_range = range_header?;
    if let Some(raw_if_range) = if_range {
        if !if_range_matches_strong(raw_if_range, current_etag) {
            return None;
        }
    }
    Some(raw_range)
}

/// Resolves `normalized_relative_path` once under `canonical_root`, returning `Ok(None)` only when
/// a concurrent regular-file atomic rename changed the file identity between `lstat` and `canonicalize`.
fn resolve_contained_directory_file_once(
    canonical_root: &Path,
    normalized_relative_path: &str,
) -> Result<Option<ResolvedDirectoryFile>, PluginError> {
    let mut current = canonical_root.to_path_buf();
    let mut segments = normalized_relative_path.split('/').peekable();
    let mut final_identity: Option<FileIdentity> = None;
    let mut parent_path: Option<PathBuf> = None;
    while let Some(segment) = segments.next() {
        current.push(segment);
        let is_final = segments.peek().is_none();
        let metadata = verify_directory_path_segment(&current, is_final)?;
        if is_final {
            final_identity = Some(FileIdentity::from_metadata(&metadata));
        } else {
            parent_path = Some(current.clone());
        }
    }
    let Some(expected_identity) = final_identity else {
        return Err(PluginError::InvalidRelativePath);
    };
    if let (Some(parent), Some((expected_parent, _))) =
        (parent_path, normalized_relative_path.rsplit_once('/'))
    {
        let canonical_parent = safe_fs::retry_windows_transient_io(|| fs::canonicalize(&parent))
            .map_err(map_directory_lookup_io_error)?;
        verify_canonical_runtime_relative_path(
            canonical_root,
            &canonical_parent,
            expected_parent,
            true,
        )?;
        let parent_metadata =
            safe_fs::retry_windows_transient_io(|| fs::symlink_metadata(&canonical_parent))
                .map_err(map_directory_lookup_io_error)?;
        if safe_fs::is_symlink_or_reparse_point(&parent_metadata) || !parent_metadata.is_dir() {
            return Err(PluginError::InvalidRelativePath);
        }
    }

    match safe_fs::canonicalize_directory_asset_checked(&current, expected_identity, |canonical| {
        verify_canonical_runtime_relative_path(
            canonical_root,
            canonical,
            normalized_relative_path,
            false,
        )
        .is_ok()
    })? {
        CanonicalizeRegularFileOutcome::IdentityChanged => Ok(None),
        CanonicalizeRegularFileOutcome::Resolved(canonical_target, target_metadata) => {
            Ok(Some(ResolvedDirectoryFile {
                identity: expected_identity,
                metadata: target_metadata,
                path: canonical_target,
            }))
        }
    }
}

/// Scans one directory level after re-verifying that popped subdirectories remain real non-symlink
/// directories strictly contained inside `canonical_root`.
fn scan_runtime_directory_level(
    canonical_root: &Path,
    prefix: &str,
    directory: &Path,
    state: &mut DirectoryScanState,
) -> Result<(), PluginError> {
    let verified_directory = if prefix.is_empty() {
        directory.to_path_buf()
    } else {
        let directory_metadata = fs::symlink_metadata(directory)?;
        if safe_fs::is_symlink_or_reparse_point(&directory_metadata) || !directory_metadata.is_dir()
        {
            return Err(PluginError::InvalidRelativePath);
        }
        let canonical_directory = fs::canonicalize(directory)?;
        verify_canonical_runtime_relative_path(canonical_root, &canonical_directory, prefix, true)?;
        canonical_directory
    };
    for entry_result in fs::read_dir(&verified_directory)? {
        let entry = entry_result?;
        process_runtime_directory_entry(canonical_root, prefix, &entry, state)?;
    }
    Ok(())
}

/// Slices up to `length` bytes starting at `start` from an already-verified full asset buffer.
fn slice_verified_range(bytes: Vec<u8>, start: u64, length: usize) -> Vec<u8> {
    let Ok(begin) = usize::try_from(start) else {
        return Vec::new();
    };
    if begin >= bytes.len() || length == 0 {
        return Vec::new();
    }
    let end = begin.saturating_add(length).min(bytes.len());
    if begin == 0 && end == bytes.len() {
        bytes
    } else {
        bytes[begin..end].to_vec()
    }
}

/// Verifies that an already-canonicalized plugin root directory remains a real non-symlink
/// directory resolving to the exact same canonical path.
fn verify_canonical_directory_root_unchanged(canonical_root: &Path) -> Result<(), PluginError> {
    let root_metadata = fs::symlink_metadata(canonical_root)?;
    if safe_fs::is_symlink_or_reparse_point(&root_metadata) || !root_metadata.is_dir() {
        return Err(PluginError::InvalidRelativePath);
    }
    let current_canonical = fs::canonicalize(canonical_root)?;
    if current_canonical != *canonical_root {
        return Err(PluginError::InvalidRelativePath);
    }
    Ok(())
}

/// Enforces canonical runtime path filtering for dev-mode plugin directory asset lookups so
/// repository trees outside the canonical runtime allowlist behave identically to `.nomp` archives.
fn verify_dev_directory_asset_allowed(
    allowlist: &ManifestRuntimeAllowlist,
    raw_relative_path: &str,
) -> Result<(), PluginError> {
    let normalized = paths::validate_runtime_asset_path_str(raw_relative_path)?;
    if !allowlist.allows_relative_path(normalized) {
        return Err(PluginError::AssetNotFound);
    }
    Ok(())
}

/// Re-verifies after open that every ancestor segment beneath `canonical_root` remains a real
/// non-symlink directory contained inside `canonical_root` with a valid canonical relative path.
fn verify_directory_ancestors_still_contained(
    canonical_root: &Path,
    normalized_relative_path: &str,
) -> Result<(), PluginError> {
    let mut current = canonical_root.to_path_buf();
    let mut segments = normalized_relative_path.split('/').peekable();
    while let Some(segment) = segments.next() {
        if segments.peek().is_none() {
            break;
        }
        current.push(segment);
        let _ = verify_directory_path_segment(&current, false)?;
    }
    if let Some((expected_parent, _)) = normalized_relative_path.rsplit_once('/') {
        let canonical_parent = safe_fs::retry_windows_transient_io(|| fs::canonicalize(&current))
            .map_err(map_directory_lookup_io_error)?;
        verify_canonical_runtime_relative_path(
            canonical_root,
            &canonical_parent,
            expected_parent,
            true,
        )?;
        let parent_metadata =
            safe_fs::retry_windows_transient_io(|| fs::symlink_metadata(&canonical_parent))
                .map_err(map_directory_lookup_io_error)?;
        if safe_fs::is_symlink_or_reparse_point(&parent_metadata) || !parent_metadata.is_dir() {
            return Err(PluginError::InvalidRelativePath);
        }
    }
    Ok(())
}

/// Verifies one walked path segment under a plugin root is non-symlink and matches its expected kind.
fn verify_directory_path_segment(
    path: &Path,
    is_final_segment: bool,
) -> Result<Metadata, PluginError> {
    let metadata = safe_fs::retry_windows_transient_io(|| fs::symlink_metadata(path))
        .map_err(map_directory_lookup_io_error)?;
    if safe_fs::is_symlink_or_reparse_point(&metadata) {
        return Err(PluginError::InvalidRelativePath);
    }
    let expected_kind = if is_final_segment {
        metadata.is_file()
    } else {
        metadata.is_dir()
    };
    if !expected_kind {
        return Err(PluginError::InvalidRelativePath);
    }
    Ok(metadata)
}

/// Re-canonicalizes `target_path` after open and verifies it still resides strictly inside
/// `canonical_root` with the same non-symlink regular-file [`FileIdentity`] as `open_identity`.
#[cfg(not(any(target_os = "linux", target_os = "android")))]
fn verify_post_open_target_identity(
    canonical_root: &Path,
    target_path: &Path,
    normalized_relative_path: &str,
    open_identity: FileIdentity,
) -> Result<bool, PluginError> {
    match safe_fs::canonicalize_directory_asset_checked(
        target_path,
        open_identity,
        |post_canonical| {
            verify_canonical_runtime_relative_path(
                canonical_root,
                post_canonical,
                normalized_relative_path,
                false,
            )
            .is_ok()
        },
    )? {
        CanonicalizeRegularFileOutcome::Resolved(_, _) => Ok(true),
        CanonicalizeRegularFileOutcome::IdentityChanged => Ok(false),
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicU64, Ordering};

    use crate::package::archive::PLUGIN_PACKAGE_MIME_TYPE;

    use super::*;

    static TEST_DIR_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    fn unique_temp_dir(label: &str) -> PathBuf {
        let sequence = TEST_DIR_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        std::env::temp_dir().join(format!(
            "stratomicon-plugin-dir-{label}-{}-{sequence}",
            std::process::id()
        ))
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

    #[test]
    fn directory_package_source_supports_metadata_etag_size_and_partial_range_reads() {
        let root = unique_temp_dir("range");
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("ui")).expect("create ui dir");
        fs::write(root.join("ui").join("sample.js"), b"0123456789abcdef").expect("write asset");
        let canonical = fs::canonicalize(&root).expect("canonical root");
        let source = PluginPackageSource::Directory(canonical);

        let (etag, size) = source
            .compute_asset_etag_and_size(
                "ui/sample.js",
                Some("pkg-digest"),
                1024,
                AssetIntegrityCheck::Unpinned,
            )
            .expect("etag and size");
        assert_eq!(size, 16);
        assert_eq!(
            etag,
            source
                .compute_asset_etag(
                    "ui/sample.js",
                    Some("pkg-digest"),
                    1024,
                    AssetIntegrityCheck::Unpinned,
                )
                .expect("etag")
        );

        assert_eq!(
            source
                .read_file_range("ui/sample.js", 4, 6, 1024, AssetIntegrityCheck::Unpinned)
                .expect("middle range"),
            b"456789"
        );
        assert_eq!(
            source
                .read_file_range("ui/sample.js", 12, 100, 1024, AssetIntegrityCheck::Unpinned)
                .expect("tail range"),
            b"cdef"
        );
        assert_eq!(
            source
                .read_file_range("ui/sample.js", 16, 4, 1024, AssetIntegrityCheck::Unpinned)
                .expect("past EOF range"),
            b""
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn directory_package_skips_and_rejects_mixed_case_excluded_dev_dirs() {
        let root = unique_temp_dir("mixed-case-excluded");
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("ui")).expect("create ui dir");
        fs::write(root.join("ui").join("view.js"), b"export default {};\n").expect("write view");

        let baseline_digest = compute_directory_package_sha256(&root).expect("baseline hash");

        let excluded_paths = [
            "WASM/src/lib.rs",
            "Tests/fixture.txt",
            "Node_Modules/a.js",
            "TARGET/out.bin",
        ];
        for relative in excluded_paths {
            let full_path = root.join(relative);
            if let Some(parent) = full_path.parent() {
                fs::create_dir_all(parent).expect("create excluded dev dir");
            }
            fs::write(&full_path, b"dev-only-content").expect("write excluded dev file");
        }

        let after_digest =
            compute_directory_package_sha256(&root).expect("hash after mixed-case dev dirs");
        assert_eq!(
            after_digest, baseline_digest,
            "mixed-case excluded dev dirs must not affect package digest"
        );

        let canonical = fs::canonicalize(&root).expect("canonical root");
        let source = PluginPackageSource::Directory(canonical);
        assert!(source.has_file("ui/view.js"));
        for relative in excluded_paths {
            assert!(
                !source.has_file(relative),
                "has_file must reject mixed-case excluded dev path `{relative}`"
            );
            assert!(
                matches!(
                    source.read_file(relative, 1024),
                    Err(PluginError::InvalidRelativePath)
                ),
                "read_file must reject mixed-case excluded dev path `{relative}`"
            );
        }

        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn directory_read_file_resists_concurrent_symlink_swap_toctou() {
        use std::os::unix::fs::symlink;
        use std::sync::atomic::AtomicBool;
        use std::thread;

        let root = unique_temp_dir("toctou");
        let _ = fs::remove_dir_all(&root);
        let plugin = root.join("plugin");
        let outside = root.join("outside");
        fs::create_dir_all(plugin.join("ui")).expect("mkdir plugin/ui");
        fs::create_dir_all(&outside).expect("mkdir outside");
        fs::write(plugin.join("ui").join("view.js"), b"INSIDE_OK").expect("write inside");
        fs::write(outside.join("view.js"), b"OUTSIDE_SECRET").expect("write secret");

        let canonical_plugin = fs::canonicalize(&plugin).expect("canonical");
        let stop = Arc::new(AtomicBool::new(false));
        let stop_swap = Arc::clone(&stop);
        let target = canonical_plugin.join("ui").join("view.js");
        let outside_file = fs::canonicalize(outside.join("view.js")).expect("outside");
        let staging_link = root.join("tmp-link");
        let staging_reg = root.join("tmp-reg");

        let swapper = thread::spawn(move || {
            while !stop_swap.load(Ordering::Relaxed) {
                let _ = fs::remove_file(&staging_link);
                let _ = symlink(&outside_file, &staging_link);
                let _ = fs::rename(&staging_link, &target);
                let _ = fs::write(&staging_reg, b"INSIDE_OK");
                let _ = fs::rename(&staging_reg, &target);
            }
        });

        let source = PluginPackageSource::Directory(canonical_plugin);
        let mut leaked = false;
        for _ in 0..8_000 {
            if let Ok(bytes) = source.read_file("ui/view.js", 1024) {
                if bytes == b"OUTSIDE_SECRET" {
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
            "TOCTOU symlink swap leaked file outside canonical plugin root"
        );
    }

    #[test]
    fn compute_directory_package_sha256_bounds_empty_deep_and_hidden_entries() {
        let root = unique_temp_dir("dir-dos");
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).expect("mkdir");
        fs::write(root.join("plugin.nom"), b"NOM 1.0.0\n").expect("write");
        for index in 0..=MAX_ARCHIVE_ENTRIES {
            fs::create_dir(root.join(format!("empty-{index}"))).expect("mkdir empty");
        }
        assert!(
            matches!(
                compute_directory_package_sha256(&root),
                Err(PluginError::InvalidArchive { .. })
            ),
            "exceeding MAX_ARCHIVE_ENTRIES empty subdirectories must fail"
        );
        let _ = fs::remove_dir_all(&root);

        let deep_root = unique_temp_dir("dir-deep");
        let _ = fs::remove_dir_all(&deep_root);
        fs::create_dir_all(&deep_root).expect("mkdir deep");
        fs::write(deep_root.join("plugin.nom"), b"NOM 1.0.0\n").expect("write manifest");
        let mut deep_path = deep_root.clone();
        for index in 0..35 {
            deep_path = deep_path.join(format!("seg-{index:03}"));
        }
        fs::create_dir_all(&deep_path).expect("mkdir nested path > 256 bytes");
        assert!(
            matches!(
                compute_directory_package_sha256(&deep_root),
                Err(PluginError::InvalidRelativePath)
            ),
            "empty subdirectory exceeding MAX_PLUGIN_ASSET_PATH_BYTES must fail"
        );
        let _ = fs::remove_dir_all(&deep_root);

        let hidden_root = unique_temp_dir("dir-hidden-flood");
        let _ = fs::remove_dir_all(&hidden_root);
        fs::create_dir_all(&hidden_root).expect("mkdir hidden flood");
        fs::write(hidden_root.join("plugin.nom"), b"NOM 1.0.0\n").expect("write manifest");
        for index in 0..=MAX_SCANNED_DIRECTORY_ENTRIES {
            fs::write(hidden_root.join(format!(".hidden-{index}")), b"").expect("write hidden");
        }
        assert!(
            matches!(
                compute_directory_package_sha256(&hidden_root),
                Err(PluginError::InvalidArchive { .. })
            ),
            "hidden entry flood exceeding MAX_SCANNED_DIRECTORY_ENTRIES must fail"
        );
        let _ = fs::remove_dir_all(&hidden_root);
    }

    #[cfg(unix)]
    #[test]
    fn directory_read_asset_conditional_resists_intermediate_dir_symlink_swap_toctou() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        use std::sync::atomic::AtomicBool;
        use std::thread;

        let root = unique_temp_dir("conditional-dir-swap");
        let _ = fs::remove_dir_all(&root);
        let plugin = root.join("plugin");
        let outside = root.join("outside");
        let prefix_sub = "a0/a1/a2/a3/a4/a5/a6/a7/a8/a9/a10/a11";
        let asset_rel = "a0/a1/a2/a3/a4/a5/a6/a7/a8/a9/a10/a11/ui/view.js";
        fs::create_dir_all(plugin.join(prefix_sub).join("ui")).expect("mkdir plugin nested ui");
        fs::create_dir_all(&outside).expect("mkdir outside");
        fs::write(plugin.join(asset_rel), b"INSIDE_OK").expect("write inside");
        fs::write(outside.join("view.js"), b"OUTSIDE_SECRET").expect("write outside");
        fs::set_permissions(&outside, fs::Permissions::from_mode(0o555))
            .expect("lock outside dir read-only");

        let canonical_plugin = fs::canonicalize(&plugin).expect("canonical plugin");
        let canonical_outside = fs::canonicalize(&outside).expect("canonical outside");
        let ui_dir = canonical_plugin.join(prefix_sub).join("ui");
        let parked_dir = root.join("parked-ui");

        let stop = Arc::new(AtomicBool::new(false));
        let stop_swap = Arc::clone(&stop);
        let swapper = thread::spawn(move || {
            while !stop_swap.load(Ordering::Relaxed) {
                if fs::rename(&ui_dir, &parked_dir).is_ok() {
                    let _ = symlink(&canonical_outside, &ui_dir);
                    for _ in 0..256 {
                        std::hint::spin_loop();
                    }
                    let _ = fs::remove_file(&ui_dir);
                    let _ = fs::rename(&parked_dir, &ui_dir);
                    for _ in 0..256 {
                        std::hint::spin_loop();
                    }
                }
            }
        });
        let stop_touch = Arc::clone(&stop);
        let inside_target = canonical_plugin.join(asset_rel);
        let staging_inside = root.join("staging-inside.js");
        let toucher = thread::spawn(move || {
            while !stop_touch.load(Ordering::Relaxed) {
                if fs::write(&staging_inside, b"INSIDE_OK").is_ok() {
                    let _ = fs::rename(&staging_inside, &inside_target);
                }
            }
        });

        let source = PluginPackageSource::Directory(canonical_plugin);
        let mut leaked = false;
        for _ in 0..20_000 {
            if let Ok(ConditionalPluginAssetRead::Full { body, .. }) = source
                .read_asset_conditional(&ConditionalAssetRequest {
                    head_only: false,
                    if_none_match: None,
                    if_range: None,
                    integrity: AssetIntegrityCheck::Unpinned,
                    max_bytes: 1024,
                    package_sha256: None,
                    range_header: None,
                    raw_relative_path: asset_rel,
                })
            {
                if body == b"OUTSIDE_SECRET" {
                    leaked = true;
                    break;
                }
            }
        }
        stop.store(true, Ordering::Relaxed);
        let _ = swapper.join();
        let _ = toucher.join();
        let _ = fs::set_permissions(&outside, fs::Permissions::from_mode(0o755));
        let _ = fs::remove_dir_all(&root);
        assert!(
            !leaked,
            "read_asset_conditional leaked file outside canonical plugin root via directory symlink swap"
        );
    }

    #[test]
    fn canonical_runtime_relative_path_rejects_short_name_aliases_and_excluded_targets() {
        let canonical_root = Path::new("plugin-root");
        assert!(verify_canonical_runtime_relative_path(
            canonical_root,
            &canonical_root.join("ui").join("view.js"),
            "ui/view.js",
            false,
        )
        .is_ok());
        assert!(verify_canonical_runtime_relative_path(
            canonical_root,
            &canonical_root.join("ui"),
            "ui",
            true,
        )
        .is_ok());

        for (canonical_path, expected_relative, is_directory, label) in [
            (
                canonical_root.join("node_modules").join("secret.js"),
                "NODE_M~1/secret.js",
                false,
                "8.3 alias to excluded node_modules file",
            ),
            (
                canonical_root.join("node_modules"),
                "NODE_M~1",
                true,
                "8.3 alias to excluded node_modules dir",
            ),
            (
                canonical_root.join(".hidden.js"),
                "HIDDEN~1.JS",
                false,
                "8.3 alias to hidden dot-file",
            ),
            (
                canonical_root.join(".git"),
                "GIT~1",
                true,
                "8.3 alias to hidden dot-dir",
            ),
            (
                canonical_root.join("inner-archive.nomp"),
                "INNER-~1.NOM",
                false,
                "8.3 alias to nested .nomp file",
            ),
            (
                canonical_root.join("ui").join("longfilename.js"),
                "ui/LONGFI~1.JS",
                false,
                "8.3 alias mismatch for ordinary runtime file",
            ),
            (
                PathBuf::from("outside").join("view.js"),
                "ui/view.js",
                false,
                "path outside canonical root",
            ),
            (
                canonical_root.to_path_buf(),
                "ui",
                true,
                "canonical root itself",
            ),
        ] {
            assert!(
                matches!(
                    verify_canonical_runtime_relative_path(
                        canonical_root,
                        &canonical_path,
                        expected_relative,
                        is_directory,
                    ),
                    Err(PluginError::InvalidRelativePath)
                ),
                "expected InvalidRelativePath for {label}"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn compute_directory_package_sha256_rejects_concurrent_subdir_symlink_swap_outside_root() {
        use std::os::unix::fs::symlink;
        use std::sync::atomic::AtomicBool;
        use std::thread;

        let root = unique_temp_dir("hash-dir-swap");
        let _ = fs::remove_dir_all(&root);
        let plugin = root.join("plugin");
        let outside = root.join("outside");
        let poisoned_ref = root.join("poisoned-ref");
        fs::create_dir_all(plugin.join("ui")).expect("mkdir plugin/ui");
        fs::create_dir_all(&outside).expect("mkdir outside");
        fs::create_dir_all(poisoned_ref.join("ui")).expect("mkdir poisoned ref");
        fs::write(plugin.join("plugin.nom"), b"NOM 1.0.0\n").expect("write manifest");
        fs::write(plugin.join("ui").join("view.js"), b"INSIDE").expect("write inside");
        fs::write(outside.join("secret.js"), b"OUTSIDE_SECRET").expect("write outside");

        fs::write(poisoned_ref.join("plugin.nom"), b"NOM 1.0.0\n").expect("write ref manifest");
        fs::write(poisoned_ref.join("ui").join("secret.js"), b"OUTSIDE_SECRET")
            .expect("write ref secret");
        for index in 0..8 {
            let dir_name = format!("pad-{index}");
            fs::create_dir_all(plugin.join(&dir_name)).expect("mkdir pad");
            fs::write(plugin.join(&dir_name).join("f.txt"), b"x").expect("write pad");
            fs::create_dir_all(poisoned_ref.join(&dir_name)).expect("mkdir ref pad");
            fs::write(poisoned_ref.join(&dir_name).join("f.txt"), b"x").expect("write ref pad");
        }
        let poisoned_digest =
            compute_directory_package_sha256(&poisoned_ref).expect("compute poisoned digest");

        let canonical_plugin = fs::canonicalize(&plugin).expect("canonical plugin");
        let canonical_outside = fs::canonicalize(&outside).expect("canonical outside");
        let ui_dir = canonical_plugin.join("ui");
        let parked_dir = root.join("parked-ui");

        let stop = Arc::new(AtomicBool::new(false));
        let stop_swap = Arc::clone(&stop);
        let swapper = thread::spawn(move || {
            while !stop_swap.load(Ordering::Relaxed) {
                if fs::rename(&ui_dir, &parked_dir).is_ok() {
                    let _ = symlink(&canonical_outside, &ui_dir);
                    let _ = fs::remove_file(&ui_dir);
                    let _ = fs::rename(&parked_dir, &ui_dir);
                }
            }
        });

        let mut hashed_outside = false;
        for _ in 0..4_000 {
            if let Ok(digest) = compute_directory_package_sha256(&canonical_plugin) {
                if digest == poisoned_digest {
                    hashed_outside = true;
                    break;
                }
            }
        }
        stop.store(true, Ordering::Relaxed);
        let _ = swapper.join();
        let _ = fs::remove_dir_all(&root);
        assert!(
            !hashed_outside,
            "compute_directory_package_sha256 traversed and hashed files outside canonical plugin root"
        );
    }

    #[test]
    fn pinned_directory_head_and_conditional_get_fail_closed_on_same_size_tamper() {
        use crate::manifest::types::PluginOrigin;

        fn assert_tamper_error<T>(
            result: &Result<T, PluginError>,
            expect_core_error: bool,
            label: &str,
        ) {
            if expect_core_error {
                assert!(
                    matches!(result, Err(PluginError::CorePluginHashMismatch)),
                    "{label} must fail closed with CorePluginHashMismatch"
                );
            } else {
                assert!(
                    matches!(result, Err(PluginError::InvalidArchive { .. })),
                    "{label} must fail closed with InvalidArchive"
                );
            }
        }

        let root = unique_temp_dir("pinned-same-size-tamper");
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("ui")).expect("create ui dir");
        let original = b"export const v = 1000;\n";
        let tampered_same_size = b"export const v = 9999;\n";
        assert_eq!(original.len(), tampered_same_size.len());
        let asset_file = root.join("ui").join("view.js");
        fs::write(&asset_file, original).expect("write original asset");

        let canonical = fs::canonicalize(&root).expect("canonical root");
        let source = PluginPackageSource::Directory(canonical);
        let pinned_file = VerifiedPackageFile::from_bytes(original);

        for (origin, expect_core_error) in
            [(PluginOrigin::Core, true), (PluginOrigin::External, false)]
        {
            fs::write(&asset_file, original).expect("restore original asset");
            let integrity = AssetIntegrityCheck::Pinned {
                expected: Some(pinned_file),
                origin,
            };

            // Untampered pinned directory serves deterministic SHA-256 ETag and 304 NotModified.
            let (etag, size) = source
                .compute_asset_etag_and_size("ui/view.js", Some("pkg-digest"), 4096, integrity)
                .expect("pinned etag and size");
            assert_eq!(size, u64::try_from(original.len()).expect("len u64"));

            // Unpinned ETag uses mtime_ns (domain "dir\0") so pinned ETag ("dir-pinned\0") differs.
            let (unpinned_etag, _) = source
                .compute_asset_etag_and_size(
                    "ui/view.js",
                    Some("pkg-digest"),
                    4096,
                    AssetIntegrityCheck::Unpinned,
                )
                .expect("unpinned etag");
            assert_ne!(
                etag, unpinned_etag,
                "pinned directory ETag must derive from pinned SHA-256, not unpinned mtime_ns"
            );

            // Rewriting the exact same original bytes updates disk mtime but keeps pinned ETag stable.
            fs::write(&asset_file, original).expect("rewrite identical original bytes");
            let (etag_after_rewrite, _) = source
                .compute_asset_etag_and_size("ui/view.js", Some("pkg-digest"), 4096, integrity)
                .expect("pinned etag after mtime touch");
            assert_eq!(etag_after_rewrite, etag);

            let untampered_head = source
                .read_asset_conditional(&ConditionalAssetRequest {
                    head_only: true,
                    if_none_match: None,
                    if_range: None,
                    integrity,
                    max_bytes: 4096,
                    package_sha256: Some("pkg-digest"),
                    range_header: None,
                    raw_relative_path: "ui/view.js",
                })
                .expect("untampered pinned HEAD must succeed");
            assert_eq!(
                untampered_head,
                ConditionalPluginAssetRead::Head {
                    etag: etag.clone(),
                    total_size: size,
                }
            );

            let untampered_not_modified = source
                .read_asset_conditional(&ConditionalAssetRequest {
                    head_only: false,
                    if_none_match: Some(&etag),
                    if_range: None,
                    integrity,
                    max_bytes: 4096,
                    package_sha256: Some("pkg-digest"),
                    range_header: None,
                    raw_relative_path: "ui/view.js",
                })
                .expect("untampered pinned conditional GET must return 304");
            assert_eq!(
                untampered_not_modified,
                ConditionalPluginAssetRead::NotModified { etag: etag.clone() }
            );

            // Overwrite with same-size tampered payload: HEAD, GET with If-None-Match: "*",
            // GET with matching ETag, unsatisfiable Range, and stat must all fail closed.
            fs::write(&asset_file, tampered_same_size).expect("write same-size tamper");
            assert_tamper_error(
                &source.compute_asset_etag_and_size(
                    "ui/view.js",
                    Some("pkg-digest"),
                    4096,
                    integrity,
                ),
                expect_core_error,
                "compute_asset_etag_and_size",
            );
            for (head_only, if_none_match, range_header, label) in [
                (true, None, None, "pinned HEAD"),
                (true, Some("*"), None, "pinned HEAD with If-None-Match: *"),
                (
                    true,
                    Some(etag.as_str()),
                    None,
                    "pinned HEAD with matching ETag",
                ),
                (false, Some("*"), None, "pinned GET with If-None-Match: *"),
                (
                    false,
                    Some(etag.as_str()),
                    None,
                    "pinned GET with matching ETag",
                ),
                (
                    false,
                    None,
                    Some("bytes=9999-"),
                    "pinned GET with unsatisfiable Range",
                ),
            ] {
                assert_tamper_error(
                    &source.read_asset_conditional(&ConditionalAssetRequest {
                        head_only,
                        if_none_match,
                        if_range: None,
                        integrity,
                        max_bytes: 4096,
                        package_sha256: Some("pkg-digest"),
                        range_header,
                        raw_relative_path: "ui/view.js",
                    }),
                    expect_core_error,
                    label,
                );
            }
        }

        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(windows)]
    #[test]
    fn windows_8_3_short_names_cannot_bypass_excluded_dev_hidden_or_nomp_restrictions() {
        use std::process::Command;

        let root = unique_temp_dir("win-8-3-bypass");
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("node_modules")).expect("mkdir node_modules");
        fs::write(root.join("node_modules").join("secret.js"), b"UNHASHED_DEV").expect("write dev");
        fs::write(root.join(".hidden.js"), b"UNHASHED_HIDDEN").expect("write hidden");
        fs::write(root.join("inner-archive.nomp"), b"UNHASHED_NOMP").expect("write nomp");

        let short_name_of = |path: &Path| -> Option<String> {
            let output = Command::new("cmd")
                .args([
                    "/C",
                    "for",
                    "%I",
                    "in",
                    &format!("\"{}\"", path.display()),
                    "do",
                    "@echo",
                    "%~nxI",
                    "%~snxI",
                ])
                .output()
                .ok()?;
            let stdout = String::from_utf8(output.stdout).ok()?;
            let parts: Vec<&str> = stdout.split_whitespace().collect();
            (parts.len() >= 2 && parts[0] != parts[1]).then(|| parts[1].to_owned())
        };

        let canonical_root = fs::canonicalize(&root).expect("canonical root");
        let source = PluginPackageSource::Directory(canonical_root);

        if let Some(short_node_modules) = short_name_of(&root.join("node_modules")) {
            let requested = format!("{short_node_modules}/secret.js");
            assert!(
                matches!(
                    source.read_file(&requested, 1024),
                    Err(PluginError::InvalidRelativePath)
                ),
                "8.3 alias `{requested}` must not read excluded node_modules file"
            );
            assert!(
                matches!(
                    source.read_asset_conditional(&ConditionalAssetRequest {
                        head_only: false,
                        if_none_match: None,
                        if_range: None,
                        integrity: AssetIntegrityCheck::Unpinned,
                        max_bytes: 1024,
                        package_sha256: None,
                        range_header: None,
                        raw_relative_path: &requested,
                    }),
                    Err(PluginError::InvalidRelativePath)
                ),
                "read_asset_conditional must reject 8.3 alias `{requested}`"
            );
        }
        for (file_name, label) in [
            (".hidden.js", "hidden file"),
            ("inner-archive.nomp", ".nomp file"),
        ] {
            if let Some(short_leaf) = short_name_of(&root.join(file_name)) {
                assert!(
                    matches!(
                        source.read_file(&short_leaf, 1024),
                        Err(PluginError::InvalidRelativePath)
                    ),
                    "8.3 alias `{short_leaf}` must not read {label}"
                );
                assert!(
                    matches!(
                        source.read_asset_conditional(&ConditionalAssetRequest {
                            head_only: false,
                            if_none_match: None,
                            if_range: None,
                            integrity: AssetIntegrityCheck::Unpinned,
                            max_bytes: 1024,
                            package_sha256: None,
                            range_header: None,
                            raw_relative_path: &short_leaf,
                        }),
                        Err(PluginError::InvalidRelativePath)
                    ),
                    "read_asset_conditional must reject 8.3 alias `{short_leaf}` for {label}"
                );
            }
        }
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn directory_path_tracker_rejects_case_colliding_files_and_directories() {
        let mut file_tracker = DirectoryPathTracker::new();
        file_tracker
            .record_file("ui/View.js")
            .expect("first file records cleanly");
        assert!(
            matches!(
                file_tracker.record_file("ui/view.js"),
                Err(PluginError::InvalidArchive { .. })
            ),
            "case-colliding files ui/View.js and ui/view.js must be rejected"
        );

        let mut dir_tracker = DirectoryPathTracker::new();
        dir_tracker
            .record_directory("UI")
            .expect("first directory records cleanly");
        assert!(
            matches!(
                dir_tracker.record_directory("ui"),
                Err(PluginError::InvalidArchive { .. })
            ),
            "case-colliding directories UI and ui must be rejected"
        );
    }

    #[cfg(unix)]
    #[test]
    fn compute_directory_package_sha256_rejects_symlinked_root_and_case_colliding_files() {
        use std::os::unix::fs::symlink;

        let root = unique_temp_dir("symlink-root-and-case-collision");
        let _ = fs::remove_dir_all(&root);
        let real_plugin = root.join("real-plugin");
        fs::create_dir_all(real_plugin.join("ui")).expect("mkdir real-plugin/ui");
        fs::write(real_plugin.join("plugin.nom"), b"NOM 1.0.0\n").expect("write manifest");
        fs::write(
            real_plugin.join("ui").join("view.js"),
            b"export const a = 1;\n",
        )
        .expect("write view.js");

        // 1. Symlinked plugin root directory must fail closed with InvalidRelativePath.
        let symlink_root = root.join("symlink-plugin");
        symlink(&real_plugin, &symlink_root).expect("create symlinked plugin root");
        assert!(
            matches!(
                compute_directory_package_sha256(&symlink_root),
                Err(PluginError::InvalidRelativePath)
            ),
            "compute_directory_package_sha256 must reject a symlinked plugin root"
        );

        // 2. Case-colliding files ui/View.js and ui/view.js must fail closed with InvalidArchive.
        fs::write(
            real_plugin.join("ui").join("View.js"),
            b"export const b = 2;\n",
        )
        .expect("write View.js");
        assert!(
            matches!(
                compute_directory_package_sha256(&real_plugin),
                Err(PluginError::InvalidArchive { .. })
            ),
            "compute_directory_package_sha256 must reject case-colliding ui/View.js and ui/view.js"
        );

        let _ = fs::remove_dir_all(&root);
    }
}
