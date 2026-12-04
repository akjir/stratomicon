// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Known-vault registry persistence (`config.nom` `section "vaults"`) and safe directory mutations.

use std::collections::BTreeMap;
use std::fs;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use stratomicon_library::sha256::sha256_hex;

use crate::config::{ConfigDocument, ConfigScope, ConfigStore, ConfigValue};
use crate::error::CoreError;
use crate::inline::is_valid_identifier;
use crate::runtime::VaultPath;
use crate::vault::VaultSnapshot;

/// Option key storing the last active vault identifier inside `section "vaults"`.
const ACTIVE_VAULT_ID_KEY: &str = "active_id";

/// Maximum depth permitted during recursive fallback directory copies across devices.
const MAX_COPY_DEPTH: usize = 64;

/// Maximum files copied during a cross-device fallback vault move.
const MAX_COPY_ENTRIES: usize = 50_000;

/// Maximum number of registered vaults stored inside `config.nom`.
pub const MAX_KNOWN_VAULTS: usize = 64;

/// Maximum permitted byte length for a single vault folder name.
pub const MAX_VAULT_NAME_BYTES: usize = 128;

/// Prefix applied to generated stable vault identifiers so keys never collide with reserved names.
const VAULT_ID_PREFIX: &str = "vlt-";

/// Option list key storing ordered vault identifiers inside `section "vaults"`.
const VAULT_IDS_KEY: &str = "vault_ids";

/// Module scope name inside `config.nom` storing registered vaults.
const VAULTS_MODULE_SCOPE: &str = "vaults";

/// Monotonic counter diversifying generated vault identifiers within the same nanosecond.
static VAULT_ID_SEQUENCE: AtomicU64 = AtomicU64::new(1);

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

