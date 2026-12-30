// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Known-vault registry persistence (`settings.json` `global:vaults`) and safe directory mutations.

use std::fs::{self, OpenOptions};
use std::io::{self, ErrorKind};
use std::path::Path;

use stratomicon_library::{generate_unique_entity_id, is_valid_folder_name, NomUtcTimestamp};

use crate::error::CoreError;
use crate::fs_util::{
    is_symlink_file_type, open_regular_file_nofollow, rename_with_retry,
    segments_eq_case_insensitive, verify_existing_non_symlink_directory,
};
use crate::runtime::VaultPath;
use crate::settings::{SettingsService, StoredVaultRecord};

use super::open_vault::VaultSnapshot;

/// Maximum number of registered vaults stored inside `global:vaults`.
pub const MAX_KNOWN_VAULTS: usize = crate::settings::MAX_KNOWN_VAULTS;

/// Maximum permitted byte length for a single vault folder name.
pub const MAX_VAULT_NAME_BYTES: usize = 128;

/// Maximum depth permitted during recursive fallback directory copies across devices.
const MAX_COPY_DEPTH: usize = 64;

/// Maximum files copied during a cross-device fallback vault move.
const MAX_COPY_ENTRIES: usize = 50_000;

/// Error message returned when vault relocation encounters a symlinked or non-directory source.
const SYMLINK_SOURCE_DIRECTORY_MESSAGE: &str = "Source directory must not be a symbolic link.";

/// Metadata describing one registered local Stratomicon vault.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VaultEntry {
    /// Stable unique vault identifier preserved across renames and moves.
    pub id: String,
    /// Display name derived from the vault directory basename.
    pub name: String,
    /// Parent directory path displayed beneath the vault name (empty if none).
    pub parent_path: String,
    /// Normalized full directory path of the vault on disk.
    pub path: String,
}

impl VaultEntry {
    /// Constructs a [`VaultEntry`] from a validated identifier and normalized vault path.
    #[must_use]
    pub(crate) fn from_id_and_path(id: String, normalized_path: String) -> Self {
        let (name, parent_path) = split_vault_name_and_parent(&normalized_path);
        Self {
            id,
            name,
            parent_path,
            path: normalized_path,
        }
    }
}

/// Complete response returned after creating, renaming, or moving a registered vault.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VaultMutationResult {
    /// True when the operation changed or reopened the currently active vault.
    pub active_vault_changed: bool,
    /// Refreshed list of known vaults and active vault selection.
    pub registry: VaultRegistrySnapshot,
    /// Fresh [`VaultSnapshot`] when the active vault was opened or reopened.
    pub snapshot: Option<VaultSnapshot>,
    /// Updated metadata entry for the created, renamed, or moved vault.
    pub vault: VaultEntry,
}

/// Complete snapshot of known registered vaults and current active selection.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VaultRegistrySnapshot {
    /// Identifier of the active vault when present in the known vault list.
    pub active_vault_id: Option<String>,
    /// Normalized path of the currently open vault, when one is open.
    pub active_vault_path: Option<String>,
    /// Ordered list of known registered vaults.
    pub vaults: Vec<VaultEntry>,
}

/// Persists a pre-planned [`VaultEntry`] into `settings` and marks it active without changing its ID.
///
/// # Errors
///
/// Returns [`CoreError`] when the maximum vault limit is reached or persisting `settings.json` fails.
pub(crate) fn commit_planned_vault_registration(
    settings: &mut SettingsService,
    planned: &VaultEntry,
    now: NomUtcTimestamp,
) -> Result<VaultEntry, CoreError> {
    let mut snapshot = read_registry_from_settings(settings, Some(&planned.path));
    if let Some(existing) = snapshot
        .vaults
        .iter()
        .find(|entry| is_same_vault_path(&entry.path, &planned.path))
        .cloned()
    {
        write_registry_to_settings(settings, &snapshot.vaults, Some(&existing.id), now)?;
        return Ok(existing);
    }

    if snapshot.vaults.len() >= MAX_KNOWN_VAULTS {
        return Err(CoreError::VaultLimitExceeded {
            max_vaults: MAX_KNOWN_VAULTS,
        });
    }

    let id = if snapshot.vaults.iter().any(|entry| entry.id == planned.id) {
        generate_vault_id(&snapshot.vaults)?
    } else {
        planned.id.clone()
    };
    let created = VaultEntry::from_id_and_path(id.clone(), planned.path.clone());
    snapshot.vaults.push(created.clone());
    write_registry_to_settings(settings, &snapshot.vaults, Some(&id), now)?;
    Ok(created)
}

