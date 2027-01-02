// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Internal document and vault-file service ([`DocumentService`]) handling read-only loading,
//! validation, file dispatch, off-lock file handles ([`ResolvedVaultFileHandle`]), and routing
//! every vault content mutation strictly through [`MutationCoordinator`].

use std::fs::{self, File, Metadata};
use std::io::{Error as IoError, ErrorKind};
#[cfg(any(target_os = "linux", target_os = "android"))]
use std::os::fd::AsRawFd;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;

use stratomicon_library::nom_base::FileNode;
use stratomicon_library::{
    encode_base64, if_none_match_matches, mime_type_for_path, parse_single_byte_range,
    ByteRangeResult, MediaProbeReport, PathExclusionSet, MAX_HTTP_RANGE_CHUNK_BYTES,
};
use stratomicon_plugin::{
    FileDispatchResult, PluginRegistry, ResolvedSyncRules, MAX_RAW_TEXT_FILE_BYTES,
};
use stratomicon_ruleset::{validate, CompiledRegistry};

use crate::error::CoreError;
use crate::events::{
    EventBus, ExternalFileReconcileOutcome, ExternalVaultChangeBatch, ExternalVaultReconcileReport,
};
#[cfg(windows)]
use crate::fs_util::open_pinned_non_reparse_directory;
use crate::fs_util::{
    canonicalize_contained_regular_file_retrying, format_weak_etag_from_metadata,
    hash_opened_regular_file_bounded, is_symlink_or_reparse_point,
    open_regular_file_nofollow_checked, pause_between_concurrent_rename_retries,
    read_opened_regular_file_bounded, read_opened_regular_file_range, retry_windows_transient_io,
    DirectoryIdentity, OpenRegularFileOutcome, MAX_CONCURRENT_RENAME_OPEN_ATTEMPTS,
};
use crate::history::{HistoryRestoreRequest, HistoryRestoreResult};
use crate::logging::LogStore;
use crate::mutation::{
    assemble_entity_detail, assemble_entity_detail_degraded, collect_ruleset_authoring_errors,
    validate_layer1_for_path, MutationCoordinator, MutationOrigin, PatchExecutionOptions,
};
use crate::nom::{
    CreateEntityRequest, EntityDetail, EntityMutationResult, EntityPatchKind, IndexStats,
    RawNomSaveResult, RawNomValidation,
};
use crate::revision::Revision;
use crate::runtime::{RelativeNomPath, RelativeVaultPath};
use crate::settings::{NomFormatOptions, SettingsService, FILE_HANDLER_EXTERNAL};
use crate::storage::files::{
    extract_file_name, extract_folder_path, is_strictly_contained_non_hidden_path,
    probe_opened_media_file, CopiedFolder, DeletedFolder, FileStore, MovedVaultFile,
    OpenedVaultFile, RawTextFileDetail, RenamedFolder, VaultBinaryFile, VaultFileEntry,
    MAX_VAULT_BINARY_BYTES,
};
use crate::storage::vault::OpenVault;

/// Result of a single-fd conditional vault file read (`304`, `416`, `206`, or `200`).
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum ConditionalFileRead {
    /// Complete regular file payload (`200 OK`) consistent with `etag`.
    Full {
        /// Exact bytes read from the opened regular file descriptor.
        body: Vec<u8>,
        /// Weak HTTP `ETag` validator derived from the same file descriptor metadata.
        etag: String,
    },
    /// Client validator matched without reading file bytes (`304 Not Modified`).
    NotModified {
        /// Matching weak HTTP `ETag` validator derived from the opened file descriptor metadata.
        etag: String,
    },
    /// Bounded byte slice (`206 Partial Content`) consistent with `etag` and `total_size`.
    Partial {
        /// Slice bytes read from the opened regular file descriptor.
        body: Vec<u8>,
        /// Inclusive zero-based byte end offset.
        end: u64,
        /// Weak HTTP `ETag` validator derived from the same file descriptor metadata.
        etag: String,
        /// Inclusive zero-based byte start offset.
        start: u64,
        /// Exact total file size derived from the same file descriptor metadata.
        total_size: u64,
    },
    /// Requested byte range fell outside the file size (`416 Range Not Satisfiable`).
    RangeNotSatisfiable {
        /// Exact total file size derived from the opened file descriptor metadata.
        total_size: u64,
    },
}

/// Self-contained validated handle to an existing regular vault file for off-lock reads.
#[derive(Clone, Debug)]
pub struct ResolvedVaultFileHandle {
    canonical_path: PathBuf,
    canonical_root: PathBuf,
    content_type: &'static str,
    exclusions: Arc<PathExclusionSet>,
    file_name: String,
    relative_path: String,
}

impl ResolvedVaultFileHandle {
    /// Resolves and verifies a self-contained handle to an existing regular vault file from `files`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the path is unsafe or the file is missing/symlinked.
    pub(crate) fn resolve_from_files(
        files: &FileStore,
        relative_path: &str,
    ) -> Result<Self, CoreError> {
        let validated = RelativeVaultPath::parse(relative_path)?;
        let canonical_path = files.resolve_contained_file(&validated)?;
        Ok(Self {
            canonical_path,
            canonical_root: files.canonical_root().to_path_buf(),
            content_type: mime_type_for_path(validated.as_str()),
            exclusions: files.exclusions_arc(),
            file_name: extract_file_name(validated.as_str()),
            relative_path: validated.as_str().to_owned(),
        })
    }

    /// Returns the validated canonical on-disk path of the vault file.
    #[must_use]
    pub fn canonical_path(&self) -> &Path {
        self.canonical_path.as_path()
    }

    /// Computes the canonical SHA-256 [`Revision`] by streaming file bytes in `8 KiB` chunks
    /// off-lock while re-verifying ancestor containment and enforcing [`MAX_VAULT_BINARY_BYTES`].
    ///
    /// Returns `Ok(None)` when the file was removed before hashing.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the file or any ancestor is symlinked, escapes containment,
    /// exceeds bounds, or fails I/O.
    pub fn compute_bounded_revision(&self) -> Result<Option<Revision>, CoreError> {
        let (mut file, open_metadata) = match self.open_contained_regular_file() {
            Ok(opened) => opened,
            Err(CoreError::FileNotFound) => return Ok(None),
            Err(error) => return Err(error),
        };
        hash_opened_regular_file_bounded(
            &mut file,
            &open_metadata,
            MAX_VAULT_BINARY_BYTES,
            |length, max_length| CoreError::BinaryFileTooLarge { length, max_length },
        )
        .map(Some)
    }