/// Returns true when `candidate` equals `ancestor` or lies nested inside `ancestor`.
#[must_use]
pub(crate) fn is_same_or_descendant_path(candidate: &str, ancestor: &str) -> bool {
    let trimmed_candidate = candidate.trim_end_matches('/');
    let trimmed_ancestor = ancestor.trim_end_matches('/');
    if trimmed_candidate == trimmed_ancestor {
        return true;
    }
    trimmed_candidate
        .strip_prefix(trimmed_ancestor)
        .is_some_and(|remainder| remainder.starts_with('/'))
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
/// Returns [`CoreError`] when `source` cannot be moved or exceeds copy safety limits.
pub(crate) fn move_directory_with_fallback(source: &Path, target: &Path) -> Result<(), CoreError> {
    match fs::rename(source, target) {
        Ok(()) => Ok(()),
        Err(rename_error) => {
            if !should_fallback_to_recursive_copy(&rename_error) {
                return Err(CoreError::Io(rename_error));
            }
            let mut copied_entries: usize = 0;
            if let Err(copy_error) =
                copy_directory_recursively(source, target, 0, &mut copied_entries)
            {
                let _ = fs::remove_dir_all(target);
                return Err(copy_error);
            }
            fs::remove_dir_all(source)?;
            Ok(())
        }
    }
}

/// Reads the registered vault list and active vault ID from `document` (`section "vaults"`).
#[must_use]
pub(crate) fn read_registry_from_config(
    document: &ConfigDocument,
    open_vault_path: Option<&str>,
) -> VaultRegistrySnapshot {
    let scope = ConfigScope::Module(VAULTS_MODULE_SCOPE.to_owned());
    let section = document.get_section(&scope);
    let ordered_ids = collect_ordered_vault_ids(&section);

    let mut vaults = Vec::with_capacity(ordered_ids.len());
    for vault_id in ordered_ids {
        if let Some(ConfigValue::String(raw_path)) = section.get(&vault_id) {
            if let Ok(parsed) = VaultPath::parse(raw_path) {
                vaults.push(VaultEntry::from_id_and_path(
                    vault_id,
                    parsed.as_str().to_owned(),
                ));
            }
        }
    }

    let active_vault_id = resolve_active_vault_id(&section, &vaults, open_vault_path);
    VaultRegistrySnapshot {
        active_vault_id,
        active_vault_path: open_vault_path.map(ToOwned::to_owned),
        vaults,
    }
}

/// Registers `normalized_path` in `store` (reusing its existing stable ID when known) and marks it active.
///
/// # Errors
///
/// Returns [`CoreError`] when the maximum vault limit is reached or persisting `config.nom` fails.
pub(crate) fn register_active_vault(
    store: &mut ConfigStore,
    normalized_path: &str,
) -> Result<VaultEntry, CoreError> {
    let mut snapshot = read_registry_from_config(store.document(), Some(normalized_path));
    if let Some(existing) = snapshot
        .vaults
        .iter()
        .find(|entry| entry.path == normalized_path)
        .cloned()
    {
        write_registry_to_config(store, &snapshot.vaults, Some(&existing.id))?;
        return Ok(existing);
    }

    if snapshot.vaults.len() >= MAX_KNOWN_VAULTS {
        return Err(CoreError::VaultLimitExceeded {
            max_vaults: MAX_KNOWN_VAULTS,
        });
    }

    let new_id = generate_vault_id(normalized_path, &snapshot.vaults);
    let created = VaultEntry::from_id_and_path(new_id.clone(), normalized_path.to_owned());
    snapshot.vaults.push(created.clone());
    write_registry_to_config(store, &snapshot.vaults, Some(&new_id))?;
    Ok(created)
}

/// Removes `vault_id` from `store`'s registered vault list without modifying files on disk.
///
/// # Errors
///
/// Returns [`CoreError::VaultNotFound`] when `vault_id` is not registered or persistence fails.
pub(crate) fn remove_vault_entry(
    store: &mut ConfigStore,
    vault_id: &str,
    open_vault_path: Option<&str>,
) -> Result<VaultRegistrySnapshot, CoreError> {
    let mut snapshot = read_registry_from_config(store.document(), open_vault_path);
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
                .find(|entry| entry.path == open_path)
                .map(|entry| entry.id.as_str())
        })
        .or_else(|| {
            snapshot
                .active_vault_id
                .as_deref()
                .filter(|active| *active != vault_id)
        });

    write_registry_to_config(store, &snapshot.vaults, next_active_id)?;
    Ok(read_registry_from_config(store.document(), open_vault_path))
}

/// Splits a normalized vault path into `(display_name, parent_directory_path)`.
#[must_use]
pub(crate) fn split_vault_name_and_parent(normalized_path: &str) -> (String, String) {
    let trimmed = normalized_path.trim_end_matches('/');
    match trimmed.rfind('/') {
        Some(0) => (trimmed[1..].to_owned(), "/".to_owned()),
        Some(slash_index) => (
            trimmed[slash_index + 1..].to_owned(),
            trimmed[..slash_index].to_owned(),
        ),
        None => (trimmed.to_owned(), String::new()),
    }
}

/// Updates the stored path of an existing registered `vault_id` while preserving its stable ID and order.
///
/// # Errors
///
/// Returns [`CoreError::VaultNotFound`] if `vault_id` is missing or persistence fails.
pub(crate) fn update_vault_entry_path(
    store: &mut ConfigStore,
    vault_id: &str,
    new_normalized_path: &str,
    open_vault_path: Option<&str>,
) -> Result<VaultEntry, CoreError> {
    let mut snapshot = read_registry_from_config(store.document(), open_vault_path);
    let Some(target) = snapshot
        .vaults
        .iter_mut()
        .find(|entry| entry.id == vault_id)
    else {
        return Err(CoreError::VaultNotFound);
    };

    let updated = VaultEntry::from_id_and_path(vault_id.to_owned(), new_normalized_path.to_owned());
    *target = updated.clone();

    let preserved_active_id = open_vault_path
        .and_then(|open_path| {
            snapshot
                .vaults
                .iter()
                .find(|entry| entry.path == open_path)
                .map(|entry| entry.id.as_str())
        })
        .or(snapshot.active_vault_id.as_deref());

    write_registry_to_config(store, &snapshot.vaults, preserved_active_id)?;
    Ok(updated)
}

