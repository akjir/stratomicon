// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Local vault file discovery, four-way dispatch, raw-text persistence, binary reading,
//! and strict path containment for non-`.nom` vault files and plugin assets.

use std::collections::HashMap;
use std::fs::{self, File, FileType};
use std::io::{Error as IoError, ErrorKind, Read};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use stratomicon_library::{
    encode_base64 as library_encode_base64, extract_relative_file_name,
    extract_relative_parent_folder,
};
use stratomicon_plugin::{
    has_nom_extension, FileDispatchResult, PluginOrigin, ResolvedSyncRules,
    MAX_RAW_TEXT_FILE_BYTES, TEXT_SNIFF_BYTES,
};

use crate::error::CoreError;
use crate::model::DocumentSummary;
use crate::nom_diagnostic::NomDiagnostic;
use crate::runtime::{RelativeFolderPath, RelativeVaultPath};
use crate::vault::DocumentDetail;

/// Maximum permitted plugin asset file size served through host protocols (4 MiB).
pub const MAX_PLUGIN_ASSET_BYTES: usize = 4 * 1024 * 1024;

/// Maximum permitted non-`.nom` binary vault file size read into memory (32 MiB).
pub const MAX_VAULT_BINARY_BYTES: usize = 32 * 1024 * 1024;

/// Maximum number of vault files returned in a single directory discovery scan.
pub const MAX_VAULT_LISTED_FILES: usize = 20_000;

/// Active plugin option selectable as the handler for a known file extension.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FileHandlerPluginOption {
    /// Canonical handler token persisted in `config.nom` (`plugin:<plugin_id>`).
    pub handler_id: String,
    /// Provenance of the owning plugin (`core` or `external`).
    pub origin: PluginOrigin,
    /// Stable lowercase identifier of the owning plugin.
    pub plugin_id: String,
    /// Human-readable display name from `plugin.nom`.
    pub plugin_name: String,
}

/// Resolved local file-handling configuration and active plugin options for one known extension.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FileHandlerPreferenceEntry {
    /// Active plugins declaring a handler for this extension in deterministic precedence order.
    pub available_plugins: Vec<FileHandlerPluginOption>,
    /// Explicit user override stored in `config.nom` (`"external"`, `"none"`, or `"plugin:<id>"`), when set.
    pub configured_handler: Option<String>,
    /// Highest-precedence active plugin ID selected automatically when no override is configured.
    pub default_plugin_id: Option<String>,
    /// Effective active handler applied by `open_vault_file` (`"external"`, `"none"`, or `"plugin:<id>"`).
    pub effective_handler: String,
    /// Normalized lowercase dot-prefixed file extension (for example `".pdf"`).
    pub extension: String,
    /// True when this extension belongs to Stratomicon's built-in known binary extension list.
    pub is_binary: bool,
}

/// Outcome returned after moving or renaming any `.nom` or non-`.nom` file inside the open vault.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MovedVaultFile {
    /// Updated resolved document detail when the moved file is a canonical `.nom` document.
    pub document: Option<Box<DocumentDetail>>,
    /// Stable document ID when the moved file is an indexed `.nom` document.
    pub document_id: Option<String>,
    /// Base file name after moving or renaming.
    pub file_name: String,
    /// True when the moved file is a canonical `.nom` document.
    pub is_nom: bool,
    /// Normalized relative vault path after moving or renaming.
    pub new_relative_path: String,
    /// Normalized relative vault path before moving or renaming.
    pub old_relative_path: String,
    /// File size in bytes on disk after the move.
    pub size_bytes: u64,
}