    /// Returns the inferred static MIME content type for this vault file.
    #[must_use]
    pub const fn content_type(&self) -> &'static str {
        self.content_type
    }

    /// Returns the base file name segment for this vault file.
    #[must_use]
    pub fn file_name(&self) -> &str {
        self.file_name.as_str()
    }

    /// Opens the contained regular vault file off-lock with platform no-follow/non-blocking flags,
    /// file-identity pinning, exclusion verification, and full pre-open + post-open ancestor
    /// containment checks.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::PathExcluded`] when excluded, [`CoreError::FileNotFound`] when missing,
    /// [`CoreError::InvalidRelativeVaultPath`] when the file or any ancestor is symlinked,
    /// non-regular, or escapes vault containment, or [`CoreError::Io`] on underlying I/O failure.
    pub fn open_verified_file(&self) -> Result<(File, Metadata), CoreError> {
        self.open_contained_regular_file()
    }

    /// Probes container, video/audio codec, and image header metadata off-lock in bounded `O(1)`
    /// memory without enforcing [`MAX_VAULT_BINARY_BYTES`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the file or any ancestor is excluded, missing, symlinked,
    /// escapes vault containment, or fails I/O.
    pub fn probe_media(&self) -> Result<MediaProbeReport, CoreError> {
        let (mut file, open_metadata) = self.open_contained_regular_file()?;
        probe_opened_media_file(
            &mut file,
            open_metadata.len(),
            &self.file_name,
            self.content_type,
        )
    }

    /// Reads the bounded file bytes and encodes them as Base64 off-lock.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the file is missing, symlinked, exceeds bounds, or fails I/O.
    pub fn read_base64(&self) -> Result<VaultBinaryFile, CoreError> {
        let bytes = self.read_bounded_bytes()?;
        let revision = Revision::from_bytes(&bytes).into_string();
        let size_bytes = u64::try_from(bytes.len()).unwrap_or(u64::MAX);
        Ok(VaultBinaryFile {
            bytes_base64: encode_base64(&bytes),
            file_name: self.file_name.clone(),
            mime_type: self.content_type.to_owned(),
            relative_path: self.relative_path.clone(),
            revision,
            size_bytes,
        })
    }

    /// Reads the bounded raw file bytes off-lock while re-verifying ancestor containment and
    /// enforcing [`MAX_VAULT_BINARY_BYTES`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the file or any ancestor is missing, symlinked, escapes
    /// containment, exceeds bounds, or fails I/O.
    pub fn read_bounded_bytes(&self) -> Result<Vec<u8>, CoreError> {
        let (file, open_metadata) = self.open_contained_regular_file()?;
        read_opened_regular_file_bounded(
            file,
            &open_metadata,
            MAX_VAULT_BINARY_BYTES,
            |length, max_length| CoreError::BinaryFileTooLarge { length, max_length },
        )
    }

    /// Evaluates `If-None-Match`, `Range`, and full `GET` off-lock against a single opened regular
    /// file descriptor so `ETag`, `total_size`, and body bytes always describe the same file version.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the file or any ancestor is missing, symlinked, escapes
    /// containment, exceeds bounds on a full read, or fails I/O.
    pub fn read_conditional(
        &self,
        if_none_match: Option<&str>,
        range_header: Option<&str>,
    ) -> Result<ConditionalFileRead, CoreError> {
        let (mut file, open_metadata) = self.open_contained_regular_file()?;
        let (etag, total_size) = format_weak_etag_from_metadata(&open_metadata);
        if if_none_match_matches(if_none_match, &etag) {
            return Ok(ConditionalFileRead::NotModified { etag });
        }

        if let Some(raw_range) = range_header {
            let max_chunk = u64::try_from(MAX_HTTP_RANGE_CHUNK_BYTES).unwrap_or(2 * 1024 * 1024);
            match parse_single_byte_range(raw_range, total_size, max_chunk) {
                ByteRangeResult::Ignore => {}
                ByteRangeResult::Unsatisfiable => {
                    return Ok(ConditionalFileRead::RangeNotSatisfiable { total_size });
                }
                ByteRangeResult::Satisfied { end, start } => {
                    let expected_len = usize::try_from(end.saturating_sub(start).saturating_add(1))
                        .unwrap_or(MAX_HTTP_RANGE_CHUNK_BYTES);
                    if expected_len > MAX_VAULT_BINARY_BYTES {
                        return Err(CoreError::BinaryFileTooLarge {
                            length: expected_len,
                            max_length: MAX_VAULT_BINARY_BYTES,
                        });
                    }
                    let body = read_opened_regular_file_range(&mut file, start, expected_len)?;
                    if body.is_empty() {
                        let actual_size = file.metadata().map_or(total_size, |meta| meta.len());
                        return Ok(ConditionalFileRead::RangeNotSatisfiable {
                            total_size: actual_size,
                        });
                    }
                    let actual_end = start
                        .saturating_add(u64::try_from(body.len()).unwrap_or(1).saturating_sub(1));
                    return Ok(ConditionalFileRead::Partial {
                        body,
                        end: actual_end,
                        etag,
                        start,
                        total_size,
                    });
                }
            }
        }

        let body = read_opened_regular_file_bounded(
            file,
            &open_metadata,
            MAX_VAULT_BINARY_BYTES,
            |length, max_length| CoreError::BinaryFileTooLarge { length, max_length },
        )?;
        Ok(ConditionalFileRead::Full { body, etag })
    }

    /// Reads at most `length` bytes (capped at [`MAX_VAULT_BINARY_BYTES`]) starting at `start`
    /// from this regular vault file off-lock while re-verifying ancestor containment.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::BinaryFileTooLarge`] when `length` exceeds [`MAX_VAULT_BINARY_BYTES`],
    /// or [`CoreError`] when the file or any ancestor is missing, symlinked, escapes containment,
    /// or seeking/reading fails.
    pub fn read_range(&self, start: u64, length: usize) -> Result<Vec<u8>, CoreError> {
        if length > MAX_VAULT_BINARY_BYTES {
            return Err(CoreError::BinaryFileTooLarge {
                length,
                max_length: MAX_VAULT_BINARY_BYTES,
            });
        }
        let (mut file, _) = self.open_contained_regular_file()?;
        read_opened_regular_file_range(&mut file, start, length)
    }

    /// Returns the normalized vault-relative path of this file.
    #[must_use]
    pub fn relative_path(&self) -> &str {
        self.relative_path.as_str()
    }

    /// Computes a lightweight weak HTTP `ETag` validator and total byte size after verifying
    /// vault exclusions and confirming every ancestor directory and leaf segment remain
    /// non-symlinked inside the vault root.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::PathExcluded`] when excluded, or [`CoreError`] when the file or any
    /// ancestor is missing, symlinked, escapes containment, or is unreadable.
    pub fn stat_etag(&self) -> Result<(String, u64), CoreError> {
        if self.exclusions.is_file_excluded(&self.relative_path) {
            return Err(CoreError::PathExcluded);
        }
        let (canonical_target, metadata) = self.verify_contained_path_with_metadata()?;
        if let Some(canonical_relative) =
            canonical_relative_for_exclusion(&self.canonical_root, &canonical_target)
        {
            if self.exclusions.is_file_excluded(&canonical_relative) {
                return Err(CoreError::PathExcluded);
            }
        }
        Ok(format_weak_etag_from_metadata(&metadata))
    }

    /// Opens the contained regular file once with no-follow flags, `(dev, ino)` pinning, ancestor
    /// directory identity pinning (plus non-deletable Windows directory handles), Linux/Android
    /// `/proc/self/fd/<fd>` kernel dentry verification, exclusion verification, and pre-open +
    /// post-open ancestor containment checks, retrying briefly only when a concurrent atomic save
    /// swaps one contained regular file for another.
    fn open_contained_regular_file(&self) -> Result<(File, Metadata), CoreError> {
        if self.exclusions.is_file_excluded(&self.relative_path) {
            return Err(CoreError::PathExcluded);
        }
        let pinned = self.verify_parent_and_pin_ancestors()?;
        for attempt in 0..MAX_CONCURRENT_RENAME_OPEN_ATTEMPTS {
            verify_directory_identities(&pinned.directory_identities)?;
            let link_metadata =
                match retry_windows_transient_io(|| fs::symlink_metadata(&pinned.target_path)) {
                    Ok(metadata) => metadata,
                    Err(error) if error.kind() == ErrorKind::NotFound => {
                        return Err(CoreError::FileNotFound);
                    }
                    Err(error) => return Err(CoreError::Io(error)),
                };
            if is_symlink_or_reparse_point(&link_metadata) || !link_metadata.file_type().is_file() {
                return Err(CoreError::InvalidRelativeVaultPath);
            }
            match open_regular_file_nofollow_checked(&pinned.target_path, &link_metadata) {
                Ok(OpenRegularFileOutcome::Opened(file, open_metadata)) => {
                    #[cfg(any(target_os = "linux", target_os = "android"))]
                    match check_opened_fd_contained(
                        &file,
                        &self.canonical_root,
                        &pinned.target_path,
                    ) {
                        OpenedFdContainment::Contained => {}
                        OpenedFdContainment::UnlinkedAtTarget => {
                            if attempt + 1 < MAX_CONCURRENT_RENAME_OPEN_ATTEMPTS {
                                pause_between_concurrent_rename_retries(attempt);
                            }
                            continue;
                        }
                        OpenedFdContainment::Escaped => {
                            return Err(CoreError::InvalidRelativeVaultPath);
                        }
                    }
                    verify_directory_identities(&pinned.directory_identities)?;
                    self.verify_ancestors_still_contained()?;
                    #[cfg(windows)]
                    drop(pinned.pinned_directories);
                    return Ok((file, open_metadata));
                }
                Ok(OpenRegularFileOutcome::IdentityChanged) => {
                    if attempt + 1 < MAX_CONCURRENT_RENAME_OPEN_ATTEMPTS {
                        pause_between_concurrent_rename_retries(attempt);
                    }
                }
                Err(CoreError::Io(error)) if error.kind() == ErrorKind::NotFound => {
                    return Err(CoreError::FileNotFound);
                }
                Err(CoreError::Io(error)) if error.kind() == ErrorKind::InvalidInput => {
                    return Err(CoreError::InvalidRelativeVaultPath);
                }
                Err(error) => return Err(error),
            }
        }
        Err(CoreError::Io(IoError::new(
            ErrorKind::InvalidInput,
            "Target path must be a regular non-symlink file.",
        )))
    }

    /// Re-verifies after open that every ancestor segment beneath `canonical_root` remains a real
    /// non-symlink directory contained inside `canonical_root`.
    fn verify_ancestors_still_contained(&self) -> Result<(), CoreError> {
        let mut current = self.canonical_root.clone();
        let mut segments = self.relative_path.split('/').peekable();
        while let Some(segment) = segments.next() {
            if segments.peek().is_none() {
                break;
            }
            current.push(segment);
            let metadata = match retry_windows_transient_io(|| fs::symlink_metadata(&current)) {
                Ok(metadata) => metadata,
                Err(error) if error.kind() == ErrorKind::NotFound => {
                    return Err(CoreError::InvalidRelativeVaultPath);
                }
                Err(error) => return Err(CoreError::Io(error)),
            };
            if is_symlink_or_reparse_point(&metadata) || !metadata.is_dir() {
                return Err(CoreError::InvalidRelativeVaultPath);
            }
        }
        if current != self.canonical_root {
            let canonical_parent = retry_windows_transient_io(|| fs::canonicalize(&current))?;
            if !is_strictly_contained_non_hidden_path(&self.canonical_root, &canonical_parent)
                || !canonical_parent.is_dir()
            {
                return Err(CoreError::InvalidRelativeVaultPath);
            }
        }
        Ok(())
    }

    /// Walks every segment beneath `canonical_root`, rejecting symlinked/reparse-point ancestors
    /// or leaves and verifying canonical containment before returning `(canonical_target, leaf_meta)`.
    fn verify_contained_path_with_metadata(&self) -> Result<(PathBuf, Metadata), CoreError> {
        let mut current = self.canonical_root.clone();
        let mut segments = self.relative_path.split('/').peekable();
        let mut leaf_seen = false;

        while let Some(segment) = segments.next() {
            current.push(segment);
            if segments.peek().is_none() {
                leaf_seen = true;
                break;
            }
            let metadata = match retry_windows_transient_io(|| fs::symlink_metadata(&current)) {
                Ok(metadata) => metadata,
                Err(error) if error.kind() == ErrorKind::NotFound => {
                    return Err(CoreError::FileNotFound);
                }
                Err(error) => return Err(CoreError::Io(error)),
            };
            if is_symlink_or_reparse_point(&metadata) || !metadata.is_dir() {
                return Err(CoreError::InvalidRelativeVaultPath);
            }
        }

        if !leaf_seen {
            return Err(CoreError::InvalidRelativeVaultPath);
        }
        canonicalize_contained_regular_file_retrying(&current, |canonical| {
            is_strictly_contained_non_hidden_path(&self.canonical_root, canonical)
        })
    }

    /// Walks, pins, and canonicalizes parent directories beneath `canonical_root` and returns the
    /// contained target leaf path together with pinned ancestor directory identities (and non-deletable
    /// Windows handles) before calling `symlink_metadata` + `open` back-to-back.
    fn verify_parent_and_pin_ancestors(&self) -> Result<PinnedVaultAncestors, CoreError> {
        let root_metadata =
            match retry_windows_transient_io(|| fs::symlink_metadata(&self.canonical_root)) {
                Ok(metadata) => metadata,
                Err(error) if error.kind() == ErrorKind::NotFound => {
                    return Err(CoreError::FileNotFound);
                }
                Err(error) => return Err(CoreError::Io(error)),
            };
        if is_symlink_or_reparse_point(&root_metadata) || !root_metadata.is_dir() {
            return Err(CoreError::InvalidRelativeVaultPath);
        }

        let mut directory_identities = vec![(
            self.canonical_root.clone(),
            DirectoryIdentity::from_metadata(&root_metadata),
        )];
        #[cfg(windows)]
        let mut pinned_directories = vec![open_pinned_non_reparse_directory(&self.canonical_root)?];

        let mut current = self.canonical_root.clone();
        let mut segments = self.relative_path.split('/').peekable();
        let mut leaf_segment: Option<&str> = None;
        while let Some(segment) = segments.next() {
            if segments.peek().is_none() {
                leaf_segment = Some(segment);
                break;
            }
            current.push(segment);
            let metadata = match retry_windows_transient_io(|| fs::symlink_metadata(&current)) {
                Ok(metadata) => metadata,
                Err(error) if error.kind() == ErrorKind::NotFound => {
                    return Err(CoreError::FileNotFound);
                }
                Err(error) => return Err(CoreError::Io(error)),
            };
            if is_symlink_or_reparse_point(&metadata) || !metadata.is_dir() {
                return Err(CoreError::InvalidRelativeVaultPath);
            }
            #[cfg(windows)]
            pinned_directories.push(open_pinned_non_reparse_directory(&current)?);
            directory_identities
                .push((current.clone(), DirectoryIdentity::from_metadata(&metadata)));
        }
        let Some(leaf_name) = leaf_segment else {
            return Err(CoreError::InvalidRelativeVaultPath);
        };
        let canonical_parent = if current == self.canonical_root {
            self.canonical_root.clone()
        } else {
            let resolved_parent = match retry_windows_transient_io(|| fs::canonicalize(&current)) {
                Ok(path) => path,
                Err(error) if error.kind() == ErrorKind::NotFound => {
                    return Err(CoreError::FileNotFound);
                }
                Err(error) => return Err(CoreError::Io(error)),
            };
            if !is_strictly_contained_non_hidden_path(&self.canonical_root, &resolved_parent)
                || !resolved_parent.is_dir()
            {
                return Err(CoreError::InvalidRelativeVaultPath);
            }
            resolved_parent
        };
        let target_path = canonical_parent.join(leaf_name);
        if !is_strictly_contained_non_hidden_path(&self.canonical_root, &target_path) {
            return Err(CoreError::InvalidRelativeVaultPath);
        }
        if let Some(canonical_relative) =
            canonical_relative_for_exclusion(&self.canonical_root, &target_path)
        {
            if self.exclusions.is_file_excluded(&canonical_relative) {
                return Err(CoreError::PathExcluded);
            }
        }
        Ok(PinnedVaultAncestors {
            directory_identities,
            #[cfg(windows)]
            pinned_directories,
            target_path,
        })
    }
}

