// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Bounded archive extraction staging sink and entry-path sanitizer shared by `.zip` and `.tar`
//! streaming extractors (`system_fs:write`).

use std::collections::{BTreeSet, HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;

use stratomicon_library::is_forbidden_control_or_bidi;

use crate::error::IpcError;

use super::shared::{
    check_not_cancelled, validate_single_segment, MapSystemFsIo, MAX_ARCHIVE_DEPTH,
    MAX_ARCHIVE_ENTRY_PATH_BYTES, STREAM_BUFFER_BYTES,
};

/// Maximum UTF-8 byte length permitted for any final extracted OS path.
const MAX_EXTRACTED_PATH_BYTES: usize = 4_096;

/// Outcome of validating and normalizing one raw relative archive entry path.
pub(super) enum NormalizedArchivePath {
    /// Validated relative archive path split into safe single-segment names.
    Entry {
        normalized: String,
        segments: Vec<String>,
    },
    /// Root directory marker (`.` or `./`), treated as a benign no-op.
    RootNoOp,
}

/// Summary of staged entries produced by an archive stream prior to destination publication.
pub(super) struct StagedExtractionSummary {
    pub(super) skipped_entries: usize,
    pub(super) staged_bytes: u64,
    pub(super) staged_dirs: usize,
    pub(super) staged_files: usize,
    pub(super) top_level_names: BTreeSet<String>,
}

/// Bounded staging sink shared by the ZIP and TAR streaming extractors.
pub(super) struct ExtractionStagingSink<'a> {
    cancel_flag: &'a AtomicBool,
    destination_prefix_bytes: usize,
    max_bytes: u64,
    max_entries: usize,
    scratch_buffer: Box<[u8]>,
    seen_dirs: HashMap<String, String>,
    seen_files: HashSet<String>,
    skipped_entries: usize,
    staged_bytes: u64,
    staged_dirs: usize,
    staged_files: usize,
    staging_root: PathBuf,
    top_level_names: BTreeSet<String>,
    total_entries: usize,
}

impl<'a> ExtractionStagingSink<'a> {
    /// Creates a bounded extraction sink writing into freshly created `staging_root`.
    pub(super) fn new(
        staging_root: PathBuf,
        destination_prefix_bytes: usize,
        max_entries: usize,
        max_bytes: u64,
        cancel_flag: &'a AtomicBool,
    ) -> Self {
        Self {
            cancel_flag,
            destination_prefix_bytes,
            max_bytes,
            max_entries,
            scratch_buffer: vec![0_u8; STREAM_BUFFER_BYTES].into_boxed_slice(),
            seen_dirs: HashMap::new(),
            seen_files: HashSet::new(),
            skipped_entries: 0,
            staged_bytes: 0,
            staged_dirs: 0,
            staged_files: 0,
            staging_root,
            top_level_names: BTreeSet::new(),
            total_entries: 0,
        }
    }

