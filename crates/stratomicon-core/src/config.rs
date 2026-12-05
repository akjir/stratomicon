// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Scoped plain-text `config.nom` disk persistence coordinator ([`ConfigStore`]).

use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};

use crate::config_parser::parse_config_nom;
use crate::error::CoreError;
use crate::fs_util::write_utf8_atomically;

pub use crate::config_types::{
    ConfigDocument, ConfigScope, ConfigSnapshot, ConfigValue, CONFIG_FILE_NAME,
    DEFAULT_EDITOR_TAB_WIDTH, DEFAULT_SERVER_BIND_ADDRESS, MAX_CONFIG_FILE_BYTES,
    MAX_CONFIG_LIST_ITEMS, MAX_CONFIG_OPTIONS_PER_SCOPE, MAX_CONFIG_SCOPES,
    MAX_CONFIG_STRING_BYTES, MAX_EDITOR_TAB_WIDTH, MIN_EDITOR_TAB_WIDTH,
};

/// Internal `CoreApi` coordinator combining in-memory [`ConfigDocument`] with optional disk persistence.
pub(crate) struct ConfigStore {
    config_path: Option<PathBuf>,
    document: ConfigDocument,
}

impl ConfigStore {
    /// Creates a new in-memory [`ConfigStore`] initialized with built-in defaults.
    #[must_use]
    pub(crate) fn new() -> Self {
        Self {
            config_path: None,
            document: ConfigDocument::with_defaults(),
        }
    }

    /// Attaches a vault-local `config.nom` path only when no explicit path has been configured yet.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when reading or parsing an existing `config.nom` fails.
    pub(crate) fn attach_default_if_unset(&mut self, path: &Path) -> Result<(), CoreError> {
        if self.config_path.is_some() {
            return Ok(());
        }
        let _ = self.configure_path(path)?;
        Ok(())
    }

    /// Returns the attached on-disk `config.nom` path when present.
    #[must_use]
    pub(crate) fn config_path(&self) -> Option<&Path> {
        self.config_path.as_deref()
    }

    /// Attaches `path` as the active `config.nom` file, loading existing options or writing defaults.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when path validation, reading, parsing, or atomic saving fails.
    pub(crate) fn configure_path(&mut self, path: &Path) -> Result<ConfigSnapshot, CoreError> {
        validate_config_file_path(path)?;
        let loaded = if path.exists() {
            let raw = read_bounded_config_text(path)?;
            let mut parsed = parse_config_nom(&raw)?;
            parsed.merge_defaults();
            parsed
        } else {
            let defaults = ConfigDocument::with_defaults();
            let canonical = defaults.to_nom_string();
            write_config_atomically(path, &canonical)?;
            defaults
        };

        self.document = loaded;
        self.config_path = Some(path.to_path_buf());
        Ok(self.snapshot())
    }

    /// Returns a read-only reference to the active [`ConfigDocument`].
    #[must_use]
    pub(crate) const fn document(&self) -> &ConfigDocument {
        &self.document
    }

    /// Updates the attached on-disk `config.nom` path when its parent vault directory moved or renamed.
    pub(crate) fn remap_config_path_prefix(&mut self, old_prefix: &Path, new_prefix: &Path) {
        let Some(current_path) = self.config_path.as_deref() else {
            return;
        };
        if let Ok(suffix) = current_path.strip_prefix(old_prefix) {
            self.config_path = Some(new_prefix.join(suffix));
        }
    }

    /// Removes one option from `scope` and atomically persists `config.nom` when attached.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when validation or disk persistence fails.
    pub(crate) fn remove_option(
        &mut self,
        scope: &ConfigScope,
        key: &str,
    ) -> Result<ConfigSnapshot, CoreError> {
        let mut candidate = self.document.clone();
        let _ = candidate.remove(scope, key)?;
        self.commit_document(candidate)
    }

    /// Replaces all options in `scope` and atomically persists `config.nom` when attached.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when validation, bounds, or disk persistence fails.
    pub(crate) fn replace_section(
        &mut self,
        scope: ConfigScope,
        options: BTreeMap<String, ConfigValue>,
    ) -> Result<ConfigSnapshot, CoreError> {
        let mut candidate = self.document.clone();
        candidate.replace_section(scope, options)?;
        self.commit_document(candidate)
    }