/// Result of classifying and opening any relative file inside an active vault.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum OpenedVaultFile {
    /// File has no registered plugin handler and is binary or exceeds the raw-text limit.
    BinaryUnsupported {
        /// Human-readable detected file category or MIME hint.
        detected_type: String,
        /// Normalized lowercase dot-prefixed extension when present.
        extension: Option<String>,
        /// Base file name without folder prefix.
        file_name: String,
        /// Normalized relative parent folder path (empty string at vault root).
        folder_path: String,
        /// True when `extension` is a known non-`.nom` extension configurable in File handling.
        is_known_extension: bool,
        /// Normalized relative vault path.
        relative_path: String,
        /// File size in bytes on disk.
        size_bytes: u64,
        /// Effective declarative sync rules resolved for this path.
        sync_rules: ResolvedSyncRules,
    },
    /// User configured this known extension to always open externally via the operating system.
    ExternalOpen {
        /// Human-readable detected file category or MIME hint.
        detected_type: String,
        /// Normalized lowercase dot-prefixed extension when present.
        extension: Option<String>,
        /// Base file name without folder prefix.
        file_name: String,
        /// Normalized relative parent folder path (empty string at vault root).
        folder_path: String,
        /// Normalized relative vault path.
        relative_path: String,
        /// File size in bytes on disk.
        size_bytes: u64,
        /// Effective declarative sync rules resolved for this path.
        sync_rules: ResolvedSyncRules,
    },
    /// `.nom` file with syntax, validation, or duplicate-ID errors opened directly in Raw mode.
    InvalidNom {
        /// Structured syntax or validation diagnostic with exact highlight coordinates.
        diagnostic: NomDiagnostic,
        /// Base file name without folder prefix.
        file_name: String,
        /// Exact raw `.nom` text read from disk.
        raw_nom: String,
        /// Normalized relative `.nom` vault path.
        relative_path: String,
        /// File size in bytes on disk.
        size_bytes: u64,
        /// Document display title derived from the `.nom` filename stem.
        title: String,
    },
    /// Native `.nom` document loaded via `stratomicon-core`'s canonical document pipeline.
    NativeNom {
        /// Complete resolved `.nom` document detail.
        detail: Box<DocumentDetail>,
        /// Normalized relative vault path.
        relative_path: String,
    },
    /// File matched a registered plugin file handler.
    PluginHandled {
        /// Plugin dispatch metadata including UI entry and WASM status.
        dispatch: FileDispatchResult,
        /// Base file name without folder prefix.
        file_name: String,
        /// Normalized relative vault path.
        relative_path: String,
        /// File size in bytes on disk.
        size_bytes: u64,
        /// Effective declarative sync rules resolved for this path.
        sync_rules: ResolvedSyncRules,
    },
    /// Unhandled valid UTF-8 plain text file opened for direct as-is editing.
    RawText {
        /// Unmodified UTF-8 file contents read from disk.
        content: String,
        /// Base file name without folder prefix.
        file_name: String,
        /// Normalized relative vault path.
        relative_path: String,
        /// File size in bytes on disk.
        size_bytes: u64,
        /// Effective declarative sync rules resolved for this path.
        sync_rules: ResolvedSyncRules,
    },
}

/// Detail snapshot returned after reading or saving a plain-text non-`.nom` file.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RawTextFileDetail {
    /// Exact UTF-8 text persisted on disk.
    pub content: String,
    /// Base file name without folder prefix.
    pub file_name: String,
    /// Normalized relative vault path.
    pub relative_path: String,
    /// Byte length persisted on disk.
    pub size_bytes: u64,
    /// Effective declarative sync rules resolved for this path.
    pub sync_rules: ResolvedSyncRules,
}

/// Outcome returned after renaming a folder inside the open vault.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RenamedFolder {
    /// Refreshed sorted list of all non-hidden relative folder paths in the vault.
    pub folders: Vec<String>,
    /// Number of indexed `.nom` documents whose relative paths updated inside the renamed subtree.
    pub moved_document_count: usize,
    /// Normalized relative folder path after renaming.
    pub new_relative_path: String,
    /// Normalized relative folder path before renaming.
    pub old_relative_path: String,
}

/// Verified filesystem paths prepared for an in-place folder rename inside a vault.
pub(crate) struct ResolvedFolderRename {
    /// True when renaming changes only letter case of the same directory on a case-insensitive filesystem.
    pub(crate) is_case_only_same_dir: bool,
    /// Verified non-symlink source directory path inside the vault.
    pub(crate) source_absolute: PathBuf,
    /// Verified destination directory path inside the same parent directory.
    pub(crate) target_absolute: PathBuf,
}

/// Binary vault file payload encoded as base64 for transport-agnostic plugin previews.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VaultBinaryFile {
    /// RFC 4648 base64 representation of the file bytes.
    pub bytes_base64: String,
    /// Base file name without folder prefix.
    pub file_name: String,
    /// Inferred MIME content type.
    pub mime_type: String,
    /// Normalized relative vault path.
    pub relative_path: String,
    /// Exact byte length of the raw file.
    pub size_bytes: u64,
}