    /// Returns the shared cooperative cancellation flag.
    #[must_use]
    pub(super) const fn cancel_flag(&self) -> &'a AtomicBool {
        self.cancel_flag
    }

    /// Records a completed regular file write after payload streaming and verification succeed.
    pub(super) fn commit_file_bytes(&mut self, bytes_written: u64) -> Result<(), IpcError> {
        let updated_total = self
            .staged_bytes
            .checked_add(bytes_written)
            .ok_or(IpcError::SystemFsOperationFailed)?;
        if updated_total > self.max_bytes {
            return Err(IpcError::SystemFsOperationFailed);
        }
        self.staged_bytes = updated_total;
        self.staged_files = self.staged_files.saturating_add(1);
        Ok(())
    }

    /// Validates `raw_path`, creates implicit parent directories inside staging, and opens a new
    /// regular destination file via `create_new(true)`.
    pub(super) fn create_staged_file(&mut self, raw_path: &str) -> Result<File, IpcError> {
        check_not_cancelled(self.cancel_flag)?;
        let (normalized, segments) = match validate_archive_entry_path(raw_path, false)? {
            NormalizedArchivePath::Entry {
                normalized,
                segments,
            } => (normalized, segments),
            NormalizedArchivePath::RootNoOp => return Err(IpcError::SystemFsInvalidPath),
        };
        self.consume_entry_slot()?;
        self.check_path_budget(&normalized)?;

        let folded_file = archive_collision_key(&normalized);
        if self.seen_dirs.contains_key(&folded_file) || self.seen_files.contains(&folded_file) {
            return Err(IpcError::SystemFsConflict);
        }
        let parent_count = segments.len().saturating_sub(1);
        if parent_count > 0 {
            self.ensure_directory_chain(&segments[..parent_count])?;
        }
        if let Some(first_segment) = segments.first() {
            self.top_level_names.insert(first_segment.clone());
        }

        let target_path = join_segments(&self.staging_root, &segments);
        let file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&target_path)
            .map_sysfs_io()?;
        self.seen_files.insert(folded_file);
        Ok(file)
    }

    /// Consumes the sink and returns staged counts and top-level entry names for publication.
    #[must_use]
    pub(super) fn into_summary(self) -> StagedExtractionSummary {
        StagedExtractionSummary {
            skipped_entries: self.skipped_entries,
            staged_bytes: self.staged_bytes,
            staged_dirs: self.staged_dirs,
            staged_files: self.staged_files,
            top_level_names: self.top_level_names,
        }
    }

    /// Returns the maximum cumulative uncompressed byte cap.
    #[must_use]
    pub(super) const fn max_bytes(&self) -> u64 {
        self.max_bytes
    }

    /// Returns the maximum archive entry count cap.
    #[must_use]
    pub(super) const fn max_entries(&self) -> usize {
        self.max_entries
    }

    /// Validates `raw_path` and creates the directory chain inside staging without overwriting files.
    pub(super) fn record_directory(&mut self, raw_path: &str) -> Result<(), IpcError> {
        check_not_cancelled(self.cancel_flag)?;
        self.consume_entry_slot()?;
        let (normalized, segments) = match validate_archive_entry_path(raw_path, true)? {
            NormalizedArchivePath::Entry {
                normalized,
                segments,
            } => (normalized, segments),
            NormalizedArchivePath::RootNoOp => return Ok(()),
        };
        self.check_path_budget(&normalized)?;
        self.ensure_directory_chain(&segments)?;
        if let Some(first_segment) = segments.first() {
            self.top_level_names.insert(first_segment.clone());
        }
        Ok(())
    }

    /// Validates a skipped symlink, hardlink, or special entry against Zip-Slip and entry limits
    /// without materializing it on disk.
    pub(super) fn record_skipped_entry(&mut self, raw_path: &str) -> Result<(), IpcError> {
        check_not_cancelled(self.cancel_flag)?;
        let _ = validate_archive_entry_path(raw_path, true)?;
        self.consume_entry_slot()?;
        self.skipped_entries = self.skipped_entries.saturating_add(1);
        Ok(())
    }

    /// Returns remaining uncompressed extraction bytes allowed by the budget.
    #[must_use]
    pub(super) const fn remaining_byte_budget(&self) -> u64 {
        self.max_bytes.saturating_sub(self.staged_bytes)
    }

    /// Returns mutable access to the reusable 32 KiB streaming scratch buffer.
    pub(super) fn scratch_buffer_mut(&mut self) -> &mut [u8] {
        &mut self.scratch_buffer
    }

    /// Verifies that the final extracted OS path will stay within `MAX_EXTRACTED_PATH_BYTES`.
    fn check_path_budget(&self, normalized: &str) -> Result<(), IpcError> {
        let total_bytes = self
            .destination_prefix_bytes
            .saturating_add(1)
            .saturating_add(normalized.len());
        if total_bytes > MAX_EXTRACTED_PATH_BYTES {
            return Err(IpcError::SystemFsInvalidPath);
        }
        Ok(())
    }

    /// Increments the processed entry count and fails closed when `max_entries` is exceeded.
    fn consume_entry_slot(&mut self) -> Result<(), IpcError> {
        if self.total_entries >= self.max_entries {
            return Err(IpcError::SystemFsOperationFailed);
        }
        self.total_entries = self.total_entries.saturating_add(1);
        Ok(())
    }

    /// Ensures every directory prefix in `segments` exists inside `staging_root`, rejecting
    /// file-vs-directory and platform case-conflicting spellings.
    fn ensure_directory_chain(&mut self, segments: &[String]) -> Result<(), IpcError> {
        let mut relative_prefix = String::new();
        let mut current_path = self.staging_root.clone();

        for segment in segments {
            if !relative_prefix.is_empty() {
                relative_prefix.push('/');
            }
            relative_prefix.push_str(segment);
            current_path.push(segment);

            let folded = archive_collision_key(&relative_prefix);
            if self.seen_files.contains(&folded) {
                return Err(IpcError::SystemFsConflict);
            }
            if let Some(existing_spelling) = self.seen_dirs.get(&folded) {
                if existing_spelling != &relative_prefix {
                    return Err(IpcError::SystemFsConflict);
                }
                continue;
            }
            fs::create_dir(&current_path).map_sysfs_io()?;
            self.seen_dirs.insert(folded, relative_prefix.clone());
            self.staged_dirs = self.staged_dirs.saturating_add(1);
        }
        Ok(())
    }
}