    /// Parses and atomically persists raw `config.nom` source text.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when parsing, validation, or disk persistence fails.
    pub(crate) fn save_raw_nom(&mut self, raw_source: &str) -> Result<ConfigSnapshot, CoreError> {
        let mut parsed = parse_config_nom(raw_source)?;
        parsed.merge_defaults();
        self.commit_document(parsed)
    }

    /// Sets one option in `scope` and atomically persists `config.nom` when attached.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when validation, bounds, or disk persistence fails.
    pub(crate) fn set_option(
        &mut self,
        scope: ConfigScope,
        key: &str,
        value: ConfigValue,
    ) -> Result<ConfigSnapshot, CoreError> {
        let mut candidate = self.document.clone();
        candidate.set(scope, key, value)?;
        self.commit_document(candidate)
    }

    /// Produces a complete [`ConfigSnapshot`] from current state.
    #[must_use]
    pub(crate) fn snapshot(&self) -> ConfigSnapshot {
        ConfigSnapshot {
            config_path: self
                .config_path
                .as_ref()
                .map(|path| path.to_string_lossy().into_owned()),
            document: self.document.clone(),
            raw_nom: self.document.to_nom_string(),
        }
    }

    /// Persists `candidate` atomically when a disk path is attached, then commits in-memory state.
    fn commit_document(&mut self, candidate: ConfigDocument) -> Result<ConfigSnapshot, CoreError> {
        let raw_nom = candidate.to_nom_string();
        if raw_nom.len() > MAX_CONFIG_FILE_BYTES {
            return Err(CoreError::ConfigFileTooLarge {
                length: raw_nom.len(),
                max_length: MAX_CONFIG_FILE_BYTES,
            });
        }
        if let Some(path) = self.config_path.as_deref() {
            write_config_atomically(path, &raw_nom)?;
        }
        self.document = candidate;
        Ok(ConfigSnapshot {
            config_path: self
                .config_path
                .as_ref()
                .map(|path| path.to_string_lossy().into_owned()),
            document: self.document.clone(),
            raw_nom,
        })
    }
}

/// Reads a `config.nom` file under [`MAX_CONFIG_FILE_BYTES`] without unbounded allocation.
fn read_bounded_config_text(path: &Path) -> Result<String, CoreError> {
    let metadata = fs::metadata(path)?;
    let file_size = usize::try_from(metadata.len()).unwrap_or(usize::MAX);
    if file_size > MAX_CONFIG_FILE_BYTES {
        return Err(CoreError::ConfigFileTooLarge {
            length: file_size,
            max_length: MAX_CONFIG_FILE_BYTES,
        });
    }

    let mut file = File::open(path)?;
    let mut bytes = Vec::with_capacity(file_size);
    file.by_ref()
        .take((MAX_CONFIG_FILE_BYTES + 1) as u64)
        .read_to_end(&mut bytes)?;
    if bytes.len() > MAX_CONFIG_FILE_BYTES {
        return Err(CoreError::ConfigFileTooLarge {
            length: bytes.len(),
            max_length: MAX_CONFIG_FILE_BYTES,
        });
    }

    String::from_utf8(bytes).map_err(|_| CoreError::ConfigInvalidValue { line: 1 })
}

/// Rejects invalid config paths containing null bytes, empty strings, or traversal segments.
fn validate_config_file_path(path: &Path) -> Result<(), CoreError> {
    let raw = path.to_string_lossy();
    if raw.trim().is_empty() || raw.as_bytes().contains(&0) {
        return Err(CoreError::InvalidVaultPathSegment);
    }
    for component in path.components() {
        if matches!(component, std::path::Component::ParentDir) {
            return Err(CoreError::InvalidVaultPathSegment);
        }
    }
    Ok(())
}

/// Writes `content` atomically via a temporary sibling file and rename.
fn write_config_atomically(path: &Path, content: &str) -> Result<(), CoreError> {
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or(CONFIG_FILE_NAME);
    write_utf8_atomically(
        path,
        file_name,
        ".tmp",
        content,
        true,
        CoreError::InvalidVaultPathSegment,
    )
}