/// Returns true when `candidate` equals `ancestor` or lies nested inside `ancestor`
/// (comparing Unicode case-insensitively on Windows).
#[must_use]
pub(crate) fn is_same_or_descendant_path(candidate: &str, ancestor: &str) -> bool {
    is_same_or_descendant_path_with_case(candidate, ancestor, cfg!(windows))
}

/// Returns true when `left` and `right` refer to the same normalized vault path
/// (comparing Unicode case-insensitively on Windows).
#[must_use]
pub(crate) fn is_same_vault_path(left: &str, right: &str) -> bool {
    is_same_vault_path_with_case(left, right, cfg!(windows))
}

/// Returns true when `normalized_path` is a bare Windows drive root such as `C:/`.
#[must_use]
pub(crate) fn is_windows_drive_root(normalized_path: &str) -> bool {
    let trimmed = normalized_path.trim_end_matches('/');
    normalized_path.len() > trimmed.len() && is_bare_windows_drive(trimmed)
}

/// Joins a validated parent directory path and single vault folder name into a normalized [`VaultPath`].
///
/// # Errors
///
/// Returns [`CoreError`] when the combined path exceeds bounds or fails path validation.
pub(crate) fn join_parent_and_name(
    parent: &VaultPath,
    validated_name: &str,
) -> Result<VaultPath, CoreError> {
    let parent_str = parent.as_str().trim_end_matches('/');
    let combined = if parent_str.is_empty() {
        format!("/{validated_name}")
    } else {
        format!("{parent_str}/{validated_name}")
    };
    VaultPath::parse(&combined)
}

/// Moves a local directory from `source` to `target`, falling back to bounded copy and remove
/// when `fs::rename` fails across filesystems.
///
/// # Errors
///
/// Returns [`CoreError`] when `source` cannot be moved, `target` already exists, or copy safety
/// limits are exceeded.
pub(crate) fn move_directory_with_fallback(source: &Path, target: &Path) -> Result<(), CoreError> {
    verify_existing_non_symlink_directory(source, SYMLINK_SOURCE_DIRECTORY_MESSAGE)?;
    match rename_with_retry(source, target) {
        Ok(()) => Ok(()),
        Err(rename_error) => {
            if !should_fallback_to_recursive_copy(&rename_error) {
                return Err(CoreError::Io(rename_error));
            }
            fallback_copy_and_remove_directory(source, target)
        }
    }
}

/// Plans registration of `normalized_path` read-only without mutating `settings.json`, verifying
/// [`MAX_KNOWN_VAULTS`] capacity and reusing any existing stable vault ID or allocating a fresh one.
///
/// # Errors
///
/// Returns [`CoreError::VaultLimitExceeded`] when `normalized_path` is unregistered and
/// [`MAX_KNOWN_VAULTS`] vaults are already registered.
pub(crate) fn plan_vault_registration(
    settings: &SettingsService,
    normalized_path: &str,
) -> Result<VaultEntry, CoreError> {
    let snapshot = read_registry_from_settings(settings, None);
    if let Some(existing) = snapshot
        .vaults
        .iter()
        .find(|entry| is_same_vault_path(&entry.path, normalized_path))
        .cloned()
    {
        return Ok(existing);
    }

    if snapshot.vaults.len() >= MAX_KNOWN_VAULTS {
        return Err(CoreError::VaultLimitExceeded {
            max_vaults: MAX_KNOWN_VAULTS,
        });
    }

    let new_id = generate_vault_id(&snapshot.vaults)?;
    Ok(VaultEntry::from_id_and_path(
        new_id,
        normalized_path.to_owned(),
    ))
}

/// Reads the registered vault list and active vault ID directly from `settings` (`global:vaults`).
#[must_use]
pub(crate) fn read_registry_from_settings(
    settings: &SettingsService,
    open_vault_path: Option<&str>,
) -> VaultRegistrySnapshot {
    let (saved_active_id, stored_records) = settings.read_vault_entries();
    let mut vaults = Vec::with_capacity(stored_records.len());
    for record in stored_records {
        if let Ok(parsed) = VaultPath::parse(&record.path) {
            vaults.push(VaultEntry::from_id_and_path(
                record.id,
                parsed.as_str().to_owned(),
            ));
        }
    }

    let active_vault_id =
        resolve_active_vault_id(saved_active_id.as_deref(), &vaults, open_vault_path);
    VaultRegistrySnapshot {
        active_vault_id,
        active_vault_path: open_vault_path.map(ToOwned::to_owned),
        vaults,
    }
}

/// Registers `normalized_path` in `settings` (reusing its existing stable ID when known) and marks it active.
///
/// # Errors
///
/// Returns [`CoreError`] when the maximum vault limit is reached or persisting `settings.json` fails.
#[cfg(test)]
pub(crate) fn register_active_vault(
    settings: &mut SettingsService,
    normalized_path: &str,
) -> Result<VaultEntry, CoreError> {
    let planned = plan_vault_registration(settings, normalized_path)?;
    commit_planned_vault_registration(settings, &planned, NomUtcTimestamp::now())
}