/// Lightweight entry describing any non-hidden regular file discovered inside a vault.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VaultFileEntry {
    /// Stable document ID when this entry is an indexed `.nom` file.
    pub document_id: Option<String>,
    /// Base file name without folder prefix.
    pub file_name: String,
    /// True when the file ends with `.nom`.
    pub is_nom: bool,
    /// Normalized relative path using forward slashes.
    pub relative_path: String,
    /// File size in bytes on disk.
    pub size_bytes: u64,
}

/// Discovers all non-hidden regular files in `vault_root`, associating indexed `.nom` IDs.
///
/// # Errors
///
/// Returns [`CoreError`] when directory traversal or path validation fails.
pub(crate) fn discover_vault_files(
    vault_root: &Path,
    documents: &[DocumentSummary],
) -> Result<Vec<VaultFileEntry>, CoreError> {
    let mut doc_id_by_path = HashMap::with_capacity(documents.len());
    for summary in documents {
        doc_id_by_path.insert(summary.relative_path.as_str(), summary.id.as_str());
    }

    let mut pending = vec![vault_root.to_path_buf()];
    let mut discovered = Vec::new();
    while let Some(directory) = pending.pop() {
        scan_dir_for_files(
            vault_root,
            &directory,
            &doc_id_by_path,
            &mut pending,
            &mut discovered,
        )?;
    }

    discovered.sort_by(|left, right| left.relative_path.cmp(&right.relative_path));
    Ok(discovered)
}

/// Encodes `bytes` into an RFC 4648 base64 UTF-8 string without line wrapping.
#[must_use]
pub(crate) fn encode_base64(bytes: &[u8]) -> String {
    library_encode_base64(bytes)
}

/// Validates and prepares a contained move destination path inside `vault_root`.
///
/// Rejects existing targets (except case-only renames resolving to the same canonical file on
/// case-insensitive filesystems) and rejects symlinked ancestor directories before and after
/// creating missing parent directories.
///
/// # Errors
///
/// Returns [`CoreError::TargetPathExists`] if the destination already exists,
/// [`CoreError::InvalidRelativeVaultPath`] on symlink escape, or [`CoreError::Io`] on OS errors.
pub(crate) fn ensure_safe_move_target(
    vault_root: &Path,
    source_absolute: &Path,
    source_relative: &str,
    target_relative: &str,
) -> Result<PathBuf, CoreError> {
    let canonical_root = fs::canonicalize(vault_root)?;
    let target_absolute = vault_root.join(target_relative);

    if let Ok(target_metadata) = fs::symlink_metadata(&target_absolute) {
        if target_metadata.file_type().is_symlink() {
            return Err(CoreError::InvalidRelativeVaultPath);
        }
        let is_case_only_same_file = source_relative != target_relative
            && source_relative.eq_ignore_ascii_case(target_relative)
            && fs::canonicalize(&target_absolute).ok() == Some(source_absolute.to_path_buf());
        if !is_case_only_same_file {
            return Err(CoreError::TargetPathExists);
        }
    }

    ensure_contained_target_parent(&canonical_root, vault_root, target_relative)?;
    Ok(target_absolute)
}

/// Extracts the base file name segment from a normalized forward-slash relative path.
#[must_use]
pub(crate) fn extract_file_name(relative_path: &str) -> String {
    extract_relative_file_name(relative_path).to_owned()
}

/// Extracts the full normalized relative parent folder path (empty string at vault root).
#[must_use]
pub(crate) fn extract_folder_path(relative_path: &str) -> String {
    extract_relative_parent_folder(relative_path).to_owned()
}

/// Infers a safe `Content-Type` header string for a plugin asset or vault file path.
#[must_use]
pub(crate) fn mime_type_for_path(path: &str) -> &'static str {
    let Some(dot_index) = path.rfind('.') else {
        return "application/octet-stream";
    };
    let extension = &path[dot_index..];
    if extension.eq_ignore_ascii_case(".js") || extension.eq_ignore_ascii_case(".mjs") {
        "text/javascript; charset=utf-8"
    } else if extension.eq_ignore_ascii_case(".css") {
        "text/css; charset=utf-8"
    } else if extension.eq_ignore_ascii_case(".json") {
        "application/json; charset=utf-8"
    } else if extension.eq_ignore_ascii_case(".pdf") {
        "application/pdf"
    } else if extension.eq_ignore_ascii_case(".svg") {
        "image/svg+xml"
    } else if extension.eq_ignore_ascii_case(".png") {
        "image/png"
    } else if extension.eq_ignore_ascii_case(".jpg") || extension.eq_ignore_ascii_case(".jpeg") {
        "image/jpeg"
    } else if extension.eq_ignore_ascii_case(".txt")
        || extension.eq_ignore_ascii_case(".md")
        || extension.eq_ignore_ascii_case(".nom")
    {
        "text/plain; charset=utf-8"
    } else {
        "application/octet-stream"
    }
}

