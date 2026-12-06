// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Unpacked plugin directory hashing, bounded file reads, and unified [`PluginPackageSource`] backend.

use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use stratomicon_library::{
    CanonicalDigestHasher, PLUGIN_PACKAGE_EXCLUDED_TOP_DIRS, PLUGIN_PACKAGE_HASH_DOMAIN,
};

use crate::error::PluginError;
use crate::manifest::validate;
use crate::package::archive::{self, NompArchive, MAX_ARCHIVE_ENTRIES, MAX_ARCHIVE_FILE_BYTES};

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

/// Resolves `raw_relative_path` under `canonical_root`, rejecting missing files or symlink escapes.
fn resolve_contained_directory_file(
    canonical_root: &Path,
    raw_relative_path: &str,
) -> Result<PathBuf, PluginError> {
    let normalized = validate::normalize_plugin_relative_path(raw_relative_path)?;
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
        } else if file_type.is_file() && !archive::has_nomp_extension(name_str) {
            if collected.len() >= MAX_ARCHIVE_ENTRIES {
                return Err(PluginError::InvalidArchive {
                    reason: "plugin directory exceeds maximum runtime file count".into(),
                });
            }
            let normalized = validate::normalize_plugin_relative_path(&relative)?;
            collected.push((normalized, entry.path()));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::package::archive::PLUGIN_PACKAGE_MIME_TYPE;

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