/// Pinned ancestor directory identities (and non-deletable Windows directory handles) held across
/// a contained regular-file open inside [`ResolvedVaultFileHandle`].
struct PinnedVaultAncestors {
    directory_identities: Vec<(PathBuf, DirectoryIdentity)>,
    #[cfg(windows)]
    pinned_directories: Vec<File>,
    target_path: PathBuf,
}

/// Outcome of verifying `/proc/self/fd/<fd>` dentry containment on Linux and Android.
#[cfg(any(target_os = "linux", target_os = "android"))]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum OpenedFdContainment {
    /// Opened descriptor resolves strictly to `expected_target` inside `canonical_root`.
    Contained,
    /// Opened descriptor points outside `canonical_root` or disagrees with `expected_target`.
    Escaped,
    /// Opened descriptor resolved to `expected_target` inside `canonical_root`, then was unlinked
    /// (for example by a concurrent atomic temp-file rename) and should be retried boundedly.
    UnlinkedAtTarget,
}

/// Formats a normalized `/`-delimited vault-relative path from `canonical_target` beneath
/// `canonical_root` for exclusion checks.
fn canonical_relative_for_exclusion(
    canonical_root: &Path,
    canonical_target: &Path,
) -> Option<String> {
    let stripped = canonical_target.strip_prefix(canonical_root).ok()?;
    let segments: Option<Vec<&str>> = stripped
        .components()
        .map(|component| match component {
            Component::Normal(segment) => segment.to_str(),
            _ => None,
        })
        .collect();
    let parts = segments.filter(|entries| !entries.is_empty())?;
    Some(parts.join("/"))
}