/// Moves or renames a non-`.nom` regular file strictly inside `vault_root`.
///
/// # Errors
///
/// Returns [`CoreError`] when either path targets `.nom`, the source is missing or symlinked,
/// the target already exists or escapes containment, or the rename fails.
pub(crate) fn move_non_nom_vault_file(
    vault_root: &Path,
    source: &RelativeVaultPath,
    target: &RelativeVaultPath,
) -> Result<MovedVaultFile, CoreError> {
    if has_nom_extension(source.as_str()) || has_nom_extension(target.as_str()) {
        return Err(CoreError::InvalidRelativeVaultPath);
    }

    let source_absolute = resolve_contained_vault_file(vault_root, source)?;
    if source == target {
        let size_bytes = fs::metadata(&source_absolute)?.len();
        return Ok(MovedVaultFile {
            document: None,
            document_id: None,
            file_name: extract_file_name(target.as_str()),
            is_nom: false,
            new_relative_path: target.as_str().to_owned(),
            old_relative_path: source.as_str().to_owned(),
            size_bytes,
        });
    }

    let target_absolute = ensure_safe_move_target(
        vault_root,
        &source_absolute,
        source.as_str(),
        target.as_str(),
    )?;
    fs::rename(&source_absolute, &target_absolute)?;
    let size_bytes = fs::metadata(&target_absolute)?.len();

    Ok(MovedVaultFile {
        document: None,
        document_id: None,
        file_name: extract_file_name(target.as_str()),
        is_nom: false,
        new_relative_path: target.as_str().to_owned(),
        old_relative_path: source.as_str().to_owned(),
        size_bytes,
    })
}

/// Moves or renames an unindexed invalid `.nom` file strictly inside `vault_root`.
///
/// # Errors
///
/// Returns [`CoreError`] when either path is non-`.nom`, the source is missing or symlinked,
/// the target already exists or escapes containment, or the rename fails.
pub(crate) fn move_unindexed_nom_vault_file(
    vault_root: &Path,
    source: &RelativeVaultPath,
    target: &RelativeVaultPath,
) -> Result<MovedVaultFile, CoreError> {
    if !has_nom_extension(source.as_str()) || !has_nom_extension(target.as_str()) {
        return Err(CoreError::InvalidRelativeNomPath);
    }

    let source_absolute = resolve_contained_vault_file(vault_root, source)?;
    if source == target {
        let size_bytes = fs::metadata(&source_absolute)?.len();
        return Ok(MovedVaultFile {
            document: None,
            document_id: None,
            file_name: extract_file_name(target.as_str()),
            is_nom: true,
            new_relative_path: target.as_str().to_owned(),
            old_relative_path: source.as_str().to_owned(),
            size_bytes,
        });
    }

    let target_absolute = ensure_safe_move_target(
        vault_root,
        &source_absolute,
        source.as_str(),
        target.as_str(),
    )?;
    fs::rename(&source_absolute, &target_absolute)?;
    let size_bytes = fs::metadata(&target_absolute)?.len();

    Ok(MovedVaultFile {
        document: None,
        document_id: None,
        file_name: extract_file_name(target.as_str()),
        is_nom: true,
        new_relative_path: target.as_str().to_owned(),
        old_relative_path: source.as_str().to_owned(),
        size_bytes,
    })
}