/// Removes `vault_id` from `settings`'s registered vault list without modifying files on disk.
///
/// # Errors
///
/// Returns [`CoreError::VaultNotFound`] when `vault_id` is not registered or persistence fails.
pub(crate) fn remove_vault_entry(
    settings: &mut SettingsService,
    vault_id: &str,
    open_vault_path: Option<&str>,
    now: NomUtcTimestamp,
) -> Result<VaultRegistrySnapshot, CoreError> {
    let mut snapshot = read_registry_from_settings(settings, open_vault_path);
    let original_len = snapshot.vaults.len();
    snapshot.vaults.retain(|entry| entry.id != vault_id);
    if snapshot.vaults.len() == original_len {
        return Err(CoreError::VaultNotFound);
    }

    let next_active_id = open_vault_path
        .and_then(|open_path| {
            snapshot
                .vaults
                .iter()
                .find(|entry| is_same_vault_path(&entry.path, open_path))
                .map(|entry| entry.id.as_str())
        })
        .or_else(|| {
            snapshot
                .active_vault_id
                .as_deref()
                .filter(|active| *active != vault_id)
        });

    write_registry_to_settings(settings, &snapshot.vaults, next_active_id, now)?;
    Ok(read_registry_from_settings(settings, open_vault_path))
}

/// Splits a normalized vault path into `(display_name, parent_directory_path)`.
#[must_use]
pub(crate) fn split_vault_name_and_parent(normalized_path: &str) -> (String, String) {
    let trimmed = normalized_path.trim_end_matches('/');
    match trimmed.rfind('/') {
        Some(0) => (trimmed[1..].to_owned(), "/".to_owned()),
        Some(slash_index) => {
            let parent_prefix = &trimmed[..slash_index];
            let parent = if is_bare_windows_drive(parent_prefix) {
                format!("{parent_prefix}/")
            } else {
                parent_prefix.to_owned()
            };
            (trimmed[slash_index + 1..].to_owned(), parent)
        }
        None if is_bare_windows_drive(trimmed) => (format!("{trimmed}/"), String::new()),
        None => (trimmed.to_owned(), String::new()),
    }
}

/// Updates the stored path of an existing registered `vault_id` while preserving its stable ID
/// and order, removing any distinct stale entry colliding with `new_normalized_path`.
///
/// # Errors
///
/// Returns [`CoreError::VaultNotFound`] if `vault_id` is missing or persistence fails.
pub(crate) fn update_vault_entry_path(
    settings: &mut SettingsService,
    vault_id: &str,
    new_normalized_path: &str,
    open_vault_path: Option<&str>,
    now: NomUtcTimestamp,
) -> Result<(VaultEntry, VaultRegistrySnapshot), CoreError> {
    let mut snapshot = read_registry_from_settings(settings, open_vault_path);
    let Some(target) = snapshot
        .vaults
        .iter_mut()
        .find(|entry| entry.id == vault_id)
    else {
        return Err(CoreError::VaultNotFound);
    };

    let updated = VaultEntry::from_id_and_path(vault_id.to_owned(), new_normalized_path.to_owned());
    *target = updated.clone();
    snapshot.vaults.retain(|entry| {
        entry.id == vault_id || !is_same_vault_path(&entry.path, new_normalized_path)
    });

    let preserved_active_id = open_vault_path
        .and_then(|open_path| {
            snapshot
                .vaults
                .iter()
                .find(|entry| is_same_vault_path(&entry.path, open_path))
                .map(|entry| entry.id.as_str())
        })
        .or_else(|| {
            snapshot
                .active_vault_id
                .as_deref()
                .filter(|saved_id| snapshot.vaults.iter().any(|entry| entry.id == *saved_id))
        })
        .map(str::to_owned);

    write_registry_to_settings(
        settings,
        &snapshot.vaults,
        preserved_active_id.as_deref(),
        now,
    )?;
    let refreshed = VaultRegistrySnapshot {
        active_vault_id: preserved_active_id,
        active_vault_path: open_vault_path.map(ToOwned::to_owned),
        vaults: snapshot.vaults,
    };
    Ok((updated, refreshed))
}

/// Validates a single folder name for creating or renaming a vault directory.
///
/// # Errors
///
/// Returns [`CoreError::InvalidVaultName`] when the name is empty, oversized, hidden,
/// a Windows reserved device name, or contains path separators, traversal tokens,
/// forbidden characters, or control/`BiDi` characters.
pub(crate) fn validate_vault_name(raw_name: &str) -> Result<String, CoreError> {
    if raw_name.as_bytes().contains(&0) {
        return Err(CoreError::InvalidVaultName);
    }
    let trimmed = raw_name.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_VAULT_NAME_BYTES || !is_valid_folder_name(trimmed)
    {
        return Err(CoreError::InvalidVaultName);
    }
    Ok(trimmed.to_owned())
}