/// On Linux and Android, queries `/proc/self/fd/<fd>` for the already-opened file descriptor and
/// verifies that its kernel-resolved dentry path strictly resides inside `canonical_root` and
/// matches `expected_target`, distinguishing a concurrent atomic rename (`"<expected> (deleted)"`)
/// from an ancestor symlink swap-and-restore escape.
#[cfg(any(target_os = "linux", target_os = "android"))]
fn check_opened_fd_contained(
    file: &File,
    canonical_root: &Path,
    expected_target: &Path,
) -> OpenedFdContainment {
    let fd_link = PathBuf::from(format!("/proc/self/fd/{}", file.as_raw_fd()));
    let Ok(fd_path) = fs::read_link(&fd_link) else {
        return OpenedFdContainment::Escaped;
    };
    let fd_bytes = fd_path.as_os_str().as_encoded_bytes();
    let expected_bytes = expected_target.as_os_str().as_encoded_bytes();
    if fd_bytes == expected_bytes {
        if fd_path.starts_with(canonical_root) && fd_path != canonical_root {
            return OpenedFdContainment::Contained;
        }
        return OpenedFdContainment::Escaped;
    }
    if let Some(live_prefix) = fd_bytes.strip_suffix(b" (deleted)") {
        if live_prefix == expected_bytes
            && expected_target.starts_with(canonical_root)
            && expected_target != canonical_root
        {
            return OpenedFdContainment::UnlinkedAtTarget;
        }
    }
    OpenedFdContainment::Escaped
}

/// Re-verifies in leaf-to-root order that every pinned ancestor directory remains a real
/// non-symlink directory with unchanged platform identity.
fn verify_directory_identities(
    directories: &[(PathBuf, DirectoryIdentity)],
) -> Result<(), CoreError> {
    for (directory_path, expected_identity) in directories.iter().rev() {
        let metadata = match retry_windows_transient_io(|| fs::symlink_metadata(directory_path)) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == ErrorKind::NotFound => {
                return Err(CoreError::InvalidRelativeVaultPath);
            }
            Err(error) => return Err(CoreError::Io(error)),
        };
        if is_symlink_or_reparse_point(&metadata)
            || !metadata.is_dir()
            || DirectoryIdentity::from_metadata(&metadata) != *expected_identity
        {
            return Err(CoreError::InvalidRelativeVaultPath);
        }
    }
    Ok(())
}

/// Coordinates document/file reads over [`OpenVault`] and routes every vault content mutation
/// strictly through [`MutationCoordinator`].
pub(crate) struct DocumentService;

impl DocumentService {
    // --- Read-only document and file operations ---

    /// Loads one `.nom` entity from disk together with live backlinks, outgoing links, Layer 2
    /// validation, and isolated ruleset authoring diagnostics.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the entity is missing, invalid, or index queries fail.
    pub(crate) fn get_entity(
        open_vault: &OpenVault,
        entity_id: &str,
        rulesets: &CompiledRegistry,
    ) -> Result<EntityDetail, CoreError> {
        let relative_path = open_vault.index().require_relative_path(entity_id)?;
        let absolute_path = open_vault
            .files()
            .resolve_contained_nom_file(&relative_path)?;
        let raw_nom = FileStore::read_bounded_nom_at(&absolute_path)?;
        let file = stratomicon_library::nom_base::parse_nom_base_str(&raw_nom)?;
        if file.entity.id != entity_id {
            return Err(CoreError::EntityIdMismatch);
        }
        assemble_entity_detail(open_vault.index(), &relative_path, raw_nom, file, rulesets)
    }

    /// Classifies and opens any vault file applying native `.nom` routing, local `file-handling`
    /// preferences, plugin dispatch, raw UTF-8 text, and binary fallback.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the path is unsafe/missing or file reading fails.
    pub(crate) fn open_vault_file(
        open_vault: &OpenVault,
        relative_path: &str,
        mime_type: Option<&str>,
        plugins: &PluginRegistry,
        rulesets: &CompiledRegistry,
        settings: &SettingsService,
    ) -> Result<OpenedVaultFile, CoreError> {
        let validated = RelativeVaultPath::parse(relative_path)?;
        let absolute_path = open_vault.files().resolve_contained_file(&validated)?;
        let normalized = validated.as_str();
        if stratomicon_plugin::has_nom_extension(normalized) {
            return open_native_nom_file(open_vault, normalized, rulesets);
        }

        let (sample, size_bytes) = FileStore::read_classification_sample(&absolute_path)?;
        let extension = stratomicon_plugin::extract_lowercase_extension(normalized);
        let folder_path = extract_folder_path(normalized);
        let is_known_extension = extension.as_deref().is_some_and(|extension_token| {
            stratomicon_plugin::is_known_handled_extension(plugins, extension_token)
        });
        let configured_override = if is_known_extension {
            settings.configured_file_handler_override(extension.as_deref())
        } else {
            None
        };

        if configured_override == Some(FILE_HANDLER_EXTERNAL) {
            return Ok(OpenedVaultFile::ExternalOpen {
                detected_type: stratomicon_plugin::detect_binary_label(
                    normalized, mime_type, &sample,
                ),
                extension,
                file_name: extract_file_name(normalized),
                folder_path,
                relative_path: normalized.to_owned(),
                size_bytes,
                sync_rules: plugins.sync_rules_for(normalized),
            });
        }

        let dispatch = SettingsService::classify_with_file_handler_override(
            plugins,
            configured_override,
            normalized,
            mime_type,
            &sample,
            size_bytes,
        );

        match dispatch {
            FileDispatchResult::NativeNom => open_native_nom_file(open_vault, normalized, rulesets),
            FileDispatchResult::PluginHandled { .. } => Ok(OpenedVaultFile::PluginHandled {
                dispatch,
                file_name: extract_file_name(normalized),
                relative_path: normalized.to_owned(),
                size_bytes,
                sync_rules: plugins.sync_rules_for(normalized),
            }),
            FileDispatchResult::RawText { size_bytes } => open_raw_text_or_binary_fallback(
                &absolute_path,
                size_bytes,
                VaultFileFallbackContext {
                    extension,
                    folder_path,
                    is_known_extension,
                    mime_type,
                    normalized,
                    plugins,
                    sample: &sample,
                },
            ),
            FileDispatchResult::BinaryUnsupported {
                detected_type,
                size_bytes,
            } => Ok(build_binary_unsupported(
                VaultFileFallbackContext {
                    extension,
                    folder_path,
                    is_known_extension,
                    mime_type,
                    normalized,
                    plugins,
                    sample: &sample,
                },
                detected_type,
                size_bytes,
            )),
        }
    }

    /// Resolves and verifies a self-contained off-lock handle to an existing regular vault file.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the path is unsafe or the file is missing/symlinked.
    pub(crate) fn resolve_vault_file_handle(
        open_vault: &OpenVault,
        relative_path: &str,
    ) -> Result<ResolvedVaultFileHandle, CoreError> {
        ResolvedVaultFileHandle::resolve_from_files(open_vault.files(), relative_path)
    }