/// Validates source containment and checks for exact or case-insensitive sibling conflicts before
/// renaming a folder inside `vault_root`.
///
/// # Errors
///
/// Returns [`CoreError::FolderNotFound`], [`CoreError::FolderAlreadyExists`],
/// [`CoreError::TargetPathIsFile`], [`CoreError::InvalidRelativeFolderPath`], or [`CoreError::Io`].
pub(crate) fn prepare_contained_folder_rename(
    vault_root: &Path,
    source_folder: &RelativeFolderPath,
    target_folder: &RelativeFolderPath,
) -> Result<ResolvedFolderRename, CoreError> {
    let canonical_root = fs::canonicalize(vault_root)?;
    let (source_absolute, canonical_source) =
        resolve_contained_vault_folder(&canonical_root, vault_root, source_folder)?;
    let target_absolute = vault_root.join(target_folder.as_str());
    if source_folder == target_folder {
        return Ok(ResolvedFolderRename {
            is_case_only_same_dir: false,
            source_absolute,
            target_absolute,
        });
    }

    let Some(parent_directory) = source_absolute.parent() else {
        return Err(CoreError::InvalidRelativeFolderPath);
    };
    let source_name = extract_relative_file_name(source_folder.as_str());
    let target_name = extract_relative_file_name(target_folder.as_str());
    let is_case_only_same_dir = inspect_direct_folder_rename_target(
        &canonical_source,
        source_name,
        target_name,
        &target_absolute,
    )?;
    ensure_no_case_insensitive_sibling_conflict(
        parent_directory,
        &canonical_source,
        source_name,
        target_name,
    )?;

    Ok(ResolvedFolderRename {
        is_case_only_same_dir,
        source_absolute,
        target_absolute,
    })
}

/// Reads at most `max_bytes` from an already-validated file path on disk.
///
/// # Errors
///
/// Returns [`CoreError`] when metadata checks fail, the file exceeds `max_bytes`, or reading fails.
pub(crate) fn read_bounded_bytes(path: &Path, max_bytes: usize) -> Result<Vec<u8>, CoreError> {
    let metadata = fs::metadata(path)?;
    let length = usize::try_from(metadata.len()).unwrap_or(usize::MAX);
    if length > max_bytes {
        return Err(CoreError::RawTextFileTooLarge {
            length,
            max_length: max_bytes,
        });
    }
    Ok(fs::read(path)?)
}

/// Reads a bounded UTF-8 raw text file enforcing [`MAX_RAW_TEXT_FILE_BYTES`].
///
/// # Errors
///
/// Returns [`CoreError`] when size bounds, UTF-8 validity, or filesystem reading fails.
pub(crate) fn read_bounded_raw_text(path: &Path) -> Result<String, CoreError> {
    let max_bytes = usize::try_from(MAX_RAW_TEXT_FILE_BYTES).unwrap_or(2 * 1024 * 1024);
    let metadata = fs::metadata(path)?;
    let length = usize::try_from(metadata.len()).unwrap_or(usize::MAX);
    if length > max_bytes {
        return Err(CoreError::RawTextFileTooLarge {
            length,
            max_length: max_bytes,
        });
    }
    Ok(fs::read_to_string(path)?)
}

/// Reads the leading [`TEXT_SNIFF_BYTES`] prefix and exact file size for classification.
///
/// # Errors
///
/// Returns [`CoreError`] when opening or reading the target file fails.
pub(crate) fn read_classification_sample(path: &Path) -> Result<(Vec<u8>, u64), CoreError> {
    let metadata = fs::metadata(path)?;
    let size_bytes = metadata.len();
    let sample_cap = usize::try_from(size_bytes)
        .unwrap_or(TEXT_SNIFF_BYTES)
        .min(TEXT_SNIFF_BYTES);
    let mut sample = vec![0_u8; sample_cap];
    let mut file = File::open(path)?;
    let bytes_read = file.read(&mut sample)?;
    sample.truncate(bytes_read);
    Ok((sample, size_bytes))
}

/// Renames a verified directory on disk, using a reversible two-step sibling rename for case-only
/// renames on case-insensitive filesystems.
///
/// # Errors
///
/// Returns [`CoreError::FolderNotFound`], [`CoreError::FolderAlreadyExists`],
/// [`CoreError::TargetPathIsFile`], [`CoreError::InvalidRelativeFolderPath`], or [`CoreError::Io`].
pub(crate) fn rename_directory_on_disk(
    source_absolute: &Path,
    target_absolute: &Path,
    use_two_step_case_rename: bool,
) -> Result<(), CoreError> {
    if !use_two_step_case_rename {
        return fs::rename(source_absolute, target_absolute)
            .map_err(|error| map_folder_rename_io_error(error, target_absolute));
    }

    let Some(parent_directory) = source_absolute.parent() else {
        return Err(CoreError::InvalidRelativeFolderPath);
    };
    let temporary_path = allocate_temp_folder_rename_path(parent_directory)?;
    fs::rename(source_absolute, &temporary_path)
        .map_err(|error| map_folder_rename_io_error(error, target_absolute))?;
    if let Err(error) = fs::rename(&temporary_path, target_absolute) {
        let _ = fs::rename(&temporary_path, source_absolute);
        return Err(map_folder_rename_io_error(error, target_absolute));
    }
    Ok(())
}

