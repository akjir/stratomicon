// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Unpacked plugin directory hashing, bounded file reads, and unified [`PluginPackageSource`] backend.

use std::fs::{self, DirEntry, File};
use std::io::{ErrorKind, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::UNIX_EPOCH;

use serde::{Deserialize, Serialize};
use stratomicon_library::{
    encode_hex_lower, CanonicalDigestHasher, Sha256, PLUGIN_PACKAGE_HASH_DOMAIN,
};

use crate::error::PluginError;
use crate::manifest::paths;
use crate::package::archive::{
    self, NompArchive, MAX_ARCHIVE_ENTRIES, MAX_ARCHIVE_FILE_BYTES, MAX_ARCHIVE_UNCOMPRESSED_BYTES,
};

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
    /// Shared read-only `.nomp` ZIP archive backend cloned in `O(1)` via [`Arc`].
    Archive(Arc<NompArchive>),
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
    /// Returns [`PluginError`] when the path is invalid, escapes containment, is missing, or exceeds `max_bytes`.
    pub(crate) fn compute_asset_etag(
        &self,
        raw_relative_path: &str,
        package_sha256: Option<&str>,
        max_bytes: usize,
    ) -> Result<String, PluginError> {
        self.compute_asset_etag_and_size(raw_relative_path, package_sha256, max_bytes)
            .map(|(etag, _)| etag)
    }

    /// Computes both a lightweight quoted HTTP `ETag` validator and exact byte size for
    /// `raw_relative_path` without reading or decompressing the asset body (`0` disk I/O for
    /// `.nomp`, one `stat` for folders).
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] when the path is invalid, escapes containment, is missing, or exceeds `max_bytes`.
    pub(crate) fn compute_asset_etag_and_size(
        &self,
        raw_relative_path: &str,
        package_sha256: Option<&str>,
        max_bytes: usize,
    ) -> Result<(String, u64), PluginError> {
        let mut hasher = Sha256::new();
        hasher.update(b"stratomicon-plugin-asset-etag-v1\0");
        if let Some(digest) = package_sha256 {
            hasher.update(digest.as_bytes());
        }
        hasher.update(b"\0");
        let total_size = match self {
            Self::Archive(archive) => {
                let (crc32, uncompressed_size) =
                    archive.entry_validator_parts(raw_relative_path, max_bytes)?;
                hasher.update(b"archive\0");
                hasher.update(raw_relative_path.as_bytes());
                hasher.update(b"\0");
                hasher.update(&crc32.to_le_bytes());
                hasher.update(&uncompressed_size.to_le_bytes());
                u64::from(uncompressed_size)
            }
            Self::Directory(canonical_root) => {
                let target = resolve_contained_directory_file(canonical_root, raw_relative_path)?;
                let metadata = fs::symlink_metadata(&target)?;
                if metadata.file_type().is_symlink() || !metadata.is_file() {
                    return Err(PluginError::InvalidRelativePath);
                }
                let size_u64 = metadata.len();
                let size_usize = usize::try_from(size_u64).unwrap_or(usize::MAX);
                if size_usize > max_bytes {
                    return Err(PluginError::AssetTooLarge {
                        length: size_usize,
                        max_length: max_bytes,
                    });
                }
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
                size_u64
            }
            Self::Inline => return Err(PluginError::AssetNotFound),
        };
        let digest = hasher.finalize();
        let prefix = digest.get(..16).unwrap_or(&digest);
        Ok((format!("\"{}\"", encode_hex_lower(prefix)), total_size))
    }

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

    /// Reads at most `length` bytes starting at byte offset `start` from a contained file,
    /// seeking directly on unpacked directories and slicing verified entries in `.nomp` archives.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] when the path is invalid, escapes containment, is missing, or exceeds `max_bytes`.
    pub(crate) fn read_file_range(
        &self,
        raw_relative_path: &str,
        start: u64,
        length: usize,
        max_bytes: usize,
    ) -> Result<Vec<u8>, PluginError> {
        match self {
            Self::Archive(archive) => {
                let bytes = archive.read_entry(raw_relative_path, max_bytes)?;
                let Ok(begin) = usize::try_from(start) else {
                    return Ok(Vec::new());
                };
                if begin >= bytes.len() || length == 0 {
                    return Ok(Vec::new());
                }
                let end = begin.saturating_add(length).min(bytes.len());
                if begin == 0 && end == bytes.len() {
                    Ok(bytes)
                } else {
                    Ok(bytes[begin..end].to_vec())
                }
            }
            Self::Directory(canonical_root) => {
                let target = resolve_contained_directory_file(canonical_root, raw_relative_path)?;
                read_bounded_directory_file_range(&target, start, length, max_bytes)
            }
            Self::Inline => Err(PluginError::AssetNotFound),
        }
    }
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
    let canonical_root = fs::canonicalize(plugin_directory)?;
    let relative_files = collect_sorted_runtime_directory_files(&canonical_root)?;
    let mut hasher = CanonicalDigestHasher::new(PLUGIN_PACKAGE_HASH_DOMAIN);
    let mut scratch = Vec::new();
    let mut total_hashed_bytes: usize = 0;

    for (relative_path, absolute_path) in relative_files {
        let remaining_budget = MAX_ARCHIVE_UNCOMPRESSED_BYTES.saturating_sub(total_hashed_bytes);
        let entry_max = MAX_ARCHIVE_FILE_BYTES.min(remaining_budget);
        read_bounded_directory_file_into(&absolute_path, entry_max, &mut scratch)
            .map_err(map_directory_hash_size_error)?;
        total_hashed_bytes = total_hashed_bytes.saturating_add(scratch.len());
        if total_hashed_bytes > MAX_ARCHIVE_UNCOMPRESSED_BYTES {
            return Err(PluginError::InvalidArchive {
                reason: "plugin directory exceeds maximum total uncompressed size".into(),
            });
        }
        hasher.add_entry(&relative_path, &scratch);
    }
    Ok(hasher.finalize_hex())
}