    /// Validates raw `.nom` text without modifying disk or `SQLite`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when `relative_path` is invalid or index lookup fails.
    pub(crate) fn validate_raw_nom(
        open_vault: &OpenVault,
        relative_path: Option<&str>,
        raw_source: &str,
        rulesets: &CompiledRegistry,
    ) -> Result<RawNomValidation, CoreError> {
        let validated_path = match relative_path {
            Some(raw_path) => {
                let parsed = RelativeNomPath::parse(raw_path)?;
                open_vault
                    .files()
                    .ensure_file_not_excluded(parsed.as_str())?;
                Some(parsed)
            }
            None => None,
        };
        match validate_layer1_for_path(
            open_vault.files(),
            open_vault.index(),
            validated_path.as_ref(),
            raw_source,
        )? {
            Ok(file) => {
                let validation = validate(&file, rulesets);
                let ruleset_errors = collect_ruleset_authoring_errors(&file);
                Ok(RawNomValidation {
                    diagnostic: None,
                    ruleset_errors,
                    valid: true,
                    validation: Some(validation),
                })
            }
            Err(diagnostic) => Ok(RawNomValidation {
                diagnostic: Some(diagnostic),
                ruleset_errors: Vec::new(),
                valid: false,
                validation: None,
            }),
        }
    }

    // --- Write operations (all routed strictly through MutationCoordinator) ---

    /// Applies a fine-grained block or entity-field patch through [`MutationCoordinator`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on validation, revision conflict, persistence, or index failure.
    pub(crate) fn apply_entity_patch(
        coordinator: &mut MutationCoordinator<'_>,
        entity_id: &str,
        patch: &EntityPatchKind,
        expected_revision: &Revision,
        options: PatchExecutionOptions<'_>,
    ) -> Result<EntityMutationResult, CoreError> {
        coordinator.apply_entity_patch(entity_id, patch, expected_revision, options)
    }

    /// Creates a new `.nom` entity through [`MutationCoordinator`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on validation, persistence, or index failure.
    pub(crate) fn create_entity(
        coordinator: &mut MutationCoordinator<'_>,
        request: &CreateEntityRequest,
        indent_width: usize,
        retention_days: i64,
    ) -> Result<EntityDetail, CoreError> {
        coordinator.create_entity(request, indent_width, retention_days)
    }

    /// Restores a previously captured local version history snapshot through [`MutationCoordinator`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on missing/corrupt snapshot, stale `expected_revision`, validation, or I/O failure.
    pub(crate) fn restore_document_version(
        coordinator: &mut MutationCoordinator<'_>,
        request: &HistoryRestoreRequest,
    ) -> Result<HistoryRestoreResult, CoreError> {
        coordinator.restore_document_version(request)
    }

    /// Saves a structured [`FileNode`] through [`MutationCoordinator`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on validation, persistence, or index failure.
    pub(crate) fn save_entity_with_options(
        coordinator: &mut MutationCoordinator<'_>,
        file: &FileNode,
        expected_revision: &Revision,
        options: PatchExecutionOptions<'_>,
    ) -> Result<EntityDetail, CoreError> {
        coordinator.save_entity_with_options(file, expected_revision, options)
    }

    /// Saves raw `.nom` text by entity ID through [`MutationCoordinator`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on Layer 1, identity, revision conflict, persistence, or index failure.
    pub(crate) fn save_raw_nom(
        coordinator: &mut MutationCoordinator<'_>,
        entity_id: &str,
        raw_source: &str,
        expected_revision: &Revision,
        indent_width: usize,
    ) -> Result<EntityDetail, CoreError> {
        coordinator.save_raw_nom(entity_id, raw_source, expected_revision, indent_width)
    }

    /// Saves raw `.nom` text by relative path (syntax-tolerant) through [`MutationCoordinator`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on path, bound, revision conflict, persistence, or index failure.
    pub(crate) fn save_raw_nom_file(
        coordinator: &mut MutationCoordinator<'_>,
        relative_path: &str,
        raw_source: &str,
        expected_revision: &Revision,
        format_options: NomFormatOptions,
    ) -> Result<RawNomSaveResult, CoreError> {
        coordinator.save_raw_nom_file(relative_path, raw_source, expected_revision, format_options)
    }

    /// Creates a new non-`.nom` binary vault file through [`MutationCoordinator`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on path, bound, collision, or persistence failure.
    pub(crate) fn create_binary_vault_file(
        coordinator: &mut MutationCoordinator<'_>,
        relative_path: &str,
        bytes: &[u8],
    ) -> Result<VaultFileEntry, CoreError> {
        coordinator.create_binary_vault_file(relative_path, bytes)
    }

    /// Streams a desktop regular file directly into a new non-`.nom` vault file through
    /// [`MutationCoordinator`] without buffering the full payload in memory.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on path, exclusion, size cap, collision, or persistence failure.
    pub(crate) fn import_regular_file_streamed(
        coordinator: &mut MutationCoordinator<'_>,
        relative_path: &str,
        source_file: &mut std::fs::File,
        max_bytes: u64,
    ) -> Result<VaultFileEntry, CoreError> {
        coordinator.import_regular_file_streamed(relative_path, source_file, max_bytes)
    }

    /// Creates a new non-`.nom` UTF-8 text file through [`MutationCoordinator`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on path, content, bound, collision, or persistence failure.
    pub(crate) fn create_raw_text_file(
        coordinator: &mut MutationCoordinator<'_>,
        relative_path: &str,
        content: &str,
        sync_rules: ResolvedSyncRules,
    ) -> Result<RawTextFileDetail, CoreError> {
        coordinator.create_raw_text_file(relative_path, content, sync_rules)
    }

    /// Saves a raw non-`.nom` UTF-8 text file through [`MutationCoordinator`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on path, content, bound, revision conflict, or persistence failure.
    pub(crate) fn save_raw_text_file(
        coordinator: &mut MutationCoordinator<'_>,
        relative_path: &str,
        content: &str,
        expected_revision: &Revision,
        sync_rules: ResolvedSyncRules,
    ) -> Result<RawTextFileDetail, CoreError> {
        coordinator.save_raw_text_file(relative_path, content, expected_revision, sync_rules)
    }

    /// Moves or renames an indexed `.nom` entity through [`MutationCoordinator`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on path, missing entity, revision conflict, collision, or I/O failure.
    pub(crate) fn move_entity(
        coordinator: &mut MutationCoordinator<'_>,
        entity_id: &str,
        new_relative_path: &str,
        expected_revision: Option<&Revision>,
    ) -> Result<EntityDetail, CoreError> {
        coordinator.move_entity(entity_id, new_relative_path, expected_revision)
    }

    /// Deletes a `.nom` entity through [`MutationCoordinator`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on missing entity, revision conflict, symlink, or I/O failure.
    pub(crate) fn delete_entity(
        coordinator: &mut MutationCoordinator<'_>,
        entity_id: &str,
        expected_revision: Option<&Revision>,
    ) -> Result<IndexStats, CoreError> {
        coordinator.delete_entity(entity_id, expected_revision)
    }

    /// Copies a `.nom` or non-`.nom` vault file through [`MutationCoordinator`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on path, collision, bound, or I/O failure.
    pub(crate) fn copy_vault_file(
        coordinator: &mut MutationCoordinator<'_>,
        source_relative_path: &str,
        target_relative_path: &str,
        indent_width: usize,
    ) -> Result<VaultFileEntry, CoreError> {
        coordinator.copy_vault_file(source_relative_path, target_relative_path, indent_width)
    }

    /// Moves or renames any `.nom` or non-`.nom` vault file through [`MutationCoordinator`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on path, missing source, revision conflict, collision, or I/O failure.
    pub(crate) fn move_vault_file(
        coordinator: &mut MutationCoordinator<'_>,
        source_relative_path: &str,
        target_relative_path: &str,
        expected_revision: Option<&Revision>,
    ) -> Result<MovedVaultFile, CoreError> {
        coordinator.move_vault_file(
            source_relative_path,
            target_relative_path,
            expected_revision,
        )
    }

    /// Deletes any `.nom` or non-`.nom` vault file through [`MutationCoordinator`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on path, missing target, revision conflict, or I/O failure.
    pub(crate) fn delete_vault_file(
        coordinator: &mut MutationCoordinator<'_>,
        relative_path: &str,
        expected_revision: Option<&Revision>,
    ) -> Result<IndexStats, CoreError> {
        coordinator.delete_vault_file(relative_path, expected_revision)
    }