/// Resolves and canonicalizes an existing regular non-symlink file strictly contained inside `vault_root`.
///
/// # Errors
///
/// Returns [`CoreError::FileNotFound`] if missing or [`CoreError::InvalidRelativeVaultPath`] on escape or symlink.
pub(crate) fn resolve_contained_vault_file(
    vault_root: &Path,
    relative_path: &RelativeVaultPath,
) -> Result<PathBuf, CoreError> {
    let canonical_root = fs::canonicalize(vault_root)?;
    let candidate = vault_root.join(relative_path.as_str());
    let link_metadata = match fs::symlink_metadata(&candidate) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == ErrorKind::NotFound => return Err(CoreError::FileNotFound),
        Err(error) => return Err(CoreError::Io(error)),
    };
    if link_metadata.file_type().is_symlink() {
        return Err(CoreError::InvalidRelativeVaultPath);
    }
    let canonical_target = fs::canonicalize(&candidate)?;
    if !canonical_target.starts_with(&canonical_root) || !canonical_target.is_file() {
        return Err(CoreError::InvalidRelativeVaultPath);
    }
    Ok(canonical_target)
}

/// Validates and atomically writes an unmodified raw UTF-8 text file inside `vault_root`.
///
/// # Errors
///
/// Returns [`CoreError`] when the path targets `.nom`, violates bounds or containment, or I/O fails.
pub(crate) fn save_raw_text_in_vault(
    vault_root: &Path,
    raw_relative_path: &str,
    content: &str,
    sync_rules: ResolvedSyncRules,
) -> Result<RawTextFileDetail, CoreError> {
    let relative_path = RelativeVaultPath::parse(raw_relative_path)?;
    if has_nom_extension(relative_path.as_str()) {
        return Err(CoreError::InvalidRawTextPath);
    }

    let max_bytes = usize::try_from(MAX_RAW_TEXT_FILE_BYTES).unwrap_or(2 * 1024 * 1024);
    if content.len() > max_bytes {
        return Err(CoreError::RawTextFileTooLarge {
            length: content.len(),
            max_length: max_bytes,
        });
    }
    if content.as_bytes().contains(&0) {
        return Err(CoreError::RawTextInvalidContent);
    }

    let target_path = resolve_contained_vault_file(vault_root, &relative_path)?;
    write_raw_text_atomically(&target_path, content)?;

    Ok(RawTextFileDetail {
        content: content.to_owned(),
        file_name: extract_file_name(relative_path.as_str()),
        relative_path: relative_path.as_str().to_owned(),
        size_bytes: u64::try_from(content.len()).unwrap_or(u64::MAX),
        sync_rules,
    })
}

/// Allocates a non-existent hidden temporary sibling path for two-step case-only folder renames.
fn allocate_temp_folder_rename_path(parent_directory: &Path) -> Result<PathBuf, CoreError> {
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |duration| duration.as_nanos());
    for attempt in 0..32_u32 {
        let candidate =
            parent_directory.join(format!(".stratomicon-folder-rename-{stamp}-{attempt}"));
        match fs::symlink_metadata(&candidate) {
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(candidate),
            Ok(_) => {}
            Err(error) => return Err(CoreError::Io(error)),
        }
    }
    Err(CoreError::FolderAlreadyExists)
}

/// Maps an existing target entry's [`FileType`] into a specific folder-rename conflict error.
fn classify_file_type_conflict(file_type: FileType) -> CoreError {
    if file_type.is_symlink() {
        CoreError::InvalidRelativeFolderPath
    } else if file_type.is_dir() {
        CoreError::FolderAlreadyExists
    } else if file_type.is_file() {
        CoreError::TargetPathIsFile
    } else {
        CoreError::InvalidRelativeFolderPath
    }
}

