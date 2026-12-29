// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Symlink-safe atomic on-disk persistence store for device-local `context_menus.json`.

use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use stratomicon_library::NomUtcTimestamp;

use crate::error::CoreError;
use crate::fs_util::{
    ensure_dir_not_symlinked, is_symlink_or_reparse_point, read_regular_file_bounded_bytes,
    write_utf8_atomically,
};

use super::types::{
    parse_stored_context_menus, validate_context_menus_structure, ContextMenusConfig,
    ContextMenusSnapshot, StoredContextMenusFile, CONTEXT_MENUS_FILE_NAME,
    MAX_CONTEXT_MENUS_FILE_BYTES,
};

/// Manages device-local custom radial context menu profiles persisted at
/// `<app_local_data_dir>/context_menus.json`.
pub(crate) struct ContextMenuStore {
    file_path: Option<PathBuf>,
    stored: Option<StoredContextMenusFile>,
}

impl ContextMenuStore {
    /// Creates an in-memory [`ContextMenuStore`] with no on-disk file attached.
    #[must_use]
    pub(crate) const fn new() -> Self {
        Self {
            file_path: None,
            stored: None,
        }
    }

    /// Attaches `<app_data_dir>/context_menus.json` and loads any existing valid configuration
    /// fault-tolerantly. Corrupt regular non-symlink files are deleted cleanly on load.
    pub(crate) fn configure_directory(&mut self, app_data_dir: &Path) {
        let target_path = app_data_dir.join(CONTEXT_MENUS_FILE_NAME);
        self.file_path = Some(target_path.clone());
        self.stored = None;

        if ensure_context_menu_parent_safe(&target_path).is_err() {
            return;
        }
        let bytes = match read_regular_file_bounded_bytes(
            &target_path,
            MAX_CONTEXT_MENUS_FILE_BYTES,
            |length, max_length| CoreError::ContextMenusTooLarge { length, max_length },
        ) {
            Ok(data) => data,
            Err(CoreError::Io(error)) if error.kind() == ErrorKind::NotFound => return,
            Err(CoreError::ContextMenusTooLarge { .. }) => {
                let _ = delete_regular_context_menus_file(&target_path);
                return;
            }
            Err(_) => return,
        };

        match parse_stored_context_menus(&bytes) {
            Ok(envelope) => {
                self.stored = Some(envelope);
            }
            Err(_) => {
                let _ = delete_regular_context_menus_file(&target_path);
            }
        }
    }

    /// Deletes persisted `context_menus.json` (when attached) and restores built-in defaults.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when removing a symlink, directory, or inaccessible file fails.
    pub(crate) fn reset(&mut self) -> Result<ContextMenusSnapshot, CoreError> {
        if let Some(path) = self.file_path.as_deref() {
            let _ = delete_regular_context_menus_file(path)?;
        }
        self.stored = None;
        Ok(self.snapshot())
    }

    /// Validates and atomically persists `config` to `<app_local_data_dir>/context_menus.json`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when validation, byte bounds, symlink checks, or atomic I/O fail.
    pub(crate) fn save(
        &mut self,
        config: ContextMenusConfig,
        now: NomUtcTimestamp,
    ) -> Result<ContextMenusSnapshot, CoreError> {
        validate_context_menus_structure(&config)?;
        if config.profiles.is_empty() {
            return self.reset();
        }
        let candidate = StoredContextMenusFile::new(config, now);
        let serialized = candidate.to_bounded_json()?;
        if let Some(path) = self.file_path.as_deref() {
            ensure_context_menu_parent_safe(path)?;
            ensure_target_regular_or_missing(path)?;
            write_utf8_atomically(
                path,
                CONTEXT_MENUS_FILE_NAME,
                ".tmp",
                &serialized,
                true,
                CoreError::InvalidVaultPathSegment,
            )?;
        }
        self.stored = Some(candidate);
        Ok(self.snapshot())
    }

    /// Returns a cloned read-only snapshot of the currently active custom context menus.
    #[must_use]
    pub(crate) fn snapshot(&self) -> ContextMenusSnapshot {
        match self.stored.as_ref() {
            Some(envelope) => ContextMenusSnapshot {
                config: Some(envelope.config.clone()),
                updated_utc: Some(envelope.updated_utc.clone()),
            },
            None => ContextMenusSnapshot::default(),
        }
    }
}

impl Default for ContextMenuStore {
    fn default() -> Self {
        Self::new()
    }
}

/// Safely deletes a regular non-symlink `context_menus.json` file if present.
fn delete_regular_context_menus_file(path: &Path) -> Result<bool, CoreError> {
    ensure_context_menu_parent_safe(path)?;
    let metadata = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(CoreError::Io(error)),
    };
    if is_symlink_or_reparse_point(&metadata) || !metadata.file_type().is_file() {
        return Err(CoreError::InvalidVaultPathSegment);
    }
    match fs::remove_file(path) {
        Ok(()) => Ok(true),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(false),
        Err(error) => Err(CoreError::Io(error)),
    }
}

