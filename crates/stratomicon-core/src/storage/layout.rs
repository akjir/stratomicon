// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Central OS-native storage root configuration ([`StorageRoots`]) and single path authority
//! ([`StorageLayout`]) governing every on-disk path read or written by `stratomicon-core`:
//! - `LOCAL_APP_DATA`: machine-local durable state (`settings.json`, `logs/`, `vaults/<id>/{db,sync,history,state/workspace.json,settings.json}`).
//! - `LOCAL_CACHE`: persistent disposable cache (`vaults/<id>/{core,plugins/<plugin_id>}/`).
//! - `LOCAL_TEMP`: ephemeral per-session temp directory (`<session>/vaults/<id>/{core,plugins/<plugin_id>}/`).
//! - `LOCAL_THUMBNAILS`: disposable thumbnail cache (`vaults/<id>/`, `system/`).
//! - `SHARED_DATA`: syncable plain-text vault metadata under `<vault_root>/.stratomicon/`.

use std::env;
use std::ffi::OsString;
use std::fs;
use std::io::ErrorKind;
#[cfg(unix)]
use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt};
use std::path::{Component, Path, PathBuf};
use std::process;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, PoisonError};
use std::time::{SystemTime, UNIX_EPOCH};

use stratomicon_library::{is_forbidden_control_or_bidi, is_valid_entity_id, Sha256};

use crate::error::CoreError;
use crate::fs_util::{
    ensure_dir_not_symlinked, is_symlink_or_reparse_point, segments_eq_case_insensitive,
    strip_path_prefix_with_case,
};

/// Default application directory name used by installed release builds on desktop.
pub const DEFAULT_APP_STORAGE_DIRECTORY_NAME: &str = "stratomicon";

/// Relative subdirectory under `LOCAL_APP_DATA/vaults/<id>` holding the disposable `SQLite` index.
pub(crate) const VAULT_DB_SUBDIRECTORY: &str = "db";

/// Relative subdirectory under `LOCAL_APP_DATA/vaults/<id>` holding disposable workspace state.
pub(crate) const VAULT_STATE_SUBDIRECTORY: &str = "state";

/// Subdirectory under `LOCAL_APP_DATA`, `LOCAL_CACHE`, `LOCAL_TEMP/<session>`, and `LOCAL_THUMBNAILS`
/// partitioning per-vault local state by stable `<vault_id>` or deterministic path key.
pub(crate) const VAULTS_PARTITION_SUBDIRECTORY: &str = "vaults";

/// Canonical filename for per-vault disposable workspace state inside `state/`.
pub(crate) const WORKSPACE_STATE_BASENAME: &str = "workspace.json";

/// Subdirectory inside `STRATOMICON_DATA_DIR` override roots hosting `LOCAL_CACHE`.
const OVERRIDE_CACHE_SUBDIRECTORY: &str = "cache";

/// Subdirectory inside `STRATOMICON_DATA_DIR` override roots hosting `LOCAL_TEMP`.
const OVERRIDE_TEMP_SUBDIRECTORY: &str = "temp";

/// Prefix for deterministic per-vault state keys when a vault is opened without a registry ID.
const PATH_STATE_KEY_PREFIX: &str = "path-";

/// Canonical filename for local JSON settings (`device` and `vault_local`).
const SETTINGS_JSON_FILE_NAME: &str = "settings.json";

/// Subdirectory inside `<vault_root>/.stratomicon/` holding vault-local external plugin packages.
const SHARED_EXTERNAL_PLUGINS_SUBDIRECTORY: &str = "plugins";

/// Reserved hidden directory inside each vault storing portable shared metadata.
const SHARED_VAULT_DIRECTORY: &str = ".stratomicon";

/// Canonical filename for synced global vault settings inside `<vault_root>/.stratomicon/`.
const SHARED_VAULT_SETTINGS_FILE_NAME: &str = "settings.nom";

/// Subdirectory inside `<vault_root>/.stratomicon/settings/` holding synced per-plugin `.nom` files.
const SHARED_VAULT_PLUGIN_SETTINGS_SUBDIRECTORY: &str = "plugins";

/// Subdirectory inside `<vault_root>/.stratomicon/` holding synced per-plugin settings files.
const SHARED_VAULT_SETTINGS_SUBDIRECTORY: &str = "settings";

/// Subdirectory inside `LOCAL_CACHE` hosting `LOCAL_THUMBNAILS` by default.
const THUMBNAILS_SUBDIRECTORY: &str = "thumbnails";

/// Monotonic sequence counter guaranteeing unique ephemeral storage roots per unconfigured `CoreApi`.
static EPHEMERAL_STORAGE_SEQUENCE: AtomicU64 = AtomicU64::new(1);

/// Configured OS-native local storage roots separating machine-local durable state, persistent
/// caches, ephemeral session temporary storage, and disposable thumbnails.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct StorageRoots {
    /// Persistent machine-local application and per-vault durable state (`LOCAL_APP_DATA`).
    app_data: PathBuf,
    /// Persistent disposable cache root (`LOCAL_CACHE`, accessed strictly via Cache API).
    cache: PathBuf,
    /// Ephemeral session temporary root (`LOCAL_TEMP`, accessed strictly via Cache API).
    temp: PathBuf,
    /// Disposable thumbnail cache root (`LOCAL_THUMBNAILS`, accessed strictly via Thumbnail API).
    thumbnails: PathBuf,
}