/// Ensures every ancestor directory of `target_relative` inside `vault_root` is non-symlinked
/// and canonically contained within `canonical_root`, creating missing subdirectories as needed.
fn ensure_contained_target_parent(
    canonical_root: &Path,
    vault_root: &Path,
    target_relative: &str,
) -> Result<(), CoreError> {
    let parent_relative = extract_relative_parent_folder(target_relative);
    if parent_relative.is_empty() {
        return Ok(());
    }

    let mut current = vault_root.to_path_buf();
    for segment in parent_relative.split('/') {
        current.push(segment);
        match fs::symlink_metadata(&current) {
            Ok(metadata) => {
                if metadata.file_type().is_symlink() || !metadata.is_dir() {
                    return Err(CoreError::InvalidRelativeVaultPath);
                }
            }
            Err(error) if error.kind() == ErrorKind::NotFound => {
                fs::create_dir(&current)?;
            }
            Err(error) => return Err(CoreError::Io(error)),
        }
    }

    let canonical_parent = fs::canonicalize(&current)?;
    if !canonical_parent.starts_with(canonical_root) || !canonical_parent.is_dir() {
        return Err(CoreError::InvalidRelativeVaultPath);
    }
    Ok(())
}

/// Rejects any distinct sibling in `parent_directory` whose name matches `target_name` case-insensitively.
fn ensure_no_case_insensitive_sibling_conflict(
    parent_directory: &Path,
    canonical_source: &Path,
    source_name: &str,
    target_name: &str,
) -> Result<(), CoreError> {
    let target_lower = target_name.to_lowercase();
    for entry_result in fs::read_dir(parent_directory)? {
        let entry = entry_result?;
        let file_name = entry.file_name();
        let Some(name_str) = file_name.to_str() else {
            continue;
        };
        if name_str == source_name || name_str.to_lowercase() != target_lower {
            continue;
        }
        if fs::canonicalize(entry.path()).ok().as_deref() == Some(canonical_source) {
            continue;
        }
        return Err(classify_file_type_conflict(entry.file_type()?));
    }
    Ok(())
}

/// Inspects `target_absolute` directly and returns whether it is the same directory differing only in case.
fn inspect_direct_folder_rename_target(
    canonical_source: &Path,
    source_name: &str,
    target_name: &str,
    target_absolute: &Path,
) -> Result<bool, CoreError> {
    let target_metadata = match fs::symlink_metadata(target_absolute) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(CoreError::Io(error)),
    };
    if target_metadata.file_type().is_symlink() {
        return Err(CoreError::InvalidRelativeFolderPath);
    }
    let is_case_only_same_dir = source_name != target_name
        && source_name.to_lowercase() == target_name.to_lowercase()
        && fs::canonicalize(target_absolute).ok().as_deref() == Some(canonical_source);
    if is_case_only_same_dir {
        return Ok(true);
    }
    Err(classify_file_type_conflict(target_metadata.file_type()))
}

/// Translates OS rename errors into typed folder-rename conflict or missing-folder errors.
fn map_folder_rename_io_error(error: IoError, target_absolute: &Path) -> CoreError {
    if error.kind() == ErrorKind::NotFound {
        return CoreError::FolderNotFound;
    }
    if error.kind() == ErrorKind::AlreadyExists {
        return fs::symlink_metadata(target_absolute)
            .map_or(CoreError::FolderAlreadyExists, |metadata| {
                classify_file_type_conflict(metadata.file_type())
            });
    }
    CoreError::Io(error)
}

/// Records one discovered regular vault file while enforcing [`MAX_VAULT_LISTED_FILES`].
fn record_discovered_file(
    vault_root: &Path,
    entry_path: &Path,
    doc_id_by_path: &HashMap<&str, &str>,
    discovered: &mut Vec<VaultFileEntry>,
) -> Result<(), CoreError> {
    if discovered.len() >= MAX_VAULT_LISTED_FILES {
        return Err(CoreError::VaultFileLimitExceeded {
            max_files: MAX_VAULT_LISTED_FILES,
        });
    }
    let relative = entry_path
        .strip_prefix(vault_root)
        .map_err(|_| CoreError::InvalidRelativeVaultPath)?;
    let Some(relative_str) = relative.to_str() else {
        return Ok(());
    };
    let Ok(validated) = RelativeVaultPath::parse(relative_str) else {
        return Ok(());
    };
    let metadata = fs::metadata(entry_path)?;
    let normalized = validated.as_str();
    let is_nom = has_nom_extension(normalized);
    let document_id = doc_id_by_path.get(normalized).map(|id| (*id).to_owned());

    discovered.push(VaultFileEntry {
        document_id,
        file_name: extract_file_name(normalized),
        is_nom,
        relative_path: normalized.to_owned(),
        size_bytes: metadata.len(),
    });
    Ok(())
}