/// Ensures `path` is either absent or a regular non-symlink file before overwriting.
fn ensure_target_regular_or_missing(path: &Path) -> Result<(), CoreError> {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            if is_symlink_or_reparse_point(&meta) || !meta.file_type().is_file() {
                return Err(CoreError::InvalidVaultPathSegment);
            }
            Ok(())
        }
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        Err(error) => Err(CoreError::Io(error)),
    }
}

/// Ensures the parent directory of `context_menus.json` exists and is not a symlink/reparse point.
fn ensure_context_menu_parent_safe(path: &Path) -> Result<(), CoreError> {
    let Some(parent) = path.parent() else {
        return Err(CoreError::InvalidVaultPathSegment);
    };
    if parent.as_os_str().is_empty() {
        return Ok(());
    }
    if fs::symlink_metadata(parent).is_ok() {
        ensure_dir_not_symlinked(
            parent,
            "Context menus directory must not be a symbolic link.",
        )
        .map_err(|_| CoreError::InvalidVaultPathSegment)?;
    } else {
        fs::create_dir_all(parent)?;
        ensure_dir_not_symlinked(
            parent,
            "Context menus directory must not be a symbolic link.",
        )
        .map_err(|_| CoreError::InvalidVaultPathSegment)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;
    use std::time::{SystemTime, UNIX_EPOCH};

    use super::super::types::{ContextMenuNode, ContextMenuNodeKind, ContextMenuProfile};
    use super::*;

    fn temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let dir = std::env::temp_dir().join(format!(
            "stratomicon-context-menus-{label}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    #[test]
    fn saves_reloads_and_resets_context_menus_atomically() {
        let dir = temp_dir("roundtrip");
        let mut store = ContextMenuStore::new();
        store.configure_directory(&dir);
        assert_eq!(store.snapshot(), ContextMenusSnapshot::default());

        let mut profiles = BTreeMap::new();
        profiles.insert(
            "custom".to_owned(),
            ContextMenuProfile {
                items: vec![ContextMenuNode {
                    action_id: Some("shell:open-settings".to_owned()),
                    angle: Some(270),
                    children: Vec::new(),
                    icon: Some("settings".to_owned()),
                    id: "item-settings".to_owned(),
                    kind: ContextMenuNodeKind::Action,
                    label: Some("Settings".to_owned()),
                    short_label: Some("Settings".to_owned()),
                }],
            },
        );
        let config = ContextMenusConfig {
            profiles,
            version: 1,
        };
        let saved = store
            .save(config.clone(), NomUtcTimestamp::now())
            .expect("save must succeed");
        assert_eq!(saved.config, Some(config.clone()));
        assert!(dir.join(CONTEXT_MENUS_FILE_NAME).exists());

        let mut reloaded = ContextMenuStore::new();
        reloaded.configure_directory(&dir);
        assert_eq!(reloaded.snapshot().config, Some(config));

        let reset = reloaded.reset().expect("reset must succeed");
        assert_eq!(reset.config, None);
        assert!(!dir.join(CONTEXT_MENUS_FILE_NAME).exists());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn corrupt_regular_context_menus_file_resets_cleanly_on_load() {
        let dir = temp_dir("corrupt");
        let path = dir.join(CONTEXT_MENUS_FILE_NAME);
        fs::write(&path, b"{not valid json").expect("write corrupt json");

        let mut store = ContextMenuStore::new();
        store.configure_directory(&dir);
        assert_eq!(store.snapshot().config, None);
        assert!(!path.exists(), "corrupt regular file must be cleaned up");

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn refuses_symlink_context_menus_file_on_save_and_reset() {
        use std::os::unix::fs::symlink;

        let dir = temp_dir("symlink");
        let target = dir.join("outside.json");
        fs::write(&target, b"{\"keep\":true}").expect("write outside target");
        let link = dir.join(CONTEXT_MENUS_FILE_NAME);
        symlink(&target, &link).expect("create symlink");

        let mut store = ContextMenuStore::new();
        store.configure_directory(&dir);
        assert_eq!(store.snapshot().config, None);
        assert!(target.exists(), "symlink target must never be deleted");

        let mut profiles = BTreeMap::new();
        profiles.insert("custom".to_owned(), ContextMenuProfile::default());
        let config = ContextMenusConfig {
            profiles,
            version: 1,
        };
        assert!(matches!(
            store.save(config, NomUtcTimestamp::now()),
            Err(CoreError::InvalidVaultPathSegment)
        ));
        assert!(matches!(
            store.reset(),
            Err(CoreError::InvalidVaultPathSegment)
        ));

        let _ = fs::remove_dir_all(&dir);
    }
}