impl StorageRoots {
    /// Constructs validated [`StorageRoots`] from four explicit OS-native local directories.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::InvalidVaultPathSegment`] when any path is empty, contains null bytes,
    /// parent traversal (`..`), control/`BiDi` characters, or points to an existing symlink or
    /// non-directory file.
    pub fn new(
        local_app_data: PathBuf,
        local_cache: PathBuf,
        local_temp: PathBuf,
        local_thumbnails: PathBuf,
    ) -> Result<Self, CoreError> {
        validate_storage_root_path(&local_app_data)?;
        validate_storage_root_path(&local_cache)?;
        validate_storage_root_path(&local_temp)?;
        validate_storage_root_path(&local_thumbnails)?;
        Ok(Self {
            app_data: local_app_data,
            cache: local_cache,
            temp: local_temp,
            thumbnails: local_thumbnails,
        })
    }

    /// Derives all four local roots underneath one explicit override directory (such as
    /// `STRATOMICON_DATA_DIR`, `--data-dir`, or an isolated test root).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::InvalidVaultPathSegment`] when `root` fails safety validation.
    pub fn from_override_root(root: &Path) -> Result<Self, CoreError> {
        validate_storage_root_path(root)?;
        let local_app_data = root.to_path_buf();
        let local_cache = root.join(OVERRIDE_CACHE_SUBDIRECTORY);
        let local_temp = root.join(OVERRIDE_TEMP_SUBDIRECTORY);
        let local_thumbnails = local_cache.join(THUMBNAILS_SUBDIRECTORY);
        Self::new(local_app_data, local_cache, local_temp, local_thumbnails)
    }

    /// Resolves OS-standard desktop roots (`XDG` on Linux, `%LOCALAPPDATA%`/`%TEMP%` on Windows)
    /// for `app_dir_name` (for example `"stratomicon"` or `"dev.stratomicon.app"`).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::InvalidVaultPathSegment`] when `app_dir_name` is unsafe or the host
    /// environment cannot provide valid absolute storage directories.
    pub fn resolve_os_defaults(app_dir_name: &str) -> Result<Self, CoreError> {
        resolve_os_defaults_with_env(
            app_dir_name,
            cfg!(windows),
            &env::temp_dir(),
            &current_unix_user_tag(),
            |key| env::var_os(key),
        )
    }

    /// Resolves the OS-native temporary storage directory (`XDG_RUNTIME_DIR` on Linux,
    /// `%TEMP%`/`%TMP%` on Windows, or per-user `<temp_dir>/<dir_name>-uid-<uid>` fallback on
    /// Unix) independent of `XDG_DATA_HOME`, `XDG_CACHE_HOME`, and `HOME`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::InvalidVaultPathSegment`] when `dir_name` or the resolved path fails
    /// safety validation.
    pub fn resolve_os_temp_dir(dir_name: &str) -> Result<PathBuf, CoreError> {
        resolve_os_temp_dir_with_env(
            dir_name,
            cfg!(windows),
            &env::temp_dir(),
            &current_unix_user_tag(),
            |key| env::var_os(key),
        )
    }

    /// Returns the configured `LOCAL_APP_DATA` root directory.
    #[must_use]
    pub fn local_app_data(&self) -> &Path {
        self.app_data.as_path()
    }

    /// Returns the configured `LOCAL_CACHE` root directory.
    #[must_use]
    pub fn local_cache(&self) -> &Path {
        self.cache.as_path()
    }

    /// Returns the configured `LOCAL_TEMP` root directory.
    #[must_use]
    pub fn local_temp(&self) -> &Path {
        self.temp.as_path()
    }

    /// Returns the configured `LOCAL_THUMBNAILS` root directory.
    #[must_use]
    pub fn local_thumbnails(&self) -> &Path {
        self.thumbnails.as_path()
    }

    /// Re-validates all four configured root paths against symlinks, traversal, and non-directories.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::InvalidVaultPathSegment`] on any path-safety violation.
    pub(crate) fn validate(&self) -> Result<(), CoreError> {
        validate_storage_root_path(&self.app_data)?;
        validate_storage_root_path(&self.cache)?;
        validate_storage_root_path(&self.temp)?;
        validate_storage_root_path(&self.thumbnails)
    }
}

/// Internal single path authority owned by [`crate::CoreApi`], ensuring every local store,
/// thumbnail cache, future Cache API, and shared `.stratomicon` path originates from one module.
pub(crate) struct StorageLayout {
    ephemeral_root: Option<PathBuf>,
    explicit: bool,
    retired_ephemeral_roots: Mutex<Vec<PathBuf>>,
    roots: StorageRoots,
}

impl StorageLayout {
    /// Creates an isolated ephemeral [`StorageLayout`] rooted in the OS temp directory so
    /// unconfigured in-memory library or test sessions never write local state into vaults.
    #[must_use]
    pub(crate) fn new_ephemeral() -> Self {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let sequence = EPHEMERAL_STORAGE_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let root = env::temp_dir().join(format!(
            "stratomicon-ephemeral-{}-{nanos}-{sequence}",
            process::id()
        ));
        let roots = StorageRoots {
            app_data: root.clone(),
            cache: root.join(OVERRIDE_CACHE_SUBDIRECTORY),
            temp: root.join(OVERRIDE_TEMP_SUBDIRECTORY),
            thumbnails: root
                .join(OVERRIDE_CACHE_SUBDIRECTORY)
                .join(THUMBNAILS_SUBDIRECTORY),
        };
        Self {
            ephemeral_root: Some(root),
            explicit: false,
            retired_ephemeral_roots: Mutex::new(Vec::new()),
            roots,
        }
    }

