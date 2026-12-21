// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Vault snapshots, external reconciliation outcomes, seeding, folder scanning, and validation helpers.

use std::ffi::OsString;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use stratomicon_library::nom_base::model::MAX_FILE_BYTES;
use stratomicon_library::nom_base::{parse_nom_base_str, serialize_nom_base, FileNode};
use stratomicon_library::rewrite_relative_path_prefix;
use stratomicon_plugin::ActiveCoreVaultSeed;
use stratomicon_ruleset::{
    check_ruleset, validate, CompileError, CompiledRegistry, EntityValidationStatus,
    ValidationReport,
};

use crate::error::CoreError;
use crate::fs_util::{read_regular_file_bounded_utf8, write_utf8_atomically};
use crate::nom::{format_blocking_validation_detail, EntitySummary, IndexStats};
use crate::runtime::{
    strip_nom_extension, RelativeFolderPath, RelativeNomPath, EXTERNAL_PLUGINS_SUBDIRECTORY,
    INTERNAL_METADATA_DIRECTORY,
};
use crate::storage::files::VaultFileEntry;

/// Maximum number of non-hidden directories scanned inside a single vault.
pub(super) const MAX_VAULT_FOLDERS: usize = 5_000;

/// Fallback filename stem used when creating an entity with an empty or unsanitizable title.
const DEFAULT_UNTITLED_STEM: &str = "Untitled";

/// Maximum UTF-8 byte length for a filename stem derived from a requested entity title.
const MAX_DERIVED_FILENAME_STEM_BYTES: usize = 200;

/// High-level vault snapshot returned after opening or switching a vault.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VaultSnapshot {
    /// Indexed summaries for all Layer-1-valid `.nom` entities in the vault.
    pub entities: Vec<EntitySummary>,
    /// Sorted list of all non-hidden regular files in the vault (`.nom` and non-`.nom`).
    pub files: Vec<VaultFileEntry>,
    /// Sorted normalized relative paths of all non-hidden folders in the vault.
    pub folders: Vec<String>,
    /// Aggregate `SQLite` index statistics.
    pub stats: IndexStats,
    /// Normalized local vault directory path.
    pub vault_path: String,
}

/// Outcome produced when reconciling an external `.nom` file change against the `SQLite` index.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) enum ExternalNomReconcile {
    /// A new `.nom` file was parsed and inserted into the index.
    Created {
        /// Root `<entity_directive>` name of the discovered entity.
        entity_directive: String,
        /// Stable 10-character Base62 entity identifier.
        entity_id: String,
        /// Normalized relative `.nom` file path.
        relative_path: String,
    },
    /// A previously indexed `.nom` file was removed from disk and deleted from the index.
    Deleted {
        /// Stable identifier of the removed entity.
        entity_id: String,
        /// Normalized relative `.nom` file path.
        relative_path: String,
    },
    /// A `.nom` file on disk failed Layer 1 parsing or collided on entity ID and was removed from the index.
    Invalidated {
        /// Normalized relative `.nom` file path.
        relative_path: String,
    },
    /// An existing entity identifier appeared at a different `.nom` path.
    Moved {
        /// Stable entity identifier.
        entity_id: String,
        /// Normalized relative `.nom` path after relocation.
        new_relative_path: String,
        /// Normalized relative `.nom` path before relocation.
        old_relative_path: String,
    },
    /// File was absent on disk and not present in the index.
    Unchanged,
    /// An existing `.nom` file changed on disk and was re-indexed in place.
    Updated {
        /// Stable entity identifier.
        entity_id: String,
        /// Normalized relative `.nom` file path.
        relative_path: String,
    },
}

/// Ensures the vault root, `.stratomicon/`, and `.stratomicon/plugins/` directories exist.
///
/// # Errors
///
/// Returns [`CoreError::Io`] if directory creation fails.
pub(crate) fn ensure_vault_directories(vault_root: &Path) -> Result<(), CoreError> {
    fs::create_dir_all(vault_root)?;
    let internal_dir = vault_root.join(INTERNAL_METADATA_DIRECTORY);
    fs::create_dir_all(&internal_dir)?;
    fs::create_dir_all(internal_dir.join(EXTERNAL_PLUGINS_SUBDIRECTORY))?;
    Ok(())
}