    /// Recursively copies a vault folder to `target_relative_path` through [`MutationCoordinator`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on invalid/excluded path, self-copy, collision, symlinks, bounds, or I/O failure.
    pub(crate) fn copy_folder(
        coordinator: &mut MutationCoordinator<'_>,
        source_relative_path: &str,
        target_relative_path: &str,
        indent_width: usize,
    ) -> Result<CopiedFolder, CoreError> {
        coordinator.copy_folder(source_relative_path, target_relative_path, indent_width)
    }

    /// Creates a new vault folder through [`MutationCoordinator`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on invalid path, collision, or I/O failure.
    pub(crate) fn create_folder(
        coordinator: &mut MutationCoordinator<'_>,
        relative_path: &str,
    ) -> Result<Vec<String>, CoreError> {
        coordinator.create_folder(relative_path)
    }

    /// Renames a vault folder in place through [`MutationCoordinator`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on invalid path/name, collision, or disk/index failure.
    pub(crate) fn rename_folder(
        coordinator: &mut MutationCoordinator<'_>,
        old_relative_path: &str,
        new_name: &str,
    ) -> Result<RenamedFolder, CoreError> {
        coordinator.rename_folder(old_relative_path, new_name)
    }

    /// Moves a vault folder to a new relative path through [`MutationCoordinator`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on invalid path, self-move, collision, or disk/index failure.
    pub(crate) fn move_folder(
        coordinator: &mut MutationCoordinator<'_>,
        old_relative_path: &str,
        new_relative_path: &str,
    ) -> Result<RenamedFolder, CoreError> {
        coordinator.move_folder(old_relative_path, new_relative_path)
    }

    /// Deletes a vault folder through [`MutationCoordinator`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on invalid path, missing/non-empty folder, or disk/index failure.
    pub(crate) fn delete_folder(
        coordinator: &mut MutationCoordinator<'_>,
        relative_path: &str,
        recursive: bool,
    ) -> Result<DeletedFolder, CoreError> {
        coordinator.delete_folder(relative_path, recursive)
    }

    /// Reconciles a coalesced external filesystem batch through [`MutationCoordinator`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when `SQLite` reconciliation fails structurally.
    pub(crate) fn reconcile_external_changes(
        open_vault: &mut OpenVault,
        rulesets: &CompiledRegistry,
        events: &mut EventBus,
        logger: &mut LogStore,
        vault_epoch: u64,
        origin: MutationOrigin,
        batch: &ExternalVaultChangeBatch,
    ) -> Result<ExternalVaultReconcileReport, CoreError> {
        let mut coordinator =
            MutationCoordinator::new(open_vault, rulesets, events, logger, vault_epoch, origin);
        coordinator.reconcile_external_changes(batch)
    }

    /// Reconciles an externally modified vault file through [`MutationCoordinator`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on invalid path or `SQLite` reconciliation failure.
    pub(crate) fn reconcile_external_file_change(
        open_vault: &mut OpenVault,
        rulesets: &CompiledRegistry,
        events: &mut EventBus,
        logger: &mut LogStore,
        vault_epoch: u64,
        origin: MutationOrigin,
        relative_path: &str,
    ) -> Result<ExternalFileReconcileOutcome, CoreError> {
        let mut coordinator =
            MutationCoordinator::new(open_vault, rulesets, events, logger, vault_epoch, origin);
        coordinator.reconcile_external_file_change(relative_path)
    }

    /// Runs an incremental full-vault external rescan through [`MutationCoordinator`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the index is degraded or incremental scanning fails.
    pub(crate) fn reconcile_external_vault_rescan(
        open_vault: &mut OpenVault,
        rulesets: &CompiledRegistry,
        events: &mut EventBus,
        logger: &mut LogStore,
        vault_epoch: u64,
        origin: MutationOrigin,
        force_emit_event: bool,
    ) -> Result<ExternalVaultReconcileReport, CoreError> {
        let mut coordinator =
            MutationCoordinator::new(open_vault, rulesets, events, logger, vault_epoch, origin);
        coordinator.reconcile_external_vault_rescan(force_emit_event)
    }
}

/// Shared metadata passed to non-`.nom` raw-text and binary-fallback builders.
struct VaultFileFallbackContext<'a> {
    extension: Option<String>,
    folder_path: String,
    is_known_extension: bool,
    mime_type: Option<&'a str>,
    normalized: &'a str,
    plugins: &'a PluginRegistry,
    sample: &'a [u8],
}

/// Builds an [`OpenedVaultFile::BinaryUnsupported`] response with resolved sync rules.
fn build_binary_unsupported(
    fallback: VaultFileFallbackContext<'_>,
    detected_type: String,
    size_bytes: u64,
) -> OpenedVaultFile {
    OpenedVaultFile::BinaryUnsupported {
        detected_type,
        extension: fallback.extension,
        file_name: extract_file_name(fallback.normalized),
        folder_path: fallback.folder_path,
        is_known_extension: fallback.is_known_extension,
        relative_path: fallback.normalized.to_owned(),
        size_bytes,
        sync_rules: fallback.plugins.sync_rules_for(fallback.normalized),
    }
}

/// Loads any `.nom` file (Layer-1-valid or invalid) from `open_vault` for `open_vault_file`.
fn open_native_nom_file(
    open_vault: &OpenVault,
    normalized_path: &str,
    rulesets: &CompiledRegistry,
) -> Result<OpenedVaultFile, CoreError> {
    let validated_input = RelativeNomPath::parse(normalized_path)?;
    let absolute_path = open_vault
        .files()
        .resolve_contained_nom_file(&validated_input)?;
    let relative_path = open_vault
        .files()
        .canonical_relative_path(&absolute_path)
        .and_then(|canonical| RelativeNomPath::parse(&canonical).ok())
        .unwrap_or(validated_input);
    let raw_nom = FileStore::read_bounded_nom_at(&absolute_path)?;
    let size_bytes = u64::try_from(raw_nom.len()).unwrap_or(u64::MAX);

    match validate_layer1_for_path(
        open_vault.files(),
        open_vault.index(),
        Some(&relative_path),
        &raw_nom,
    )? {
        Ok(file) => {
            let detail = if open_vault.index().is_degraded() {
                let validation = validate(&file, rulesets);
                assemble_entity_detail_degraded(
                    &relative_path,
                    raw_nom,
                    file,
                    validation,
                    open_vault.index().health_status(),
                )
            } else {
                assemble_entity_detail(open_vault.index(), &relative_path, raw_nom, file, rulesets)?
            };
            Ok(OpenedVaultFile::NomEntity {
                detail: Box::new(detail),
                relative_path: relative_path.as_str().to_owned(),
            })
        }
        Err(diagnostic) => {
            let revision = Revision::from_bytes(raw_nom.as_bytes()).into_string();
            Ok(OpenedVaultFile::InvalidNom {
                diagnostic,
                file_name: extract_file_name(relative_path.as_str()),
                raw_nom,
                relative_path: relative_path.as_str().to_owned(),
                revision,
                size_bytes,
                title: relative_path.title().to_owned(),
            })
        }
    }
}

/// Reads a sniff-classified raw-text candidate in full under [`MAX_RAW_TEXT_FILE_BYTES`], falling
/// back to [`OpenedVaultFile::BinaryUnsupported`] if the file exceeds bounds, contains NUL bytes,
/// or fails full-file UTF-8 validation.
fn open_raw_text_or_binary_fallback(
    absolute_path: &Path,
    sniff_size_bytes: u64,
    fallback: VaultFileFallbackContext<'_>,
) -> Result<OpenedVaultFile, CoreError> {
    let max_raw_text_bytes = usize::try_from(MAX_RAW_TEXT_FILE_BYTES).unwrap_or(2 * 1024 * 1024);
    let raw_bytes = match FileStore::read_bounded_bytes(absolute_path, max_raw_text_bytes) {
        Ok(bytes) => bytes,
        Err(CoreError::RawTextFileTooLarge { length, .. }) => {
            let actual_size = u64::try_from(length).unwrap_or(sniff_size_bytes);
            let detected_type = stratomicon_plugin::detect_binary_label(
                fallback.normalized,
                fallback.mime_type,
                fallback.sample,
            );
            return Ok(build_binary_unsupported(
                fallback,
                detected_type,
                actual_size,
            ));
        }
        Err(error) => return Err(error),
    };

    let actual_size_bytes = u64::try_from(raw_bytes.len()).unwrap_or(u64::MAX);
    let decoded_text = if raw_bytes.contains(&0) {
        None
    } else {
        String::from_utf8(raw_bytes).ok()
    };
    let Some(content) = decoded_text else {
        let detected_type = stratomicon_plugin::detect_binary_label(
            fallback.normalized,
            fallback.mime_type,
            fallback.sample,
        );
        return Ok(build_binary_unsupported(
            fallback,
            detected_type,
            actual_size_bytes,
        ));
    };

    let revision = Revision::from_bytes(content.as_bytes()).into_string();
    Ok(OpenedVaultFile::RawText {
        content,
        file_name: extract_file_name(fallback.normalized),
        relative_path: fallback.normalized.to_owned(),
        revision,
        size_bytes: actual_size_bytes,
        sync_rules: fallback.plugins.sync_rules_for(fallback.normalized),
    })
}