    /// Best-effort deletes any previously retired ephemeral storage roots after active vault
    /// handles (such as `SQLite` connections) have been closed.
    pub(crate) fn cleanup_retired_ephemeral_roots(&self) {
        let retired = {
            let mut guard = self
                .retired_ephemeral_roots
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            std::mem::take(&mut *guard)
        };
        for root in retired {
            remove_ephemeral_dir_best_effort(&root);
        }
    }

    /// Replaces the active roots with host-configured [`StorageRoots`], deferring cleanup of any
    /// prior ephemeral directory until vault teardown or drop.
    pub(crate) fn configure(&mut self, roots: StorageRoots) {
        self.retire_ephemeral_root();
        self.roots = roots;
        self.explicit = true;
    }

    /// Configures roots derived from `parent` only when no explicit host [`StorageRoots`] have
    /// been attached yet (for example standalone tests calling only `configure_settings_path`),
    /// deferring cleanup of any prior ephemeral directory until vault teardown or drop.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::InvalidVaultPathSegment`] if `parent` fails path validation.
    pub(crate) fn configure_fallback_from_override_if_implicit(
        &mut self,
        parent: &Path,
    ) -> Result<bool, CoreError> {
        if self.explicit {
            return Ok(false);
        }
        let derived = StorageRoots::from_override_root(parent)?;
        self.retire_ephemeral_root();
        self.roots = derived;
        Ok(true)
    }

    /// Computes a deterministic `path-<16-hex>` state directory name from a verified canonical vault root.
    #[must_use]
    pub(crate) fn deterministic_vault_path_key(canonical_root: &Path) -> String {
        let mut normalized = canonical_root.to_string_lossy().replace('\\', "/");
        if cfg!(windows) {
            normalized = normalized.to_lowercase();
        }
        let mut hasher = Sha256::new();
        hasher.update(normalized.as_bytes());
        let digest = hasher.finalize_hex();
        let prefix = digest.get(..16).unwrap_or(&digest);
        format!("{PATH_STATE_KEY_PREFIX}{prefix}")
    }

    /// Returns the active [`StorageRoots`].
    #[must_use]
    pub(crate) const fn roots(&self) -> &StorageRoots {
        &self.roots
    }

    /// Best-effort purges non-symlink `LOCAL_CACHE/vaults/<vault_id>` and any
    /// `LOCAL_TEMP/*/vaults/<vault_id>` directories belonging to a removed vault (unit tests).
    #[cfg(test)]
    pub(crate) fn purge_vault_cache_and_temp(&self, vault_id: &str) {
        purge_vault_under_roots(
            Some(self.roots.local_cache()),
            Some(self.roots.local_temp()),
            vault_id,
        );
    }

    /// Resolves `<local_app_data>/vaults/<vault_key>` inside an explicit `LOCAL_APP_DATA` root.
    #[must_use]
    pub(crate) fn vault_app_data_dir_under(local_app_data: &Path, vault_key: &str) -> PathBuf {
        local_app_data
            .join(VAULTS_PARTITION_SUBDIRECTORY)
            .join(vault_key)
    }

    /// Resolves `<vault_local_dir>/db` for the disposable `SQLite` index and recovery ledger.
    #[must_use]
    pub(crate) fn vault_db_dir_under(vault_local_dir: &Path) -> PathBuf {
        vault_local_dir.join(VAULT_DB_SUBDIRECTORY)
    }

    /// Resolves `<vault_root>/.stratomicon/plugins` for vault-local external plugin packages.
    #[must_use]
    pub(crate) fn vault_external_plugins_dir(vault_root: &Path) -> PathBuf {
        vault_root
            .join(SHARED_VAULT_DIRECTORY)
            .join(SHARED_EXTERNAL_PLUGINS_SUBDIRECTORY)
    }

    /// Resolves `<local_app_data>/vaults/<vault_id>/settings.json` for `vault_local` settings.
    #[must_use]
    pub(crate) fn vault_local_settings_path_under(
        local_app_data: &Path,
        vault_id: &str,
    ) -> PathBuf {
        Self::vault_app_data_dir_under(local_app_data, vault_id).join(SETTINGS_JSON_FILE_NAME)
    }

    /// Resolves `<vault_root>/.stratomicon/settings.nom` for synced global vault settings.
    #[must_use]
    pub(crate) fn vault_shared_settings_path(vault_root: &Path) -> PathBuf {
        vault_root
            .join(SHARED_VAULT_DIRECTORY)
            .join(SHARED_VAULT_SETTINGS_FILE_NAME)
    }

    /// Resolves `<vault_root>/.stratomicon/settings` holding synced plugin settings directories.
    #[must_use]
    pub(crate) fn vault_shared_settings_dir(vault_root: &Path) -> PathBuf {
        vault_root
            .join(SHARED_VAULT_DIRECTORY)
            .join(SHARED_VAULT_SETTINGS_SUBDIRECTORY)
    }

    /// Resolves `<vault_root>/.stratomicon/settings/plugins` holding per-plugin `.nom` settings files.
    #[must_use]
    pub(crate) fn vault_shared_plugin_settings_dir(vault_root: &Path) -> PathBuf {
        Self::vault_shared_settings_dir(vault_root).join(SHARED_VAULT_PLUGIN_SETTINGS_SUBDIRECTORY)
    }

    /// Resolves `<vault_root>/.stratomicon/settings/plugins/<plugin_id>.nom` for one plugin.
    #[must_use]
    pub(crate) fn vault_shared_plugin_settings_path(vault_root: &Path, plugin_id: &str) -> PathBuf {
        Self::vault_shared_plugin_settings_dir(vault_root).join(format!("{plugin_id}.nom"))
    }