/// Writes `vaults` and optional `active_id` atomically into `global:vaults` (`Device` `settings.json`).
///
/// # Errors
///
/// Returns [`CoreError`] when validation or atomic persistence fails.
pub(crate) fn write_registry_to_settings(
    settings: &mut SettingsService,
    vaults: &[VaultEntry],
    active_id: Option<&str>,
    now: NomUtcTimestamp,
) -> Result<(), CoreError> {
    if vaults.len() > MAX_KNOWN_VAULTS {
        return Err(CoreError::VaultLimitExceeded {
            max_vaults: MAX_KNOWN_VAULTS,
        });
    }

    let records: Vec<StoredVaultRecord> = vaults
        .iter()
        .map(|entry| StoredVaultRecord {
            id: entry.id.clone(),
            name: entry.name.clone(),
            path: entry.path.clone(),
        })
        .collect();
    settings.replace_vault_entries(&records, active_id, now)
}

/// Copies all direct entries of `source` into an already-created `target` directory.
fn copy_directory_entries(
    source: &Path,
    target: &Path,
    depth: usize,
    copied_entries: &mut usize,
) -> Result<(), CoreError> {
    verify_existing_non_symlink_directory(source, SYMLINK_SOURCE_DIRECTORY_MESSAGE)?;
    for entry_result in fs::read_dir(source)? {
        let entry = entry_result?;
        copy_single_entry(&entry, target, depth, copied_entries)?;
    }
    Ok(())
}

/// Atomically creates `target` (`MustNotExist`) and recursively copies `source` into it with
/// explicit depth and entry-count bounds.
fn copy_directory_recursively(
    source: &Path,
    target: &Path,
    depth: usize,
    copied_entries: &mut usize,
) -> Result<(), CoreError> {
    if depth > MAX_COPY_DEPTH {
        return Err(CoreError::InvalidVaultPathSegment);
    }
    verify_existing_non_symlink_directory(source, SYMLINK_SOURCE_DIRECTORY_MESSAGE)?;
    create_new_directory_atomic(target)?;
    copy_directory_entries(source, target, depth, copied_entries)
}

/// Copies a single directory entry during a bounded cross-device fallback move without following
/// symlinks or overwriting pre-existing files.
fn copy_single_entry(
    entry: &fs::DirEntry,
    target_dir: &Path,
    depth: usize,
    copied_entries: &mut usize,
) -> Result<(), CoreError> {
    if *copied_entries >= MAX_COPY_ENTRIES {
        return Err(CoreError::VaultFileLimitExceeded {
            max_files: MAX_COPY_ENTRIES,
        });
    }
    *copied_entries += 1;

    let file_type = entry.file_type()?;
    if is_symlink_file_type(file_type) {
        return Ok(());
    }
    let destination = target_dir.join(entry.file_name());
    if file_type.is_dir() {
        copy_directory_recursively(&entry.path(), &destination, depth + 1, copied_entries)?;
    } else if file_type.is_file() {
        let (mut source_file, _) = open_regular_file_nofollow(&entry.path())?;
        let mut destination_file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&destination)
            .map_err(|error| {
                if error.kind() == ErrorKind::AlreadyExists {
                    CoreError::TargetPathExists
                } else {
                    CoreError::Io(error)
                }
            })?;
        let _ = io::copy(&mut source_file, &mut destination_file)?;
    }
    Ok(())
}

/// Atomically creates a brand-new directory at `target`, mapping `AlreadyExists` to
/// [`CoreError::TargetPathExists`].
fn create_new_directory_atomic(target: &Path) -> Result<(), CoreError> {
    if let Err(error) = fs::create_dir(target) {
        if error.kind() == ErrorKind::AlreadyExists {
            return Err(CoreError::TargetPathExists);
        }
        return Err(CoreError::Io(error));
    }
    Ok(())
}

/// Executes the cross-device fallback move by verifying `source` is not a symlink and atomically
/// creating `target` before copying, so an existing `target` is never merged into or deleted on rollback.
fn fallback_copy_and_remove_directory(source: &Path, target: &Path) -> Result<(), CoreError> {
    verify_existing_non_symlink_directory(source, SYMLINK_SOURCE_DIRECTORY_MESSAGE)?;
    create_new_directory_atomic(target)?;
    let mut copied_entries: usize = 0;
    if let Err(copy_error) = copy_directory_entries(source, target, 0, &mut copied_entries) {
        let _ = fs::remove_dir_all(target);
        return Err(copy_error);
    }
    if let Err(verify_error) =
        verify_existing_non_symlink_directory(source, SYMLINK_SOURCE_DIRECTORY_MESSAGE)
    {
        let _ = fs::remove_dir_all(target);
        return Err(verify_error);
    }
    fs::remove_dir_all(source)?;
    Ok(())
}