/// Validates and normalizes one raw relative archive entry path against Zip-Slip, separators,
/// control/BiDi characters, Windows reserved names, and nesting depth limits.
pub(super) fn validate_archive_entry_path(
    raw_path: &str,
    allow_trailing_slash: bool,
) -> Result<NormalizedArchivePath, IpcError> {
    if raw_path.is_empty()
        || raw_path.len() > MAX_ARCHIVE_ENTRY_PATH_BYTES
        || raw_path.contains('\0')
        || raw_path.contains('\\')
        || raw_path.chars().any(is_forbidden_control_or_bidi)
    {
        return Err(IpcError::SystemFsInvalidPath);
    }

    let trimmed = if allow_trailing_slash {
        raw_path.trim_end_matches('/')
    } else {
        if raw_path.ends_with('/') {
            return Err(IpcError::SystemFsInvalidPath);
        }
        raw_path
    };

    let mut stripped = trimmed;
    while let Some(rest) = stripped.strip_prefix("./") {
        stripped = rest;
    }
    if stripped.is_empty() || stripped == "." {
        return if allow_trailing_slash {
            Ok(NormalizedArchivePath::RootNoOp)
        } else {
            Err(IpcError::SystemFsInvalidPath)
        };
    }
    if stripped.starts_with('/') {
        return Err(IpcError::SystemFsInvalidPath);
    }

    let mut segments = Vec::new();
    for segment in stripped.split('/') {
        if segments.len() >= MAX_ARCHIVE_DEPTH {
            return Err(IpcError::SystemFsInvalidPath);
        }
        let valid = validate_single_segment(segment)?;
        segments.push(valid.to_owned());
    }
    if segments.is_empty() {
        return Err(IpcError::SystemFsInvalidPath);
    }

    Ok(NormalizedArchivePath::Entry {
        normalized: segments.join("/"),
        segments,
    })
}

/// Normalizes an archive entry path for in-archive duplicate detection (case-folded on Windows).
fn archive_collision_key(normalized: &str) -> String {
    #[cfg(windows)]
    {
        normalized.to_lowercase()
    }
    #[cfg(not(windows))]
    {
        normalized.to_owned()
    }
}

/// Joins validated single-segment names onto `root`.
fn join_segments(root: &Path, segments: &[String]) -> PathBuf {
    let mut joined = root.to_path_buf();
    for segment in segments {
        joined.push(segment);
    }
    joined
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validate_archive_entry_path_rejects_zip_slip_separators_and_depth_overflow() {
        for bad_path in [
            "",
            "/etc/passwd",
            "../escape.txt",
            "a/../../escape.txt",
            "a/./b.txt",
            "a//b.txt",
            r"a\b.txt",
            r"..\escape.txt",
            "dir/has\0nul.txt",
            "dir/has\u{202E}bidi.txt",
            "dir/has\nnewline.txt",
        ] {
            assert!(
                matches!(
                    validate_archive_entry_path(bad_path, true),
                    Err(IpcError::SystemFsInvalidPath)
                ),
                "expected SystemFsInvalidPath for `{bad_path:?}`"
            );
        }

        for file_invalid in [".", "./", "folder/"] {
            assert!(matches!(
                validate_archive_entry_path(file_invalid, false),
                Err(IpcError::SystemFsInvalidPath)
            ));
        }

        assert!(matches!(
            validate_archive_entry_path("./", true),
            Ok(NormalizedArchivePath::RootNoOp)
        ));
        assert!(matches!(
            validate_archive_entry_path(".", true),
            Ok(NormalizedArchivePath::RootNoOp)
        ));
        match validate_archive_entry_path("./nested/file.txt", false) {
            Ok(NormalizedArchivePath::Entry {
                normalized,
                segments,
            }) => {
                assert_eq!(normalized, "nested/file.txt");
                assert_eq!(segments, vec!["nested", "file.txt"]);
            }
            _ => assert_eq!("unexpected", "normalized entry"),
        }

        let exact_depth = vec!["d"; MAX_ARCHIVE_DEPTH].join("/");
        assert!(validate_archive_entry_path(&exact_depth, false).is_ok());
        let too_deep = vec!["d"; MAX_ARCHIVE_DEPTH + 1].join("/");
        assert!(matches!(
            validate_archive_entry_path(&too_deep, false),
            Err(IpcError::SystemFsInvalidPath)
        ));
    }

    #[test]
    fn root_noop_directory_entries_consume_entry_budget_against_dos() {
        let cancel = AtomicBool::new(false);
        let mut sink =
            ExtractionStagingSink::new(PathBuf::from("/tmp/unused"), 16, 3, 1024, &cancel);
        for _ in 0..3 {
            sink.record_directory("./")
                .expect("root no-op within budget must succeed");
        }
        assert!(
            matches!(
                sink.record_directory("./"),
                Err(IpcError::SystemFsOperationFailed)
            ),
            "repeated `./` root no-op entries must not bypass max_entries"
        );
    }
}