    /// Resolves `<vault_local_dir>/state` for disposable workspace state files.
    #[must_use]
    pub(crate) fn vault_state_dir_under(vault_local_dir: &Path) -> PathBuf {
        vault_local_dir.join(VAULT_STATE_SUBDIRECTORY)
    }

    /// Resolves `<vault_local_dir>/state/workspace.json` for disposable per-vault workspace state.
    #[must_use]
    pub(crate) fn vault_workspace_state_path_under(vault_local_dir: &Path) -> PathBuf {
        Self::vault_state_dir_under(vault_local_dir).join(WORKSPACE_STATE_BASENAME)
    }

    /// Defers removal of the auto-allocated ephemeral root directory until vault teardown or drop
    /// so active `SQLite` handles are never unlinked while open.
    fn retire_ephemeral_root(&mut self) {
        let Some(ephemeral) = self.ephemeral_root.take() else {
            return;
        };
        let mut guard = self
            .retired_ephemeral_roots
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        guard.push(ephemeral);
    }
}

impl Drop for StorageLayout {
    fn drop(&mut self) {
        self.cleanup_retired_ephemeral_roots();
        if let Some(ephemeral) = self.ephemeral_root.take() {
            remove_ephemeral_dir_best_effort(&ephemeral);
        }
    }
}

/// Ensures `directory` exists as a private (`0700` on Unix), non-symlink directory owned by the
/// current user suitable for `LOCAL_TEMP` session storage.
///
/// # Errors
///
/// Returns [`CoreError`] when the path is a symlink, not owned by the current Unix user, fails
/// `0700` permission hardening, or directory creation fails.
pub fn ensure_private_temp_directory(directory: &Path) -> Result<(), CoreError> {
    validate_storage_root_path(directory)?;
    let normalized: PathBuf = directory.components().collect();
    let target = if normalized.as_os_str().is_empty() {
        directory
    } else {
        normalized.as_path()
    };
    match fs::symlink_metadata(target) {
        Ok(_) => verify_and_harden_private_temp_dir(target),
        Err(error) if error.kind() == ErrorKind::NotFound => {
            let mut builder = fs::DirBuilder::new();
            builder.recursive(true);
            #[cfg(unix)]
            builder.mode(0o700);
            match builder.create(target) {
                Ok(()) => {}
                Err(create_error) if create_error.kind() == ErrorKind::AlreadyExists => {}
                Err(create_error) => return Err(CoreError::Io(create_error)),
            }
            verify_and_harden_private_temp_dir(target)
        }
        Err(error) => Err(CoreError::Io(error)),
    }
}

/// Returns `true` when `plugin_id` is a valid plugin namespace (`[a-z][a-z0-9-]{0,31}`, `!= "core"`).
#[must_use]
pub(crate) fn is_valid_plugin_scope_id(plugin_id: &str) -> bool {
    plugin_id != "core" && is_valid_settings_domain_id(plugin_id)
}

/// Returns `true` when `name` is a valid settings domain name (`[a-z][a-z0-9-]{0,31}`).
#[must_use]
pub(crate) fn is_valid_settings_domain_id(name: &str) -> bool {
    let bytes = name.as_bytes();
    if bytes.is_empty() || bytes.len() > 32 {
        return false;
    }
    if matches!(name, "NOM" | "deleted" | "ruleset" | "config" | "settings") {
        return false;
    }
    if !bytes[0].is_ascii_lowercase() {
        return false;
    }
    bytes
        .iter()
        .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || *byte == b'-')
}

/// Returns `true` when `vault_key` is a valid 10-char `Base62` vault ID or `path-<16-hex>` key.
#[must_use]
pub(crate) fn is_valid_vault_partition_key(vault_key: &str) -> bool {
    if is_valid_entity_id(vault_key) {
        return true;
    }
    if let Some(hex) = vault_key.strip_prefix(PATH_STATE_KEY_PREFIX) {
        return hex.len() == 16
            && hex
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte));
    }
    false
}

/// Best-effort purges `<cache_root>/vaults/<vault_key>` and `<temp_root>/*/vaults/<vault_key>`
/// after verifying non-symlink roots and single-segment canonical child containment.
pub(crate) fn purge_vault_under_roots(
    cache_root: Option<&Path>,
    temp_root: Option<&Path>,
    vault_key: &str,
) {
    if !is_valid_vault_partition_key(vault_key) {
        return;
    }
    if let Some(cache) = cache_root {
        remove_contained_vault_subdir(cache, vault_key);
    }
    let Some(temp) = temp_root else {
        return;
    };
    if ensure_dir_not_symlinked(temp, "LOCAL_TEMP root must not be a symbolic link.").is_err() {
        return;
    }
    let Ok(temp_meta) = fs::symlink_metadata(temp) else {
        return;
    };
    if is_symlink_or_reparse_point(&temp_meta) || !temp_meta.is_dir() {
        return;
    }
    let Ok(canonical_temp) = fs::canonicalize(temp) else {
        return;
    };
    let Ok(entries) = fs::read_dir(temp) else {
        return;
    };
    for entry in entries.flatten().take(512) {
        let session_name = entry.file_name();
        let Some(session_name_str) = session_name.to_str() else {
            continue;
        };
        let session_path = entry.path();
        let Ok(session_meta) = fs::symlink_metadata(&session_path) else {
            continue;
        };
        if is_symlink_or_reparse_point(&session_meta) || !session_meta.is_dir() {
            continue;
        }
        let Ok(canonical_session) = fs::canonicalize(&session_path) else {
            continue;
        };
        let Some(session_relative) =
            strip_path_prefix_with_case(&canonical_session, &canonical_temp, cfg!(windows))
        else {
            continue;
        };
        if !is_single_normal_segment(&session_relative, session_name_str) {
            continue;
        }
        remove_contained_vault_subdir(&session_path, vault_key);
    }
}