/// Generates a collision-free 10-character Base62 stable vault ID (`NOM-ID-001`).
fn generate_vault_id(existing: &[VaultEntry]) -> Result<String, CoreError> {
    generate_unique_entity_id(|candidate| existing.iter().any(|entry| entry.id == candidate)).ok_or(
        CoreError::VaultLimitExceeded {
            max_vaults: MAX_KNOWN_VAULTS,
        },
    )
}

/// Returns true when `text` is a bare two-byte Windows drive designator such as `C:`.
fn is_bare_windows_drive(text: &str) -> bool {
    let bytes = text.as_bytes();
    bytes.len() == 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
}

/// Compares `candidate` against `ancestor` on slash boundaries with configurable Unicode case folding.
fn is_same_or_descendant_path_with_case(
    candidate: &str,
    ancestor: &str,
    ignore_case: bool,
) -> bool {
    let trimmed_candidate = candidate.trim_end_matches('/');
    let trimmed_ancestor = ancestor.trim_end_matches('/');
    if !ignore_case {
        if trimmed_candidate == trimmed_ancestor {
            return true;
        }
        return trimmed_candidate
            .strip_prefix(trimmed_ancestor)
            .is_some_and(|remainder| remainder.starts_with('/'));
    }
    let mut candidate_segments = trimmed_candidate.split('/');
    for ancestor_segment in trimmed_ancestor.split('/') {
        let Some(candidate_segment) = candidate_segments.next() else {
            return false;
        };
        if !segments_eq_case_insensitive(candidate_segment, ancestor_segment) {
            return false;
        }
    }
    true
}

/// Compares two normalized vault paths with configurable Unicode case folding.
fn is_same_vault_path_with_case(left: &str, right: &str, ignore_case: bool) -> bool {
    let trimmed_left = left.trim_end_matches('/');
    let trimmed_right = right.trim_end_matches('/');
    if !ignore_case {
        return trimmed_left == trimmed_right;
    }
    let mut left_segments = trimmed_left.split('/');
    let mut right_segments = trimmed_right.split('/');
    loop {
        match (left_segments.next(), right_segments.next()) {
            (Some(left_part), Some(right_part)) => {
                if !segments_eq_case_insensitive(left_part, right_part) {
                    return false;
                }
            }
            (None, None) => return true,
            _ => return false,
        }
    }
}

/// Resolves the active vault ID from open vault path first, falling back to saved `active_id`.
fn resolve_active_vault_id(
    saved_active_id: Option<&str>,
    vaults: &[VaultEntry],
    open_vault_path: Option<&str>,
) -> Option<String> {
    if let Some(open_path) = open_vault_path {
        return vaults
            .iter()
            .find(|entry| is_same_vault_path(&entry.path, open_path))
            .map(|entry| entry.id.clone());
    }
    saved_active_id.and_then(|saved| {
        vaults
            .iter()
            .any(|entry| entry.id == saved)
            .then(|| saved.to_owned())
    })
}