/// Collects isolated `STRAT-RULESET 0.5.0` authoring errors when `file.entity.directive == "ruleset"`.
pub(super) fn collect_ruleset_authoring_errors(file: &FileNode) -> Vec<CompileError> {
    if file.entity.directive != "ruleset" {
        return Vec::new();
    }
    check_ruleset(file, None).err().unwrap_or_default()
}

/// Derives a safe cross-platform readable `.nom` filename stem from an arbitrary title string.
pub(super) fn derive_filename_stem_from_title(raw_title: &str) -> String {
    let capacity = raw_title.len().min(MAX_DERIVED_FILENAME_STEM_BYTES);
    let mut sanitized = String::with_capacity(capacity);
    let mut previous_was_space = true;

    for character in raw_title.chars() {
        let is_forbidden = character.is_control()
            || matches!(
                character,
                '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|'
            );
        if is_forbidden || character.is_whitespace() {
            if !previous_was_space && sanitized.len() < MAX_DERIVED_FILENAME_STEM_BYTES {
                sanitized.push(' ');
                previous_was_space = true;
            }
            continue;
        }
        if sanitized.len() + character.len_utf8() > MAX_DERIVED_FILENAME_STEM_BYTES {
            break;
        }
        sanitized.push(character);
        previous_was_space = false;
    }

    let cleaned = sanitized.trim().trim_start_matches(['.', ' ']).trim();
    if cleaned.is_empty() {
        DEFAULT_UNTITLED_STEM.to_owned()
    } else {
        cleaned.to_owned()
    }
}