/// Validates a host-provided storage root path against empty inputs, NUL/control/`BiDi` scalars,
/// parent traversal (`..`), and existing symlinks or non-directory files.
///
/// # Errors
///
/// Returns [`CoreError::InvalidVaultPathSegment`] when validation fails.
pub(crate) fn validate_storage_root_path(directory: &Path) -> Result<(), CoreError> {
    if directory.as_os_str().is_empty() || directory.as_os_str().as_encoded_bytes().contains(&0) {
        return Err(CoreError::InvalidVaultPathSegment);
    }
    if let Some(raw) = directory.to_str() {
        if raw.trim().is_empty() || raw.chars().any(is_forbidden_control_or_bidi) {
            return Err(CoreError::InvalidVaultPathSegment);
        }
    }
    if directory
        .components()
        .any(|component| matches!(component, Component::ParentDir))
    {
        return Err(CoreError::InvalidVaultPathSegment);
    }
    match ensure_dir_not_symlinked(
        directory,
        "Storage root directory must be a non-symlink directory.",
    ) {
        Ok(()) => Ok(()),
        Err(CoreError::Io(error)) if error.kind() == ErrorKind::InvalidInput => {
            Err(CoreError::InvalidVaultPathSegment)
        }
        Err(error) => Err(error),
    }
}

/// Returns the current Unix numeric UID using `std`-only `/proc/self` metadata when available.
#[cfg(unix)]
fn current_unix_uid() -> Option<u32> {
    fs::metadata("/proc/self").ok().map(|meta| meta.uid())
}

/// Returns a safe per-user suffix for Unix fallback `/tmp/<app>-<user>` directories.
fn current_unix_user_tag() -> String {
    #[cfg(unix)]
    {
        if let Some(uid) = current_unix_uid() {
            return format!("uid-{uid}");
        }
    }
    if let Some(user) = env::var_os("USER") {
        let sanitized: String = user
            .to_string_lossy()
            .chars()
            .filter(|ch| ch.is_ascii_alphanumeric() || *ch == '-' || *ch == '_')
            .take(32)
            .collect();
        if !sanitized.is_empty() {
            return sanitized;
        }
    }
    format!("pid-{}", process::id())
}

/// Validates a single directory leaf segment (`"stratomicon"` or `"dev.stratomicon.app"`).
fn is_safe_app_dir_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && !matches!(name, "." | "..")
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
}

/// Returns `true` when `relative` consists of exactly one [`Component::Normal`] segment matching `expected`.
fn is_single_normal_segment(relative: &Path, expected: &str) -> bool {
    let mut components = relative.components();
    let Some(Component::Normal(segment)) = components.next() else {
        return false;
    };
    if components.next().is_some() {
        return false;
    }
    segment.to_str().is_some_and(|actual| {
        if cfg!(windows) {
            segments_eq_case_insensitive(actual, expected)
        } else {
            actual == expected
        }
    })
}

/// Resolves an absolute path from an environment variable lookup closure.
fn lookup_absolute_env_path<F>(env_lookup: &F, key: &str) -> Option<PathBuf>
where
    F: Fn(&str) -> Option<OsString>,
{
    let value = env_lookup(key)?;
    let path = PathBuf::from(value);
    if !path.is_absolute() {
        return None;
    }
    let text = path.to_string_lossy();
    if text.trim().is_empty()
        || text.contains('\0')
        || text.chars().any(is_forbidden_control_or_bidi)
        || path
            .components()
            .any(|component| matches!(component, Component::ParentDir))
    {
        return None;
    }
    Some(path)
}

/// Best-effort deletes `<root>/vaults/<vault_key>` only after verifying non-symlink roots and
/// single-segment canonical child containment for both `vaults` and `<vault_key>`.
fn remove_contained_vault_subdir(root: &Path, vault_key: &str) {
    if ensure_dir_not_symlinked(root, "Storage root must not be a symbolic link.").is_err() {
        return;
    }
    let Ok(canonical_root) = fs::canonicalize(root) else {
        return;
    };
    let vaults_dir = root.join(VAULTS_PARTITION_SUBDIRECTORY);
    let Ok(vaults_meta) = fs::symlink_metadata(&vaults_dir) else {
        return;
    };
    if is_symlink_or_reparse_point(&vaults_meta) || !vaults_meta.is_dir() {
        return;
    }
    let Ok(canonical_vaults) = fs::canonicalize(&vaults_dir) else {
        return;
    };
    let Some(vaults_relative) =
        strip_path_prefix_with_case(&canonical_vaults, &canonical_root, cfg!(windows))
    else {
        return;
    };
    if !is_single_normal_segment(&vaults_relative, VAULTS_PARTITION_SUBDIRECTORY) {
        return;
    }
    let target = vaults_dir.join(vault_key);
    let Ok(target_meta) = fs::symlink_metadata(&target) else {
        return;
    };
    if is_symlink_or_reparse_point(&target_meta) || !target_meta.is_dir() {
        return;
    }
    let Ok(canonical_target) = fs::canonicalize(&target) else {
        return;
    };
    let Some(target_relative) =
        strip_path_prefix_with_case(&canonical_target, &canonical_vaults, cfg!(windows))
    else {
        return;
    };
    if !is_single_normal_segment(&target_relative, vault_key) {
        return;
    }
    let _ = fs::remove_dir_all(&target);
}