#[cfg(test)]
mod tests {
    use std::process;
    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
    use std::sync::Arc;
    use std::thread;
    use std::time::{SystemTime, UNIX_EPOCH};

    use super::*;

    static DOC_TEST_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    fn unique_temp_vault(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let sequence = DOC_TEST_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let directory = std::env::temp_dir().join(format!(
            "stratomicon-doc-svc-{label}-{}-{nanos}-{sequence}",
            process::id()
        ));
        fs::create_dir_all(&directory).expect("create temp dir");
        directory
    }

    #[test]
    fn resolved_vault_file_handle_reads_survive_concurrent_atomic_saves() {
        let vault_dir = unique_temp_vault("handle-concurrent-atomic-save");
        let file_store =
            FileStore::open(vault_dir.to_str().expect("utf8 path"), &[]).expect("open file store");
        let target = vault_dir.join("live.txt");
        fs::write(&target, b"initial-payload").expect("write live.txt");
        let handle =
            ResolvedVaultFileHandle::resolve_from_files(&file_store, "live.txt").expect("resolve");

        let stop = Arc::new(AtomicBool::new(false));
        let writer_stop = Arc::clone(&stop);
        let writer_target = target.clone();
        let writer_temp = vault_dir.join(".tmp-atomic-save");
        let writer = thread::spawn(move || {
            let mut sequence: u64 = 0;
            while !writer_stop.load(Ordering::Acquire) {
                let payload = format!("revision-{sequence:08}");
                if fs::write(&writer_temp, payload.as_bytes()).is_ok() {
                    let _ = fs::rename(&writer_temp, &writer_target);
                }
                sequence = sequence.wrapping_add(1);
            }
        });

        let mut failure: Option<(&str, CoreError)> = None;
        for iteration in 0..4_000usize {
            match iteration % 4 {
                0 => {
                    if let Err(error) = handle.read_bounded_bytes() {
                        failure = Some(("read_bounded_bytes", error));
                        break;
                    }
                }
                1 => {
                    if let Err(error) = handle.read_base64() {
                        failure = Some(("read_base64", error));
                        break;
                    }
                }
                2 => {
                    if let Err(error) = handle.read_range(0, 8) {
                        failure = Some(("read_range", error));
                        break;
                    }
                }
                _ => {
                    if let Err(error) = handle.compute_bounded_revision() {
                        failure = Some(("compute_bounded_revision", error));
                        break;
                    }
                }
            }
        }
        stop.store(true, Ordering::Release);
        writer.join().expect("join writer thread");
        assert!(
            failure.is_none(),
            "ResolvedVaultFileHandle read failed under concurrent atomic rename: {failure:?}"
        );
        let _ = fs::remove_dir_all(&vault_dir);
    }

    #[test]
    fn resolved_vault_file_handle_maps_deleted_file_to_file_not_found_and_none_revision() {
        let vault_dir = unique_temp_vault("handle-deleted-not-found");
        let file_store =
            FileStore::open(vault_dir.to_str().expect("utf8 path"), &[]).expect("open file store");
        let target = vault_dir.join("ephemeral.txt");
        fs::write(&target, b"gone-soon").expect("write ephemeral.txt");
        let handle = ResolvedVaultFileHandle::resolve_from_files(&file_store, "ephemeral.txt")
            .expect("resolve");
        fs::remove_file(&target).expect("delete ephemeral.txt");

        assert!(matches!(
            handle.read_bounded_bytes(),
            Err(CoreError::FileNotFound)
        ));
        assert!(matches!(
            handle.read_range(0, 4),
            Err(CoreError::FileNotFound)
        ));
        assert!(matches!(
            handle.read_conditional(None, None),
            Err(CoreError::FileNotFound)
        ));
        assert_eq!(
            handle
                .compute_bounded_revision()
                .expect("missing file revision returns Ok(None)"),
            None
        );
        let _ = fs::remove_dir_all(&vault_dir);
    }

    #[test]
    fn resolved_vault_file_handle_reports_binary_file_too_large_for_oversized_files() {
        let vault_dir = unique_temp_vault("handle-oversized-binary");
        let file_store =
            FileStore::open(vault_dir.to_str().expect("utf8 path"), &[]).expect("open file store");
        let target = vault_dir.join("huge.bin");
        let file = File::create(&target).expect("create sparse file");
        let oversized_len = u64::try_from(MAX_VAULT_BINARY_BYTES)
            .unwrap_or(u64::MAX)
            .saturating_add(1);
        file.set_len(oversized_len).expect("set sparse length");
        drop(file);

        let handle =
            ResolvedVaultFileHandle::resolve_from_files(&file_store, "huge.bin").expect("resolve");
        assert!(matches!(
            handle.compute_bounded_revision(),
            Err(CoreError::BinaryFileTooLarge {
                max_length: MAX_VAULT_BINARY_BYTES,
                ..
            })
        ));
        assert!(matches!(
            handle.read_bounded_bytes(),
            Err(CoreError::BinaryFileTooLarge {
                max_length: MAX_VAULT_BINARY_BYTES,
                ..
            })
        ));
        assert!(matches!(
            handle.read_conditional(None, None),
            Err(CoreError::BinaryFileTooLarge {
                max_length: MAX_VAULT_BINARY_BYTES,
                ..
            })
        ));
        let _ = fs::remove_dir_all(&vault_dir);
    }

    #[cfg(unix)]
    #[test]
    fn open_verified_file_rejects_ancestor_swapped_to_outside_symlink() {
        use std::os::unix::fs::symlink;

        let vault_dir = unique_temp_vault("handle-ancestor-symlink-swap");
        let outside_dir = unique_temp_vault("handle-ancestor-outside");
        fs::create_dir_all(vault_dir.join("nested")).expect("create nested dir");
        fs::write(vault_dir.join("nested").join("asset.bin"), b"inside-vault")
            .expect("write inside file");
        fs::write(outside_dir.join("asset.bin"), b"outside-secret").expect("write outside file");

        let file_store =
            FileStore::open(vault_dir.to_str().expect("utf8 path"), &[]).expect("open file store");
        let handle = ResolvedVaultFileHandle::resolve_from_files(&file_store, "nested/asset.bin")
            .expect("resolve handle before swap");
        let (opened_before, meta_before) = handle
            .open_verified_file()
            .expect("open verified file before swap");
        assert_eq!(meta_before.len(), 12);
        drop(opened_before);

        // Swap the intermediate ancestor directory to a symlink pointing outside the vault.
        fs::remove_dir_all(vault_dir.join("nested")).expect("remove real nested dir");
        symlink(&outside_dir, vault_dir.join("nested")).expect("symlink nested to outside");

        assert!(
            matches!(
                handle.open_verified_file(),
                Err(CoreError::InvalidRelativeVaultPath)
            ),
            "open_verified_file must reject an ancestor swapped to an outside symlink"
        );

        let _ = fs::remove_dir_all(&vault_dir);
        let _ = fs::remove_dir_all(&outside_dir);
    }