/// Checks whether `vault_root` already contains at least one non-hidden `.nom` file.
pub(super) fn directory_has_nom_files(vault_root: &Path) -> Result<bool, CoreError> {
    let mut pending = vec![vault_root.to_path_buf()];
    while let Some(directory) = pending.pop() {
        if scan_dir_for_any_nom(&directory, &mut pending)? {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Discovers all non-hidden directories inside `vault_root` sorted lexicographically.
pub(super) fn discover_vault_folders(vault_root: &Path) -> Result<Vec<String>, CoreError> {
    let mut pending = vec![vault_root.to_path_buf()];
    let mut discovered = Vec::new();
    while let Some(directory) = pending.pop() {
        scan_dir_for_folders(vault_root, &directory, &mut pending, &mut discovered)?;
    }
    discovered.sort_unstable();
    Ok(discovered)
}

/// Enforces Decision 4A on structured entity writes: validates once, rejects Layer 2 `Error`
/// diagnostics when `entity_status == Matched`, and returns the computed [`ValidationReport`].
pub(super) fn enforce_structured_ruleset_validation(
    file: &FileNode,
    registry: &CompiledRegistry,
) -> Result<ValidationReport, CoreError> {
    let report = validate(file, registry);
    if matches!(report.entity_status, EntityValidationStatus::Matched { .. }) && report.has_errors()
    {
        return Err(CoreError::SchemaValidationFailed {
            detail: format_blocking_validation_detail(&report),
        });
    }
    Ok(report)
}

/// Reads a bounded regular non-symlink `.nom` file from disk enforcing [`MAX_FILE_BYTES`].
pub(super) fn read_bounded_nom_file(path: &Path) -> Result<String, CoreError> {
    read_regular_file_bounded_utf8(path, MAX_FILE_BYTES, |length, max_length| {
        CoreError::NomFileTooLarge { length, max_length }
    })
}

/// Removes a file from disk if present, ignoring `NotFound`.
pub(super) fn remove_file_if_exists(path: &Path) -> Result<(), CoreError> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        Err(error) => Err(CoreError::Io(error)),
    }
}

/// Removes optional `SQLite` WAL/SHM sidecar files for `database_path`, ignoring `NotFound`.
pub(super) fn remove_sqlite_sidecar_files(database_path: &Path) -> Result<(), CoreError> {
    for suffix in ["-wal", "-shm"] {
        let mut sidecar = OsString::from(database_path.as_os_str());
        sidecar.push(suffix);
        remove_file_if_exists(Path::new(&sidecar))?;
    }
    Ok(())
}

/// Validates and writes active Core plugin starter `.nom` seeds into an empty `vault_root`.
pub(super) fn seed_vault_from_core_plugins(
    vault_root: &Path,
    seeds: &[ActiveCoreVaultSeed],
) -> Result<(), CoreError> {
    for seed in seeds {
        let validated_target = RelativeNomPath::parse(&seed.target)?;
        let parsed = parse_nom_base_str(&seed.raw_nom)?;
        let canonical = serialize_nom_base(&parsed)?;
        let target_path = vault_root.join(validated_target.as_str());
        if let Some(parent_directory) = target_path.parent() {
            fs::create_dir_all(parent_directory)?;
        }
        write_file_atomically(&target_path, &canonical)?;
    }
    Ok(())
}

/// Verifies every descendant folder path under `old_folder` remains valid after prefix rewrite.
pub(super) fn validate_descendant_folder_paths(
    all_folders: &[String],
    old_folder: &str,
    new_folder: &str,
) -> Result<(), CoreError> {
    for folder in all_folders {
        if let Some(rewritten) = rewrite_relative_path_prefix(folder, old_folder, new_folder) {
            let _ = RelativeFolderPath::parse(&rewritten)?;
        }
    }
    Ok(())
}

/// Atomically writes UTF-8 `.nom` content via sibling temporary file rename.
pub(super) fn write_file_atomically(target_path: &Path, content: &str) -> Result<(), CoreError> {
    write_utf8_atomically(
        target_path,
        "stratomicon-nom-tmp",
        ".nom",
        content,
        true,
        CoreError::InvalidRelativeNomPath,
    )
}

/// Validates and records one discovered folder path enforcing [`MAX_VAULT_FOLDERS`].
fn record_discovered_folder(
    vault_root: &Path,
    entry_path: PathBuf,
    pending: &mut Vec<PathBuf>,
    discovered: &mut Vec<String>,
) -> Result<(), CoreError> {
    let Ok(relative) = entry_path.strip_prefix(vault_root) else {
        return Ok(());
    };
    let Some(relative_str) = relative.to_str() else {
        return Ok(());
    };
    let Ok(validated) = RelativeFolderPath::parse(relative_str) else {
        return Ok(());
    };
    if discovered.len() >= MAX_VAULT_FOLDERS {
        return Err(CoreError::VaultFileLimitExceeded {
            max_files: MAX_VAULT_FOLDERS,
        });
    }
    discovered.push(validated.as_str().to_owned());
    pending.push(entry_path);
    Ok(())
}

/// Scans one directory for any non-hidden `.nom` file, queueing subdirectories.
fn scan_dir_for_any_nom(directory: &Path, pending: &mut Vec<PathBuf>) -> Result<bool, CoreError> {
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
        if file_type.is_dir() {
            pending.push(entry.path());
        } else if file_type.is_file() && strip_nom_extension(name_str).is_some() {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Scans one directory for non-hidden child folders, enforcing [`MAX_VAULT_FOLDERS`].
fn scan_dir_for_folders(
    vault_root: &Path,
    directory: &Path,
    pending: &mut Vec<PathBuf>,
    discovered: &mut Vec<String>,
) -> Result<(), CoreError> {
    for entry_result in fs::read_dir(directory)? {
        let entry = entry_result?;
        let file_type = entry.file_type()?;
        if file_type.is_symlink() || !file_type.is_dir() {
            continue;
        }
        let file_name = entry.file_name();
        let Some(name_str) = file_name.to_str() else {
            continue;
        };
        if name_str.starts_with('.') {
            continue;
        }
        record_discovered_folder(vault_root, entry.path(), pending, discovered)?;
    }
    Ok(())
}