/// Best-effort deletes a retired auto-allocated ephemeral directory when non-symlinked.
fn remove_ephemeral_dir_best_effort(directory: &Path) {
    if let Ok(meta) = fs::symlink_metadata(directory) {
        if !is_symlink_or_reparse_point(&meta) && meta.is_dir() {
            let _ = fs::remove_dir_all(directory);
        }
    }
}

/// Pure testable OS default resolver mapping `LOCAL_APP_DATA`, `LOCAL_CACHE`, `LOCAL_TEMP`,
/// and `LOCAL_THUMBNAILS` on Linux (`XDG`) and Windows (`%LOCALAPPDATA%` / `%TEMP%`).
pub(crate) fn resolve_os_defaults_with_env<F>(
    app_dir_name: &str,
    is_windows: bool,
    os_temp_dir: &Path,
    unix_user_tag: &str,
    env_lookup: F,
) -> Result<StorageRoots, CoreError>
where
    F: Fn(&str) -> Option<OsString>,
{
    if !is_safe_app_dir_name(app_dir_name) {
        return Err(CoreError::InvalidVaultPathSegment);
    }
    let local_temp = resolve_os_temp_dir_with_env(
        app_dir_name,
        is_windows,
        os_temp_dir,
        unix_user_tag,
        |key| env_lookup(key),
    )?;
    if is_windows {
        let local_app_data_base = lookup_absolute_env_path(&env_lookup, "LOCALAPPDATA")
            .ok_or(CoreError::InvalidVaultPathSegment)?;
        let local_app_data = local_app_data_base.join(app_dir_name);
        let local_cache = local_app_data.join(OVERRIDE_CACHE_SUBDIRECTORY);
        let local_thumbnails = local_cache.join(THUMBNAILS_SUBDIRECTORY);
        return StorageRoots::new(local_app_data, local_cache, local_temp, local_thumbnails);
    }

    let local_app_data =
        if let Some(xdg_data_home) = lookup_absolute_env_path(&env_lookup, "XDG_DATA_HOME") {
            xdg_data_home.join(app_dir_name)
        } else if let Some(home) = lookup_absolute_env_path(&env_lookup, "HOME") {
            home.join(".local").join("share").join(app_dir_name)
        } else {
            return Err(CoreError::InvalidVaultPathSegment);
        };

    let local_cache =
        if let Some(xdg_cache_home) = lookup_absolute_env_path(&env_lookup, "XDG_CACHE_HOME") {
            xdg_cache_home.join(app_dir_name)
        } else if let Some(home) = lookup_absolute_env_path(&env_lookup, "HOME") {
            home.join(".cache").join(app_dir_name)
        } else {
            return Err(CoreError::InvalidVaultPathSegment);
        };

    let local_thumbnails = local_cache.join(THUMBNAILS_SUBDIRECTORY);
    StorageRoots::new(local_app_data, local_cache, local_temp, local_thumbnails)
}

/// Pure testable OS temp resolver using `XDG_RUNTIME_DIR` (Unix), `%TEMP%`/`%TMP%` (Windows), or
/// per-user `<os_temp_dir>/<dir_name>-<unix_user_tag>` fallback independent of data/cache/home env.
pub(crate) fn resolve_os_temp_dir_with_env<F>(
    dir_name: &str,
    is_windows: bool,
    os_temp_dir: &Path,
    unix_user_tag: &str,
    env_lookup: F,
) -> Result<PathBuf, CoreError>
where
    F: Fn(&str) -> Option<OsString>,
{
    if !is_safe_app_dir_name(dir_name) {
        return Err(CoreError::InvalidVaultPathSegment);
    }
    let local_temp = if is_windows {
        let temp_base = lookup_absolute_env_path(&env_lookup, "TEMP")
            .or_else(|| lookup_absolute_env_path(&env_lookup, "TMP"))
            .unwrap_or_else(|| os_temp_dir.to_path_buf());
        temp_base.join(dir_name)
    } else if let Some(xdg_runtime_dir) = lookup_absolute_env_path(&env_lookup, "XDG_RUNTIME_DIR") {
        xdg_runtime_dir.join(dir_name)
    } else {
        os_temp_dir.join(format!("{dir_name}-{unix_user_tag}"))
    };
    validate_storage_root_path(&local_temp)?;
    Ok(local_temp)
}