/// Resolves an existing non-symlink directory strictly contained inside `canonical_root`.
fn resolve_contained_vault_folder(
    canonical_root: &Path,
    vault_root: &Path,
    folder_path: &RelativeFolderPath,
) -> Result<(PathBuf, PathBuf), CoreError> {
    let mut current = vault_root.to_path_buf();
    for segment in folder_path.as_str().split('/') {
        current.push(segment);
        match fs::symlink_metadata(&current) {
            Ok(metadata) => {
                if metadata.file_type().is_symlink() || !metadata.is_dir() {
                    return Err(CoreError::InvalidRelativeFolderPath);
                }
            }
            Err(error) if error.kind() == ErrorKind::NotFound => {
                return Err(CoreError::FolderNotFound);
            }
            Err(error) => return Err(CoreError::Io(error)),
        }
    }

    let canonical_folder = fs::canonicalize(&current)?;
    if !canonical_folder.starts_with(canonical_root)
        || canonical_folder == canonical_root
        || !canonical_folder.is_dir()
    {
        return Err(CoreError::InvalidRelativeFolderPath);
    }
    Ok((current, canonical_folder))
}

/// Scans direct children of `directory`, queuing subdirectories and recording regular files.
fn scan_dir_for_files(
    vault_root: &Path,
    directory: &Path,
    doc_id_by_path: &HashMap<&str, &str>,
    pending: &mut Vec<PathBuf>,
    discovered: &mut Vec<VaultFileEntry>,
) -> Result<(), CoreError> {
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
        let entry_path = entry.path();
        if file_type.is_dir() {
            pending.push(entry_path);
        } else if file_type.is_file() {
            record_discovered_file(vault_root, &entry_path, doc_id_by_path, discovered)?;
        }
    }
    Ok(())
}

/// Writes UTF-8 content to `target_path` via a sibling temporary file and atomic rename.
fn write_raw_text_atomically(target_path: &Path, content: &str) -> Result<(), CoreError> {
    let Some(parent_directory) = target_path.parent() else {
        return Err(CoreError::InvalidRelativeVaultPath);
    };
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |duration| duration.as_nanos());
    let temporary_path = parent_directory.join(format!(".stratomicon-raw-tmp-{stamp}"));
    fs::write(&temporary_path, content)?;
    if let Err(error) = fs::rename(&temporary_path, target_path) {
        let _ = fs::remove_file(&temporary_path);
        return Err(CoreError::Io(error));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_encoder_and_mime_detector_cover_standard_cases() {
        assert_eq!(encode_base64(b""), "");
        assert_eq!(encode_base64(b"f"), "Zg==");
        assert_eq!(encode_base64(b"fo"), "Zm8=");
        assert_eq!(encode_base64(b"foo"), "Zm9v");
        assert_eq!(encode_base64(b"%PDF-1.7"), "JVBERi0xLjc=");

        assert_eq!(
            mime_type_for_path("ui/pdf-viewer.js"),
            "text/javascript; charset=utf-8"
        );
        assert_eq!(
            mime_type_for_path("ui/pdf-viewer.css"),
            "text/css; charset=utf-8"
        );
        assert_eq!(mime_type_for_path("docs/paper.PDF"), "application/pdf");
        assert_eq!(
            mime_type_for_path("dump/archive.bin"),
            "application/octet-stream"
        );
    }

    #[test]
    fn extract_folder_path_handles_root_single_and_deep_relative_paths() {
        assert_eq!(extract_folder_path("file.pdf"), "");
        assert_eq!(extract_folder_path(""), "");
        assert_eq!(extract_folder_path("docs/manual.pdf"), "docs");
        assert_eq!(
            extract_folder_path("notes/daily/friday/file.pdf"),
            "notes/daily/friday"
        );
    }
}