/// Validates a single folder name for creating or renaming a vault directory.
///
/// # Errors
///
/// Returns [`CoreError::InvalidVaultName`] when the name is empty, oversized, hidden,
/// contains path separators, colons, traversal tokens, or ASCII control bytes.
pub(crate) fn validate_vault_name(raw_name: &str) -> Result<String, CoreError> {
    if raw_name.as_bytes().contains(&0) {
        return Err(CoreError::InvalidVaultName);
    }
    let trimmed = raw_name.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_VAULT_NAME_BYTES {
        return Err(CoreError::InvalidVaultName);
    }
    if trimmed == "."
        || trimmed == ".."
        || trimmed.starts_with('.')
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains(':')
    {
        return Err(CoreError::InvalidVaultName);
    }
    let has_control = trimmed.bytes().any(|byte| byte < 0x20 || byte == 0x7F);
    if has_control {
        return Err(CoreError::InvalidVaultName);
    }
    Ok(trimmed.to_owned())
}

/// Writes `vaults` and optional `active_id` atomically into `section "vaults"` of `config.nom`.
///
/// # Errors
///
/// Returns [`CoreError`] when validation or atomic persistence fails.
pub(crate) fn write_registry_to_config(
    store: &mut ConfigStore,
    vaults: &[VaultEntry],
    active_id: Option<&str>,
) -> Result<(), CoreError> {
    if vaults.len() > MAX_KNOWN_VAULTS {
        return Err(CoreError::VaultLimitExceeded {
            max_vaults: MAX_KNOWN_VAULTS,
        });
    }

    let scope = ConfigScope::Module(VAULTS_MODULE_SCOPE.to_owned());
    let mut section = BTreeMap::new();
    let mut ids = Vec::with_capacity(vaults.len());

    for entry in vaults {
        ids.push(entry.id.clone());
        section.insert(entry.id.clone(), ConfigValue::String(entry.path.clone()));
    }
    section.insert(VAULT_IDS_KEY.to_owned(), ConfigValue::StringList(ids));

    if let Some(active) = active_id {
        if vaults.iter().any(|entry| entry.id == active) {
            section.insert(
                ACTIVE_VAULT_ID_KEY.to_owned(),
                ConfigValue::String(active.to_owned()),
            );
        }
    }

    let _ = store.replace_section(scope, section)?;
    Ok(())
}

/// Collects ordered, deduplicated valid vault IDs from `section "vaults"`.
fn collect_ordered_vault_ids(section: &BTreeMap<String, ConfigValue>) -> Vec<String> {
    let mut ordered = Vec::new();
    if let Some(ConfigValue::StringList(raw_ids)) = section.get(VAULT_IDS_KEY) {
        for candidate in raw_ids {
            if is_vault_entry_key(candidate)
                && section.contains_key(candidate)
                && !ordered.contains(candidate)
            {
                ordered.push(candidate.clone());
            }
        }
    }
    for key in section.keys() {
        if is_vault_entry_key(key) && !ordered.contains(key) {
            ordered.push(key.clone());
        }
    }
    ordered
}

/// Copies a single directory entry during a bounded cross-device fallback move.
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
    if file_type.is_symlink() {
        return Ok(());
    }
    let destination = target_dir.join(entry.file_name());
    if file_type.is_dir() {
        copy_directory_recursively(&entry.path(), &destination, depth + 1, copied_entries)?;
    } else if file_type.is_file() {
        let _ = fs::copy(entry.path(), destination)?;
    }
    Ok(())
}

/// Recursively copies `source` into `target` with explicit depth and entry-count bounds.
fn copy_directory_recursively(
    source: &Path,
    target: &Path,
    depth: usize,
    copied_entries: &mut usize,
) -> Result<(), CoreError> {
    if depth > MAX_COPY_DEPTH {
        return Err(CoreError::InvalidVaultPathSegment);
    }
    fs::create_dir_all(target)?;
    for entry_result in fs::read_dir(source)? {
        let entry = entry_result?;
        copy_single_entry(&entry, target, depth, copied_entries)?;
    }
    Ok(())
}