/// Re-stats `target` via `symlink_metadata`, rejects symlinks/non-directories and wrong/missing
/// Unix UIDs, and tightens overly permissive Unix directory modes to `0700` with post-chmod re-stat.
fn verify_and_harden_private_temp_dir(target: &Path) -> Result<(), CoreError> {
    let metadata = fs::symlink_metadata(target)?;
    if is_symlink_or_reparse_point(&metadata) || !metadata.is_dir() {
        return Err(CoreError::InvalidVaultPathSegment);
    }
    #[cfg(unix)]
    {
        let current_uid = current_unix_uid().ok_or(CoreError::InvalidVaultPathSegment)?;
        if metadata.uid() != current_uid {
            return Err(CoreError::InvalidVaultPathSegment);
        }
        if (metadata.mode() & 0o077) != 0 {
            if fs::set_permissions(target, fs::Permissions::from_mode(0o700)).is_err() {
                return Err(CoreError::InvalidVaultPathSegment);
            }
            let verified =
                fs::symlink_metadata(target).map_err(|_| CoreError::InvalidVaultPathSegment)?;
            if is_symlink_or_reparse_point(&verified)
                || !verified.is_dir()
                || verified.uid() != current_uid
                || (verified.mode() & 0o077) != 0
            {
                return Err(CoreError::InvalidVaultPathSegment);
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    static TEST_DIR_SEQUENCE: AtomicU64 = AtomicU64::new(1);

    fn unique_test_dir(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let sequence = TEST_DIR_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let dir = env::temp_dir().join(format!(
            "stratomicon-layout-{tag}-{}-{nanos}-{sequence}",
            process::id()
        ));
        fs::create_dir_all(&dir).expect("create test dir");
        dir
    }

    #[test]
    fn resolve_os_defaults_maps_linux_xdg_and_runtime_dir() {
        let base = unique_test_dir("linux-xdg");
        let xdg_data = base.join("xdg-data");
        let xdg_cache = base.join("xdg-cache");
        let xdg_runtime = base.join("xdg-runtime");
        let fallback_tmp = base.join("fallback-tmp");

        let roots =
            resolve_os_defaults_with_env("stratomicon", false, &fallback_tmp, "uid-1000", |key| {
                match key {
                    "XDG_DATA_HOME" => Some(xdg_data.as_os_str().to_os_string()),
                    "XDG_CACHE_HOME" => Some(xdg_cache.as_os_str().to_os_string()),
                    "XDG_RUNTIME_DIR" => Some(xdg_runtime.as_os_str().to_os_string()),
                    _ => None,
                }
            })
            .expect("resolve linux xdg roots");

        assert_eq!(roots.local_app_data(), xdg_data.join("stratomicon"));
        assert_eq!(roots.local_cache(), xdg_cache.join("stratomicon"));
        assert_eq!(
            roots.local_thumbnails(),
            xdg_cache.join("stratomicon").join("thumbnails")
        );
        assert_eq!(roots.local_temp(), xdg_runtime.join("stratomicon"));

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn resolve_os_defaults_maps_linux_home_and_uid_temp_fallback() {
        let base = unique_test_dir("linux-home");
        let home = base.join("home-user");
        let fallback_tmp = base.join("sys-tmp");

        let roots = resolve_os_defaults_with_env(
            "dev.stratomicon.app",
            false,
            &fallback_tmp,
            "uid-1000",
            |key| match key {
                "HOME" => Some(home.as_os_str().to_os_string()),
                _ => None,
            },
        )
        .expect("resolve linux home roots");

        assert_eq!(
            roots.local_app_data(),
            home.join(".local")
                .join("share")
                .join("dev.stratomicon.app")
        );
        assert_eq!(
            roots.local_cache(),
            home.join(".cache").join("dev.stratomicon.app")
        );
        assert_eq!(
            roots.local_thumbnails(),
            home.join(".cache")
                .join("dev.stratomicon.app")
                .join("thumbnails")
        );
        assert_eq!(
            roots.local_temp(),
            fallback_tmp.join("dev.stratomicon.app-uid-1000")
        );

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn resolve_os_defaults_maps_windows_localappdata_and_user_temp() {
        let base = unique_test_dir("windows-roots");
        let local_app_data = base.join("LocalAppData");
        let user_temp = base.join("UserTemp");
        let fallback_tmp = base.join("FallbackTemp");

        let roots =
            resolve_os_defaults_with_env("stratomicon", true, &fallback_tmp, "ignored", |key| {
                match key {
                    "LOCALAPPDATA" => Some(local_app_data.as_os_str().to_os_string()),
                    "TEMP" => Some(user_temp.as_os_str().to_os_string()),
                    _ => None,
                }
            })
            .expect("resolve windows roots");

        assert_eq!(roots.local_app_data(), local_app_data.join("stratomicon"));
        assert_eq!(
            roots.local_cache(),
            local_app_data.join("stratomicon").join("cache")
        );
        assert_eq!(
            roots.local_thumbnails(),
            local_app_data
                .join("stratomicon")
                .join("cache")
                .join("thumbnails")
        );
        assert_eq!(roots.local_temp(), user_temp.join("stratomicon"));

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn from_override_root_and_validation_reject_traversal_and_files() {
        let base = unique_test_dir("override-validation");
        let roots = StorageRoots::from_override_root(&base).expect("override root");
        assert_eq!(roots.local_app_data(), base);
        assert_eq!(roots.local_cache(), base.join("cache"));
        assert_eq!(roots.local_temp(), base.join("temp"));
        assert_eq!(
            roots.local_thumbnails(),
            base.join("cache").join("thumbnails")
        );

        let traversal = base.join("..").join("escape");
        assert!(matches!(
            StorageRoots::from_override_root(&traversal),
            Err(CoreError::InvalidVaultPathSegment)
        ));

        let regular_file = base.join("not-a-dir");
        fs::write(&regular_file, b"file").expect("write regular file");
        assert!(matches!(
            StorageRoots::from_override_root(&regular_file),
            Err(CoreError::InvalidVaultPathSegment)
        ));

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn purge_vault_cache_and_temp_cleans_only_target_vault_id() {
        let base = unique_test_dir("purge-vault");
        let mut layout = StorageLayout::new_ephemeral();
        layout.configure(StorageRoots::from_override_root(&base).expect("override roots"));

        let target_id = "8pQr2mK4nV";
        let sibling_id = "9qRs3nL5oW";
        let target_cache = base.join("cache").join("vaults").join(target_id);
        let sibling_cache = base.join("cache").join("vaults").join(sibling_id);
        let target_temp = base
            .join("temp")
            .join("session-1")
            .join("vaults")
            .join(target_id);
        let sibling_temp = base
            .join("temp")
            .join("session-1")
            .join("vaults")
            .join(sibling_id);
        fs::create_dir_all(&target_cache).expect("create target cache");
        fs::create_dir_all(&sibling_cache).expect("create sibling cache");
        fs::create_dir_all(&target_temp).expect("create target temp");
        fs::create_dir_all(&sibling_temp).expect("create sibling temp");
        fs::write(target_cache.join("entry.bin"), b"drop").expect("write target cache");
        fs::write(sibling_cache.join("entry.bin"), b"keep").expect("write sibling cache");
        fs::write(target_temp.join("tmp.bin"), b"drop").expect("write target temp");
        fs::write(sibling_temp.join("tmp.bin"), b"keep").expect("write sibling temp");

        layout.purge_vault_cache_and_temp(target_id);

        assert!(!target_cache.exists(), "target vault cache must be removed");
        assert!(sibling_cache.exists(), "sibling vault cache must remain");
        assert!(!target_temp.exists(), "target vault temp must be removed");
        assert!(sibling_temp.exists(), "sibling vault temp must remain");

        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn ensure_private_temp_directory_enforces_0700_tightens_existing_and_rejects_symlinks() {
        use std::os::unix::fs::{symlink, PermissionsExt};

        let base = unique_test_dir("private-temp");
        let temp_dir = base.join("stratomicon-uid-1000");
        ensure_private_temp_directory(&temp_dir).expect("create private temp dir");
        let mode = fs::symlink_metadata(&temp_dir)
            .expect("stat temp dir")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o700, "private temp dir must use 0700 permissions");

        // Pre-existing overly permissive directory owned by current UID must be tightened to 0700.
        let permissive_dir = base.join("existing-0755");
        fs::create_dir_all(&permissive_dir).expect("create permissive dir");
        fs::set_permissions(&permissive_dir, fs::Permissions::from_mode(0o755))
            .expect("set 0755 permissions");
        ensure_private_temp_directory(&permissive_dir).expect("tighten pre-existing 0755 temp dir");
        let tightened_mode = fs::symlink_metadata(&permissive_dir)
            .expect("stat tightened dir")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(
            tightened_mode, 0o700,
            "existing permissive temp dir must be tightened to 0700"
        );

        let outside = base.join("outside");
        fs::create_dir_all(&outside).expect("create outside");
        let link = base.join("linked-temp");
        symlink(&outside, &link).expect("create symlink");
        assert!(matches!(
            ensure_private_temp_directory(&link),
            Err(CoreError::InvalidVaultPathSegment)
        ));

        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn remove_contained_vault_subdir_refuses_symlinked_root_without_external_deletion() {
        use std::os::unix::fs::symlink;

        let base = unique_test_dir("symlinked-root-purge");
        let victim = base.join("victim");
        let victim_vault = victim.join("vaults").join("8pQr2mK4nV");
        fs::create_dir_all(&victim_vault).expect("create victim vault dir");
        fs::write(victim_vault.join("keep.bin"), b"intact").expect("write victim file");

        let linked_root = base.join("linked-cache-root");
        symlink(&victim, &linked_root).expect("symlink cache root to victim");
        remove_contained_vault_subdir(&linked_root, "8pQr2mK4nV");

        assert!(
            victim_vault.join("keep.bin").is_file(),
            "symlinked root must never delete external victim files"
        );
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn resolve_os_temp_dir_with_env_works_without_data_cache_or_home() {
        let base = unique_test_dir("resolve-temp-only");
        let runtime_dir = base.join("runtime");
        let fallback_tmp = base.join("sys-tmp");

        let linux_runtime =
            resolve_os_temp_dir_with_env("stratomicon", false, &fallback_tmp, "uid-1000", |key| {
                if key == "XDG_RUNTIME_DIR" {
                    Some(runtime_dir.as_os_str().to_os_string())
                } else {
                    None
                }
            })
            .expect("resolve linux runtime dir without HOME");
        assert_eq!(linux_runtime, runtime_dir.join("stratomicon"));

        let linux_fallback =
            resolve_os_temp_dir_with_env("stratomicon", false, &fallback_tmp, "uid-1000", |_| None)
                .expect("resolve linux fallback temp dir without HOME");
        assert_eq!(linux_fallback, fallback_tmp.join("stratomicon-uid-1000"));

        let windows_tmp =
            resolve_os_temp_dir_with_env("stratomicon", true, &fallback_tmp, "ignored", |key| {
                if key == "TMP" {
                    Some(runtime_dir.as_os_str().to_os_string())
                } else {
                    None
                }
            })
            .expect("resolve windows TMP dir");
        assert_eq!(windows_tmp, runtime_dir.join("stratomicon"));

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn retired_ephemeral_roots_defer_deletion_until_cleanup_or_drop() {
        let base = unique_test_dir("retired-ephemeral");
        let mut layout = StorageLayout::new_ephemeral();
        let ephemeral_dir = layout.roots().local_app_data().to_path_buf();
        fs::create_dir_all(&ephemeral_dir).expect("materialize ephemeral dir");
        let marker = ephemeral_dir.join("live-handle.marker");
        fs::write(&marker, b"active").expect("write marker");

        layout.configure(StorageRoots::from_override_root(&base).expect("override roots"));
        assert!(
            marker.is_file(),
            "configure must defer ephemeral root deletion while vault handles may still be open"
        );

        layout.cleanup_retired_ephemeral_roots();
        assert!(
            !ephemeral_dir.exists(),
            "cleanup_retired_ephemeral_roots must delete retired ephemeral root"
        );

        let _ = fs::remove_dir_all(&base);
    }
}