/// Collects all runtime regular files under `canonical_root` sorted by normalized relative path.
fn collect_sorted_runtime_directory_files(
    canonical_root: &Path,
) -> Result<Vec<(String, PathBuf)>, PluginError> {
    let mut pending = vec![(String::new(), canonical_root.to_path_buf())];
    let mut collected = Vec::new();

    while let Some((prefix, current_directory)) = pending.pop() {
        scan_runtime_directory_level(&prefix, &current_directory, &mut pending, &mut collected)?;
    }

    collected.sort_unstable_by(|left, right| left.0.cmp(&right.0));
    Ok(collected)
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

/// Processes one directory entry during runtime tree traversal, skipping symlinks, hidden files,
/// `.nomp` archives, and excluded top-level development entries (both folders and regular files).
fn process_runtime_directory_entry(
    prefix: &str,
    entry: &DirEntry,
    pending: &mut Vec<(String, PathBuf)>,
    collected: &mut Vec<(String, PathBuf)>,
) -> Result<(), PluginError> {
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
        pending.push((relative, entry.path()));
        return Ok(());
    }
    if !file_type.is_file() || archive::has_nomp_extension(entry_name) {
        return Ok(());
    }
    if collected.len() >= MAX_ARCHIVE_ENTRIES {
        return Err(PluginError::InvalidArchive {
            reason: "plugin directory exceeds maximum runtime file count".into(),
        });
    }
    let _ = paths::validate_plugin_relative_path(&relative)?;
    collected.push((relative, entry.path()));
    Ok(())
}

/// Reads a validated directory file enforcing `max_bytes` both before and during streaming.
fn read_bounded_directory_file(path: &Path, max_bytes: usize) -> Result<Vec<u8>, PluginError> {
    let mut output = Vec::new();
    read_bounded_directory_file_into(path, max_bytes, &mut output)?;
    Ok(output)
}