#[cfg(test)]
mod tests {
    use std::time::{SystemTime, UNIX_EPOCH};

    use crate::config_types::NomFormatOptions;

    use super::*;

    #[test]
    fn config_store_creates_loads_and_persists_atomic_config_nom() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock after epoch")
            .as_nanos();
        let temp_dir = std::env::temp_dir().join(format!(
            "stratomicon-config-store-{}-{nanos}",
            std::process::id()
        ));
        let config_path = temp_dir.join(CONFIG_FILE_NAME);

        let mut store = ConfigStore::new();
        let initial = store
            .configure_path(&config_path)
            .expect("initial config creation must succeed");
        assert!(config_path.is_file());
        assert_eq!(
            initial
                .document
                .get_str(&ConfigScope::module("app").expect("scope"), "window_frame"),
            Some("custom")
        );
        assert_eq!(
            initial.document.get_bool(
                &ConfigScope::module("app").expect("scope"),
                "left_panel_open"
            ),
            Some(true)
        );
        assert_eq!(
            initial.document.get_bool(
                &ConfigScope::module("app").expect("scope"),
                "right_panel_open"
            ),
            Some(true)
        );
        assert_eq!(
            initial
                .document
                .get_bool(&ConfigScope::module("server").expect("scope"), "auto_start"),
            Some(false)
        );

        let _ = store
            .set_option(
                ConfigScope::module("server").expect("scope"),
                "auto_start",
                ConfigValue::Bool(true),
            )
            .expect("setting server.auto_start must persist");
        let _ = store
            .set_option(
                ConfigScope::module("app").expect("scope"),
                "left_panel_open",
                ConfigValue::Bool(false),
            )
            .expect("setting app.left_panel_open must persist");
        let updated = store
            .set_option(
                ConfigScope::module("app").expect("scope"),
                "right_panel_open",
                ConfigValue::Bool(false),
            )
            .expect("setting app.right_panel_open must persist");
        assert_eq!(
            updated
                .document
                .get_bool(&ConfigScope::module("server").expect("scope"), "auto_start"),
            Some(true)
        );
        assert_eq!(
            updated.document.get_bool(
                &ConfigScope::module("app").expect("scope"),
                "left_panel_open"
            ),
            Some(false)
        );
        assert_eq!(
            updated.document.get_bool(
                &ConfigScope::module("app").expect("scope"),
                "right_panel_open"
            ),
            Some(false)
        );

        let mut reloaded = ConfigStore::new();
        let loaded = reloaded
            .configure_path(&config_path)
            .expect("reloading saved config.nom must succeed");
        assert_eq!(loaded.document, updated.document);

        let _ = fs::remove_dir_all(&temp_dir);
    }

    #[test]
    fn editor_format_options_defaults_and_clamps_invalid_tab_widths() {
        let mut doc = ConfigDocument::with_defaults();
        let editor_scope = ConfigScope::module("editor").expect("editor scope");
        assert_eq!(
            doc.editor_format_options(),
            NomFormatOptions {
                auto_format: true,
                tab_width: 4,
            }
        );

        doc.set(editor_scope.clone(), "tab_width", ConfigValue::Integer(2))
            .expect("set tab_width=2");
        doc.set(
            editor_scope.clone(),
            "auto_format",
            ConfigValue::Bool(false),
        )
        .expect("set auto_format=false");
        assert_eq!(
            doc.editor_format_options(),
            NomFormatOptions {
                auto_format: false,
                tab_width: 2,
            }
        );

        for invalid_width in [0_i64, -4] {
            doc.set(
                editor_scope.clone(),
                "tab_width",
                ConfigValue::Integer(invalid_width),
            )
            .expect("set invalid non-positive width");
            assert_eq!(
                doc.editor_format_options().tab_width,
                DEFAULT_EDITOR_TAB_WIDTH
            );
        }

        doc.set(editor_scope, "tab_width", ConfigValue::Integer(64))
            .expect("set large tab_width");
        assert_eq!(doc.editor_format_options().tab_width, MAX_EDITOR_TAB_WIDTH);
    }
}