/// Returns true strictly when an `fs::rename` I/O error reflects a cross-device filesystem move.
fn should_fallback_to_recursive_copy(error: &std::io::Error) -> bool {
    if error.kind() == ErrorKind::CrossesDevices {
        return true;
    }
    #[cfg(windows)]
    {
        // Windows ERROR_NOT_SAME_DEVICE (17)
        error.raw_os_error() == Some(17)
    }
    #[cfg(unix)]
    {
        // Unix EXDEV (18); never match 17 (EEXIST)
        error.raw_os_error() == Some(18)
    }
    #[cfg(not(any(unix, windows)))]
    {
        false
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    use super::*;

    static TEST_DIR_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    fn unique_temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let sequence = TEST_DIR_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        std::env::temp_dir().join(format!(
            "stratomicon-registry-{label}-{}-{nanos}-{sequence}",
            std::process::id()
        ))
    }

    #[test]
    fn split_vault_name_and_parent_handles_posix_windows_and_relative_paths() {
        let cases = [
            (
                "/home/stefan/Drive/Collections/Enki",
                ("Enki", "/home/stefan/Drive/Collections"),
            ),
            ("/home/stefan/TVault", ("TVault", "/home/stefan")),
            ("/Enki", ("Enki", "/")),
            ("C:/Vault", ("Vault", "C:/")),
            ("C:/Notes", ("Notes", "C:/")),
            ("C:/", ("C:/", "")),
            ("C:/Users/Stefan/Notes", ("Notes", "C:/Users/Stefan")),
            ("vaults/personal", ("personal", "vaults")),
            ("standalone", ("standalone", "")),
        ];

        for (input, (expected_name, expected_parent)) in cases {
            let (name, parent) = split_vault_name_and_parent(input);
            assert_eq!(name, expected_name, "name mismatch for `{input}`");
            assert_eq!(parent, expected_parent, "parent mismatch for `{input}`");
        }
    }

    #[test]
    fn validate_vault_name_enforces_exact_bounds_and_delimiter_injection_rules() {
        let len_minus_one = "a".repeat(MAX_VAULT_NAME_BYTES - 1);
        let len_exact = "a".repeat(MAX_VAULT_NAME_BYTES);
        let len_plus_one = "a".repeat(MAX_VAULT_NAME_BYTES + 1);

        assert!(validate_vault_name(&len_minus_one).is_ok());
        assert!(validate_vault_name(&len_exact).is_ok());
        assert!(matches!(
            validate_vault_name(&len_plus_one),
            Err(CoreError::InvalidVaultName)
        ));
        assert_eq!(
            validate_vault_name("  Tales of Alkara  ").expect("valid spaces"),
            "Tales of Alkara"
        );

        for rejected in [
            "",
            "   ",
            ".",
            "..",
            ".obsidian",
            "nested/name",
            "nested\\name",
            "drive:name",
            "bad\0name",
            "bad\nname",
            "bad\x7fname",
        ] {
            assert!(
                matches!(
                    validate_vault_name(rejected),
                    Err(CoreError::InvalidVaultName)
                ),
                "expected InvalidVaultName for `{rejected:?}`"
            );
        }
    }

    #[test]
    fn is_same_or_descendant_path_enforces_slash_boundaries() {
        assert!(is_same_or_descendant_path_with_case(
            "/home/enki",
            "/home/enki",
            false
        ));
        assert!(is_same_or_descendant_path_with_case(
            "/home/enki/sub",
            "/home/enki",
            false
        ));
        assert!(!is_same_or_descendant_path_with_case(
            "/home/enki-two",
            "/home/enki",
            false
        ));
        assert!(!is_same_or_descendant_path_with_case(
            "/home/other",
            "/home/enki",
            false
        ));
        assert!(!is_same_or_descendant_path_with_case(
            "/home/ENKI/sub",
            "/home/enki",
            false
        ));

        // Windows case-insensitive mode treats C:/Vault and c:/vault/sub as same/descendant.
        assert!(is_same_or_descendant_path_with_case(
            "c:/users/Vault",
            "C:/Users/vault",
            true
        ));
        assert!(is_same_or_descendant_path_with_case(
            "c:/users/Vault/Sub",
            "C:/Users/vault",
            true
        ));
        assert!(!is_same_or_descendant_path_with_case(
            "c:/users/VaultTwo",
            "C:/Users/vault",
            true
        ));
        assert!(is_same_vault_path_with_case(
            "c:/Users/Vault/",
            "C:/users/vault",
            true
        ));
        assert!(!is_same_vault_path_with_case(
            "/Users/Vault",
            "/users/vault",
            false
        ));
    }

    #[cfg(windows)]
    #[test]
    fn register_active_vault_reuses_stable_vault_id_across_windows_path_casing() {
        let mut settings = SettingsService::new(NomUtcTimestamp::now());
        let first = register_active_vault(&mut settings, "C:/Users/Stefan/Notes")
            .expect("first Windows vault registration must succeed");
        let second = register_active_vault(&mut settings, "c:/users/stefan/notes")
            .expect("re-opening with different drive/folder case must reuse existing ID");
        assert_eq!(first.id, second.id);
        let snapshot = read_registry_from_settings(&settings, Some("c:/users/stefan/notes"));
        assert_eq!(snapshot.vaults.len(), 1);
        assert_eq!(snapshot.active_vault_id.as_deref(), Some(first.id.as_str()));
    }

    #[test]
    fn register_active_vault_enforces_exact_max_known_vaults_bound() {
        let mut settings = SettingsService::new(NomUtcTimestamp::now());
        for index in 0..MAX_KNOWN_VAULTS {
            let path = format!("/tmp/vault-{index}");
            let entry = register_active_vault(&mut settings, &path)
                .expect("vaults up to MAX_KNOWN_VAULTS must register");
            assert_eq!(entry.path, path);
        }

        // Re-opening an already registered vault at capacity must succeed without exceeding bounds.
        let existing = register_active_vault(&mut settings, "/tmp/vault-0")
            .expect("re-opening existing vault at capacity must succeed");
        assert_eq!(existing.name, "vault-0");

        // Registering the (N+1)-th distinct vault must fail cleanly before insertion.
        let overflow = register_active_vault(&mut settings, "/tmp/vault-overflow");
        assert!(matches!(
            overflow,
            Err(CoreError::VaultLimitExceeded {
                max_vaults: MAX_KNOWN_VAULTS
            })
        ));
    }

    #[test]
    fn should_fallback_to_recursive_copy_rejects_unix_eexist_and_matches_cross_device_only() {
        let cross_device = std::io::Error::new(ErrorKind::CrossesDevices, "cross device");
        assert!(
            should_fallback_to_recursive_copy(&cross_device),
            "ErrorKind::CrossesDevices must trigger cross-device fallback"
        );

        #[cfg(unix)]
        {
            let eexist = std::io::Error::from_raw_os_error(17);
            assert!(
                !should_fallback_to_recursive_copy(&eexist),
                "Unix errno 17 (EEXIST) must never trigger recursive copy fallback"
            );
            let exdev = std::io::Error::from_raw_os_error(18);
            assert!(
                should_fallback_to_recursive_copy(&exdev),
                "Unix errno 18 (EXDEV) must trigger cross-device fallback"
            );
        }

        #[cfg(windows)]
        {
            let not_same_device = std::io::Error::from_raw_os_error(17);
            assert!(
                should_fallback_to_recursive_copy(&not_same_device),
                "Windows ERROR_NOT_SAME_DEVICE (17) must trigger cross-device fallback"
            );
        }
    }

    #[test]
    fn update_vault_entry_path_deduplicates_colliding_stale_path_and_preserves_active_id() {
        let now = NomUtcTimestamp::now();
        let mut settings = SettingsService::new(now);
        let beta = register_active_vault(&mut settings, "/tmp/parent/Beta")
            .expect("register beta vault first");
        let alpha = register_active_vault(&mut settings, "/tmp/parent/Alpha")
            .expect("register alpha vault second");
        assert_ne!(beta.id, alpha.id);

        let (updated, refreshed) = update_vault_entry_path(
            &mut settings,
            &alpha.id,
            "/tmp/parent/Beta",
            Some("/tmp/parent/Beta"),
            now,
        )
        .expect("updating alpha path to stale beta path must succeed");

        assert_eq!(updated.id, alpha.id);
        assert_eq!(refreshed.vaults.len(), 1);
        assert_eq!(refreshed.vaults[0].id, alpha.id);
        assert_eq!(
            refreshed.active_vault_id.as_deref(),
            Some(alpha.id.as_str())
        );

        // When no vault is open and the colliding stale entry was previously saved as active_id,
        // deduplicating it must also clear the dangling active_vault_id.
        let mut closed_settings = SettingsService::new(now);
        let closed_alpha = register_active_vault(&mut closed_settings, "/tmp/closed/Alpha")
            .expect("register closed alpha");
        let closed_beta = register_active_vault(&mut closed_settings, "/tmp/closed/Beta")
            .expect("register closed beta as active");
        let (_, closed_refreshed) = update_vault_entry_path(
            &mut closed_settings,
            &closed_alpha.id,
            "/tmp/closed/Beta",
            None,
            now,
        )
        .expect("update closed alpha onto closed beta path");
        assert_eq!(closed_refreshed.vaults.len(), 1);
        assert_eq!(closed_refreshed.vaults[0].id, closed_alpha.id);
        assert_ne!(
            closed_refreshed.active_vault_id.as_deref(),
            Some(closed_beta.id.as_str())
        );
        assert_eq!(closed_refreshed.active_vault_id, None);
    }

    #[test]
    fn copy_directory_recursively_rejects_existing_target_without_destroying_it() {
        let base = unique_temp_dir("cross-device-existing-target");
        let source = base.join("source");
        let target = base.join("existing_target");
        let mut deep = source.clone();
        for index in 0..=(MAX_COPY_DEPTH + 2) {
            deep = deep.join(format!("d{index}"));
        }
        fs::create_dir_all(&deep).expect("create deep source");
        fs::create_dir_all(&target).expect("create existing target");
        let victim = target.join("unrelated_user_file.txt");
        fs::write(&victim, "do not delete").expect("write victim file");

        let mut copied_entries: usize = 0;
        let error = copy_directory_recursively(&source, &target, 0, &mut copied_entries);
        assert!(matches!(error, Err(CoreError::TargetPathExists)));
        assert!(victim.exists());
        assert!(!target.join("d0").exists());

        // Fallback move onto an existing target must also preserve target and source untouched.
        let fallback_existing = fallback_copy_and_remove_directory(&source, &target);
        assert!(matches!(
            fallback_existing,
            Err(CoreError::TargetPathExists)
        ));
        assert!(victim.exists());
        assert!(source.exists());

        // Fallback move onto a non-existent target that hits MAX_COPY_DEPTH must clean up its own partial target.
        let fresh_failed_target = base.join("fresh_failed_target");
        let fallback_failed = fallback_copy_and_remove_directory(&source, &fresh_failed_target);
        assert!(matches!(
            fallback_failed,
            Err(CoreError::InvalidVaultPathSegment)
        ));
        assert!(!fresh_failed_target.exists());
        assert!(source.exists());

        // Fallback move of a normal directory copies files cleanly and removes source.
        let valid_source = base.join("valid_source");
        let valid_target = base.join("valid_target");
        fs::create_dir_all(valid_source.join("nested")).expect("create valid source");
        fs::write(valid_source.join("nested").join("note.txt"), "payload").expect("write note");
        fallback_copy_and_remove_directory(&valid_source, &valid_target)
            .expect("valid fallback move must succeed");
        assert!(!valid_source.exists());
        assert_eq!(
            fs::read_to_string(valid_target.join("nested").join("note.txt"))
                .expect("read moved note"),
            "payload"
        );

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn windows_vault_path_comparison_handles_unicode_case_folding() {
        assert!(is_same_vault_path_with_case(
            "C:/Users/Äpfel",
            "C:/Users/äpfel",
            true
        ));
        assert!(is_same_or_descendant_path_with_case(
            "C:/Users/Äpfel/Sub",
            "C:/Users/äpfel",
            true
        ));
        assert!(is_same_or_descendant_path_with_case(
            "C:/Users/Äpfel",
            "C:/Users/äpfel",
            true
        ));
        assert!(!is_same_or_descendant_path_with_case(
            "C:/Users/ÄpfelTwo",
            "C:/Users/äpfel",
            true
        ));
    }

    #[cfg(unix)]
    #[test]
    fn fallback_copy_and_copy_recursively_reject_symlinked_source_directory() {
        use std::os::unix::fs::symlink;

        let base = unique_temp_dir("fallback-symlink-source");
        let outside = base.join("outside_private");
        fs::create_dir_all(&outside).expect("create outside dir");
        fs::write(outside.join("secret.txt"), "do not copy").expect("write secret file");

        let symlink_source = base.join("vault_link");
        symlink(&outside, &symlink_source).expect("symlink vault source");

        let target_fallback = base.join("moved_vault");
        let fallback_result = fallback_copy_and_remove_directory(&symlink_source, &target_fallback);
        assert!(
            matches!(
                fallback_result,
                Err(CoreError::Io(ref error)) if error.kind() == ErrorKind::InvalidInput
            ),
            "fallback copy must reject symlinked source directory, got {fallback_result:?}"
        );
        assert!(!target_fallback.join("secret.txt").exists());
        assert!(!target_fallback.exists());
        assert!(
            fs::symlink_metadata(&symlink_source).is_ok(),
            "rejected fallback copy must not unlink symlink source"
        );

        let symlink_child = base.join("child_link");
        symlink(&outside, &symlink_child).expect("symlink child source");
        let target_recursive = base.join("copied_child");
        let mut copied_entries: usize = 0;
        let recursive_result =
            copy_directory_recursively(&symlink_child, &target_recursive, 0, &mut copied_entries);
        assert!(
            matches!(
                recursive_result,
                Err(CoreError::Io(ref error)) if error.kind() == ErrorKind::InvalidInput
            ),
            "recursive copy must reject symlinked source directory, got {recursive_result:?}"
        );
        assert!(!target_recursive.join("secret.txt").exists());
        assert!(!target_recursive.exists());

        let target_move = base.join("move_fallback_target");
        let move_result = move_directory_with_fallback(&symlink_source, &target_move);
        assert!(
            matches!(
                move_result,
                Err(CoreError::Io(ref error)) if error.kind() == ErrorKind::InvalidInput
            ),
            "move_directory_with_fallback must reject symlinked source, got {move_result:?}"
        );
        assert!(!target_move.exists());

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn windows_vault_path_comparison_folds_ntfs_unicode_equivalents() {
        for (left, right, descendant) in [
            ("C:/Vault/ς", "C:/Vault/Σ", "C:/Vault/Σ/sub"),
            ("C:/Vault/ſ", "C:/Vault/S", "C:/Vault/S/sub"),
            ("C:/Vault/µ", "C:/Vault/Μ", "C:/Vault/Μ/sub"),
            (
                "C:/Vault/straße",
                "C:/Vault/STRASSE",
                "C:/Vault/STRASSE/sub",
            ),
        ] {
            assert!(
                is_same_vault_path_with_case(left, right, true),
                "expected case-folded vault equality for `{left}` vs `{right}`"
            );
            assert!(
                is_same_or_descendant_path_with_case(descendant, left, true),
                "expected case-folded descendant match for `{descendant}` under `{left}`"
            );
        }
    }
}