/// Generates a collision-free stable vault ID (`vlt-<12 hex chars>`) using SHA-256.
fn generate_vault_id(normalized_path: &str, existing: &[VaultEntry]) -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0_u128, |duration| duration.as_nanos());

    for attempt in 0..1_000_u64 {
        let sequence = VAULT_ID_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let seed = format!("{normalized_path}|{nanos}|{sequence}|{attempt}");
        let digest = sha256_hex(seed.as_bytes());
        let candidate = format!("{VAULT_ID_PREFIX}{}", &digest[..12]);
        if !existing.iter().any(|entry| entry.id == candidate) {
            return candidate;
        }
    }

    let fallback_seq = VAULT_ID_SEQUENCE.fetch_add(1, Ordering::Relaxed);
    format!("{VAULT_ID_PREFIX}{fallback_seq:012x}")
}

/// Returns true when `key` is a valid vault-entry key inside `section "vaults"`.
fn is_vault_entry_key(key: &str) -> bool {
    key != ACTIVE_VAULT_ID_KEY && key != VAULT_IDS_KEY && is_valid_identifier(key)
}

/// Resolves the active vault ID from open vault path first, falling back to saved `active_id`.
fn resolve_active_vault_id(
    section: &BTreeMap<String, ConfigValue>,
    vaults: &[VaultEntry],
    open_vault_path: Option<&str>,
) -> Option<String> {
    if let Some(open_path) = open_vault_path {
        return vaults
            .iter()
            .find(|entry| entry.path == open_path)
            .map(|entry| entry.id.clone());
    }
    match section.get(ACTIVE_VAULT_ID_KEY) {
        Some(ConfigValue::String(saved_id)) if vaults.iter().any(|entry| entry.id == *saved_id) => {
            Some(saved_id.clone())
        }
        _ => None,
    }
}

/// Returns true when an `fs::rename` I/O error likely reflects a cross-device filesystem move.
fn should_fallback_to_recursive_copy(error: &std::io::Error) -> bool {
    matches!(error.raw_os_error(), Some(17 | 18))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn split_vault_name_and_parent_handles_posix_windows_and_relative_paths() {
        let cases = [
            (
                "/home/stefan/Drive/Collections/Enki",
                ("Enki", "/home/stefan/Drive/Collections"),
            ),
            ("/home/stefan/TVault", ("TVault", "/home/stefan")),
            ("/Enki", ("Enki", "/")),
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
        assert!(is_same_or_descendant_path("/home/enki", "/home/enki"));
        assert!(is_same_or_descendant_path("/home/enki/sub", "/home/enki"));
        assert!(!is_same_or_descendant_path("/home/enki-two", "/home/enki"));
        assert!(!is_same_or_descendant_path("/home/other", "/home/enki"));
    }

    #[test]
    fn register_active_vault_enforces_exact_max_known_vaults_bound() {
        let mut store = ConfigStore::new();
        for index in 0..MAX_KNOWN_VAULTS {
            let path = format!("/tmp/vault-{index}");
            let entry = register_active_vault(&mut store, &path)
                .expect("vaults up to MAX_KNOWN_VAULTS must register");
            assert_eq!(entry.path, path);
        }

        // Re-opening an already registered vault at capacity must succeed without exceeding bounds.
        let existing = register_active_vault(&mut store, "/tmp/vault-0")
            .expect("re-opening existing vault at capacity must succeed");
        assert_eq!(existing.name, "vault-0");

        // Registering the (N+1)-th distinct vault must fail cleanly before insertion.
        let overflow = register_active_vault(&mut store, "/tmp/vault-overflow");
        assert!(matches!(
            overflow,
            Err(CoreError::VaultLimitExceeded {
                max_vaults: MAX_KNOWN_VAULTS
            })
        ));
    }
}