/// Reads a validated regular non-symlink directory file into `output`, verifying post-open `is_file()`
/// and enforcing `max_bytes` via `Read::take(max_bytes + 1)`.
fn read_bounded_directory_file_into(
    path: &Path,
    max_bytes: usize,
    output: &mut Vec<u8>,
) -> Result<(), PluginError> {
    let link_metadata = fs::symlink_metadata(path)?;
    if link_metadata.file_type().is_symlink() || !link_metadata.is_file() {
        return Err(PluginError::InvalidRelativePath);
    }
    let declared_length = usize::try_from(link_metadata.len()).unwrap_or(usize::MAX);
    if declared_length > max_bytes {
        return Err(PluginError::AssetTooLarge {
            length: declared_length,
            max_length: max_bytes,
        });
    }

    let file = File::open(path)?;
    let open_metadata = file.metadata()?;
    if !open_metadata.is_file() {
        return Err(PluginError::InvalidRelativePath);
    }
    let open_length = usize::try_from(open_metadata.len()).unwrap_or(usize::MAX);
    if open_length > max_bytes {
        return Err(PluginError::AssetTooLarge {
            length: open_length,
            max_length: max_bytes,
        });
    }

    output.clear();
    if open_length > output.capacity() {
        output.reserve(open_length.saturating_sub(output.len()));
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

/// Seeks and reads at most `length` bytes starting at `start` from a validated non-symlink
/// directory file whose total size does not exceed `max_bytes`.
fn read_bounded_directory_file_range(
    path: &Path,
    start: u64,
    length: usize,
    max_bytes: usize,
) -> Result<Vec<u8>, PluginError> {
    let link_metadata = fs::symlink_metadata(path)?;
    if link_metadata.file_type().is_symlink() || !link_metadata.is_file() {
        return Err(PluginError::InvalidRelativePath);
    }
    let declared_length = usize::try_from(link_metadata.len()).unwrap_or(usize::MAX);
    if declared_length > max_bytes {
        return Err(PluginError::AssetTooLarge {
            length: declared_length,
            max_length: max_bytes,
        });
    }

    let mut file = File::open(path)?;
    let open_metadata = file.metadata()?;
    if !open_metadata.is_file() {
        return Err(PluginError::InvalidRelativePath);
    }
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
    file.seek(SeekFrom::Start(start))?;
    let mut output = Vec::with_capacity(to_read);
    let limit = u64::try_from(to_read).unwrap_or(u64::MAX);
    file.take(limit).read_to_end(&mut output)?;
    Ok(output)
}

/// Resolves `raw_relative_path` under `canonical_root`, walking every segment with `symlink_metadata`
/// to reject internal/escaping symlinks, hidden segments, excluded top dirs, `.nomp` files, and non-files.
fn resolve_contained_directory_file(
    canonical_root: &Path,
    raw_relative_path: &str,
) -> Result<PathBuf, PluginError> {
    let normalized = paths::validate_runtime_asset_path_str(raw_relative_path)?;

    let mut current = canonical_root.to_path_buf();
    let mut segments = normalized.split('/').peekable();
    while let Some(segment) = segments.next() {
        current.push(segment);
        verify_directory_path_segment(&current, segments.peek().is_none())?;
    }

    let canonical_target = fs::canonicalize(&current)?;
    if !canonical_target.starts_with(canonical_root) || !canonical_target.is_file() {
        return Err(PluginError::InvalidRelativePath);
    }
    Ok(canonical_target)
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
        process_runtime_directory_entry(prefix, &entry, pending, collected)?;
    }
    Ok(())
}

/// Verifies one walked path segment under a plugin root is non-symlink and matches its expected kind.
fn verify_directory_path_segment(path: &Path, is_final_segment: bool) -> Result<(), PluginError> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == ErrorKind::NotFound => {
            return Err(PluginError::AssetNotFound);
        }
        Err(error) => return Err(PluginError::Io(error)),
    };
    if metadata.file_type().is_symlink() {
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
    Ok(())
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
            .compute_asset_etag_and_size("ui/sample.js", Some("pkg-digest"), 1024)
            .expect("etag and size");
        assert_eq!(size, 16);
        assert_eq!(
            etag,
            source
                .compute_asset_etag("ui/sample.js", Some("pkg-digest"), 1024)
                .expect("etag")
        );

        assert_eq!(
            source
                .read_file_range("ui/sample.js", 4, 6, 1024)
                .expect("middle range"),
            b"456789"
        );
        assert_eq!(
            source
                .read_file_range("ui/sample.js", 12, 100, 1024)
                .expect("tail range"),
            b"cdef"
        );
        assert_eq!(
            source
                .read_file_range("ui/sample.js", 16, 4, 1024)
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
}