    #[test]
    fn open_native_nom_file_returns_canonical_relative_path_across_document_and_read_services() {
        let vault_dir = unique_temp_vault("open-native-canonical-path");
        fs::create_dir_all(vault_dir.join("Notes")).expect("create Notes dir");
        let nom_path = vault_dir.join("Notes").join("DesignDoc.nom");
        fs::write(
            &nom_path,
            "NOM 1.0.0\n\ndocument 4cAnOnP001 2026-12-28T00:00:00Z {\n}\n",
        )
        .expect("write DesignDoc.nom");

        let rulesets = CompiledRegistry::empty();
        let (open_vault, _) =
            OpenVault::open(vault_dir.to_str().expect("utf8"), &[], &rulesets).expect("open vault");
        let read_handle = crate::services::CoreReadHandle::new();
        read_handle.publish_active_vault(
            1,
            open_vault.files_arc(),
            open_vault.index().read_pool_arc(),
            None,
        );

        let expected_canonical = open_vault
            .files()
            .canonical_relative_path(
                &fs::canonicalize(&nom_path).expect("canonicalize DesignDoc.nom"),
            )
            .expect("canonical relative path");
        assert_eq!(expected_canonical, "Notes/DesignDoc.nom");

        // Probe whether this filesystem folds ASCII case (Windows/Android/casefold Unix).
        let query_path =
            if fs::symlink_metadata(vault_dir.join("notes").join("designdoc.nom")).is_ok() {
                "notes/designdoc.nom"
            } else {
                "Notes/DesignDoc.nom"
            };

        let doc_opened = open_native_nom_file(&open_vault, query_path, &rulesets)
            .expect("DocumentService open_native_nom_file");
        let read_opened = read_handle
            .open_native_nom_file(query_path)
            .expect("CoreReadHandle open_native_nom_file");

        match doc_opened {
            OpenedVaultFile::NomEntity {
                detail,
                relative_path,
            } => {
                assert_eq!(relative_path, expected_canonical);
                assert_eq!(detail.relative_path, expected_canonical);
                assert_eq!(detail.title, "DesignDoc");
            }
            other => assert_eq!(
                format!("{other:?}"),
                "NomEntity",
                "expected NomEntity from DocumentService::open_native_nom_file"
            ),
        }
        match read_opened {
            OpenedVaultFile::NomEntity {
                detail,
                relative_path,
            } => {
                assert_eq!(relative_path, expected_canonical);
                assert_eq!(detail.relative_path, expected_canonical);
                assert_eq!(detail.title, "DesignDoc");
            }
            other => assert_eq!(
                format!("{other:?}"),
                "NomEntity",
                "expected NomEntity from CoreReadHandle::open_native_nom_file"
            ),
        }
        let _ = fs::remove_dir_all(&vault_dir);
    }

    #[test]
    fn stat_etag_rejects_excluded_path_without_existence_oracle() {
        let vault_dir = unique_temp_vault("handle-stat-etag-excluded");
        fs::create_dir_all(vault_dir.join("secret")).expect("create secret dir");
        let existing_file = vault_dir.join("secret").join("present.txt");
        fs::write(&existing_file, b"classified").expect("write present.txt");
        let canonical_root = fs::canonicalize(&vault_dir).expect("canonical root");
        let exclusions = Arc::new(PathExclusionSet::new(&["secret/**".to_owned()]));

        let present_handle = ResolvedVaultFileHandle {
            canonical_path: canonical_root.join("secret").join("present.txt"),
            canonical_root: canonical_root.clone(),
            content_type: "text/plain; charset=utf-8",
            exclusions: Arc::clone(&exclusions),
            file_name: "present.txt".to_owned(),
            relative_path: "secret/present.txt".to_owned(),
        };
        assert!(
            matches!(present_handle.stat_etag(), Err(CoreError::PathExcluded)),
            "stat_etag must reject existing excluded path with PathExcluded"
        );

        let missing_handle = ResolvedVaultFileHandle {
            canonical_path: canonical_root.join("secret").join("missing.txt"),
            canonical_root,
            content_type: "text/plain; charset=utf-8",
            exclusions,
            file_name: "missing.txt".to_owned(),
            relative_path: "secret/missing.txt".to_owned(),
        };
        assert!(
            matches!(missing_handle.stat_etag(), Err(CoreError::PathExcluded)),
            "stat_etag must reject nonexistent excluded path with PathExcluded (zero existence oracle)"
        );

        let _ = fs::remove_dir_all(&vault_dir);
    }

    #[cfg(any(target_os = "linux", target_os = "android"))]
    #[test]
    fn check_opened_fd_contained_rejects_outside_fd_and_handles_concurrent_unlink() {
        let vault_dir = unique_temp_vault("fd-contain-vault");
        let outside_dir = unique_temp_vault("fd-contain-outside");
        let canonical_root = fs::canonicalize(&vault_dir).expect("canonical vault root");
        let inside_path = canonical_root.join("doc.txt");
        let outside_path = fs::canonicalize(&outside_dir)
            .expect("canonical outside root")
            .join("secret.txt");
        fs::write(&inside_path, b"inside").expect("write inside");
        fs::write(&outside_path, b"outside").expect("write outside");

        let inside_file = File::open(&inside_path).expect("open inside");
        assert_eq!(
            check_opened_fd_contained(&inside_file, &canonical_root, &inside_path),
            OpenedFdContainment::Contained,
            "contained open fd must pass dentry verification"
        );

        let outside_file = File::open(&outside_path).expect("open outside");
        assert_eq!(
            check_opened_fd_contained(&outside_file, &canonical_root, &inside_path),
            OpenedFdContainment::Escaped,
            "fd opened from outside vault must be rejected even if expected_target is inside vault"
        );

        // Unlinking the contained target while fd stays open models a concurrent atomic rename.
        fs::remove_file(&inside_path).expect("unlink inside");
        assert_eq!(
            check_opened_fd_contained(&inside_file, &canonical_root, &inside_path),
            OpenedFdContainment::UnlinkedAtTarget,
            "concurrently unlinked contained target must signal retryable UnlinkedAtTarget"
        );

        // Unlinking an outside file must still be rejected as Escaped.
        fs::remove_file(&outside_path).expect("unlink outside");
        assert_eq!(
            check_opened_fd_contained(&outside_file, &canonical_root, &inside_path),
            OpenedFdContainment::Escaped,
            "unlinked outside fd must remain Escaped"
        );

        drop(inside_file);
        drop(outside_file);
        let _ = fs::remove_dir_all(&vault_dir);
        let _ = fs::remove_dir_all(&outside_dir);
    }

    #[cfg(unix)]
    #[test]
    fn verify_directory_identities_rejects_replaced_ancestor_directory() {
        let vault_dir = unique_temp_vault("dir-identity-swap");
        let nested_dir = vault_dir.join("nested");
        fs::create_dir_all(&nested_dir).expect("create nested dir");
        let root_meta = fs::symlink_metadata(&vault_dir).expect("stat root");
        let nested_meta = fs::symlink_metadata(&nested_dir).expect("stat nested");
        let pinned = vec![
            (
                vault_dir.clone(),
                DirectoryIdentity::from_metadata(&root_meta),
            ),
            (
                nested_dir.clone(),
                DirectoryIdentity::from_metadata(&nested_meta),
            ),
        ];

        assert!(
            verify_directory_identities(&pinned).is_ok(),
            "unmodified ancestor directories must pass identity verification"
        );

        // Rename the original nested/ aside (keeping its inode allocated so the filesystem cannot
        // recycle the freed inode number on ext4/tmpfs) before creating a fresh directory at nested/.
        let original_nested_aside = vault_dir.join("nested-original-aside");
        fs::rename(&nested_dir, &original_nested_aside).expect("rename original nested dir aside");
        fs::create_dir(&nested_dir).expect("create replacement nested dir");
        assert!(
            matches!(
                verify_directory_identities(&pinned),
                Err(CoreError::InvalidRelativeVaultPath)
            ),
            "replaced ancestor directory with different inode must be rejected"
        );

        let _ = fs::remove_dir_all(&vault_dir);
    }
}
