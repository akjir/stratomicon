// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Case-folding path collision tracker shared by unpacked plugin directory scans, `.nomp` archive
//! writers, and `.nomp` ZIP Central Directory validation.

use std::collections::{HashMap, HashSet};

use crate::error::PluginError;

/// Tracks ASCII case-folded regular file paths, optional explicit directory entries, and canonical
/// ancestor directory spellings to block duplicate, file-vs-directory, and case-conflicting paths.
pub(crate) struct PathCollisionTracker {
    explicit_lowercase_dirs: Option<HashSet<String>>,
    lowercase_dirs: HashMap<String, String>,
    lowercase_files: HashSet<String>,
    subject: &'static str,
}

impl PathCollisionTracker {
    /// Creates a collision tracker pre-sized for `entry_count` `.nomp` Central Directory entries,
    /// rejecting duplicate explicit directory entries in addition to file and casing collisions.
    #[must_use]
    pub(crate) fn for_archive(entry_count: usize) -> Self {
        Self {
            explicit_lowercase_dirs: Some(HashSet::new()),
            lowercase_dirs: HashMap::new(),
            lowercase_files: HashSet::with_capacity(entry_count),
            subject: "archive",
        }
    }

    /// Creates a collision tracker for unpacked plugin directory traversal and `.nomp` packing.
    #[must_use]
    pub(crate) fn for_directory() -> Self {
        Self {
            explicit_lowercase_dirs: None,
            lowercase_dirs: HashMap::new(),
            lowercase_files: HashSet::new(),
            subject: "plugin directory",
        }
    }

    /// Records a directory path (without trailing `/`), rejecting duplicate explicit directory
    /// markers (in archive mode), file collisions, and case-conflicting directory spellings.
    pub(crate) fn record_directory(&mut self, relative_path: &str) -> Result<(), PluginError> {
        let folded = relative_path.to_ascii_lowercase();
        if let Some(explicit_dirs) = self.explicit_lowercase_dirs.as_mut() {
            if self.lowercase_files.contains(&folded) || !explicit_dirs.insert(folded.clone()) {
                return Err(PluginError::InvalidArchive {
                    reason: format!(
                        "{} contains duplicate or conflicting directory entry paths",
                        self.subject
                    ),
                });
            }
            self.record_ancestor_directories(relative_path, &folded)?;
            return self.record_directory_spelling(relative_path, &folded);
        }
        if self.lowercase_files.contains(&folded) {
            return Err(PluginError::InvalidArchive {
                reason: format!(
                    "{} contains conflicting file and directory paths",
                    self.subject
                ),
            });
        }
        self.record_directory_spelling(relative_path, &folded)
    }

    /// Records a normalized regular file path and all implicit ancestor directories, rejecting
    /// case-folded duplicates, file-vs-directory collisions, and case-conflicting parent spellings.
    pub(crate) fn record_file(&mut self, relative_path: &str) -> Result<(), PluginError> {
        let folded = relative_path.to_ascii_lowercase();
        if self.lowercase_dirs.contains_key(&folded) || !self.lowercase_files.insert(folded.clone())
        {
            return Err(PluginError::InvalidArchive {
                reason: format!(
                    "{} contains duplicate or case-colliding entry paths",
                    self.subject
                ),
            });
        }
        self.record_ancestor_directories(relative_path, &folded)
    }

    /// Inserts every `/`-delimited ancestor prefix of `original_path` into `lowercase_dirs` after
    /// verifying no ancestor collides with an already recorded file or differently cased directory.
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
                return Err(PluginError::InvalidRelativePath);
            };
            let Some(original_ancestor) = original_path.get(..index) else {
                return Err(PluginError::InvalidRelativePath);
            };
            if self.lowercase_files.contains(folded_ancestor) {
                return Err(PluginError::InvalidArchive {
                    reason: format!(
                        "{} contains conflicting file and directory paths",
                        self.subject
                    ),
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
                    reason: format!("{} contains case-conflicting directory paths", self.subject),
                });
            }
            return Ok(());
        }
        self.lowercase_dirs
            .insert(folded_dir.to_owned(), original_dir.to_owned());
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn archive_tracker_rejects_duplicate_explicit_dirs_and_ancestor_file_collisions() {
        let mut tracker = PathCollisionTracker::for_archive(8);
        tracker.record_directory("ui").expect("first explicit dir");
        assert!(matches!(
            tracker.record_directory("ui"),
            Err(PluginError::InvalidArchive { .. })
        ));
        tracker.record_file("assets/logo.png").expect("file");
        assert!(matches!(
            tracker.record_directory("assets/logo.png/sub"),
            Err(PluginError::InvalidArchive { .. })
        ));
        assert!(matches!(
            tracker.record_file("ASSETS/other.png"),
            Err(PluginError::InvalidArchive { .. })
        ));
    }
}
